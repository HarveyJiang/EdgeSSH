import type { Env } from '../types.ts';
import { secureResponse } from '../http-security.ts';
import { APIError, json, readJSON } from './http.ts';
import { normalizeEndpoint, readAIProvider, sendChat, streamChat, type AIChatMessage, type AIConfig } from './ai-providers.ts';
import { redactSecrets } from './ai-redact.ts';

const MAX_MESSAGES = 30;
const MAX_MESSAGE_CHARS = 16_000;
/** 每个账户每分钟的 AI 请求上限，防止脚本或误操作刷爆第三方额度。 */
export const AI_RATE_LIMIT_PER_MINUTE = 20;
const AUDIT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const AUDIT_PAGE = 100;

interface AuditRow {
  id: string; created_at: number; provider_name: string; model: string; host: string;
  request_chars: number; redacted: number; status: string; reply_chars: number; duration_ms: number;
}

function parseMessages(value: unknown): AIChatMessage[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_MESSAGES) throw new APIError('Invalid chat messages', 400);
  return value.map((item) => {
    const record = item as Record<string, unknown> | null;
    if (!record || typeof record !== 'object' || !['system', 'user', 'assistant'].includes(record.role as string)
      || typeof record.content !== 'string' || record.content.length > MAX_MESSAGE_CHARS) throw new APIError('Invalid chat messages', 400);
    return { role: record.role as AIChatMessage['role'], content: record.content };
  });
}

async function resolveConfig(env: Env, accountId: string, providerId: string | undefined): Promise<{ config: AIConfig; providerId: string | null }> {
  // 选了设置里的 AI 配置就用它；否则沿用部署时的 AI_API_* 环境变量。
  if (providerId) return { config: await readAIProvider(env, accountId, providerId), providerId };
  if (!env.AI_API_KEY || !env.AI_API_URL) throw new APIError('AI 服务尚未配置，请在“设置 → AI 助手”中新增配置。', 503);
  return {
    config: { name: '部署环境变量', provider: 'custom', apiKey: env.AI_API_KEY, endpoint: normalizeEndpoint(env.AI_API_URL, 'chat'), headers: [], api: 'chat', model: env.AI_MODEL || '' },
    providerId: null,
  };
}

export async function aiChatRoute(request: Request, env: Env, accountId: string): Promise<Response> {
  const body = await readJSON(request, 600 * 1024);
  const raw = parseMessages(body.messages);
  const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim().slice(0, 200) : undefined;
  const requestedProvider = typeof body.providerId === 'string' && /^[a-f0-9-]{36}$/.test(body.providerId) ? body.providerId : undefined;
  const host = typeof body.host === 'string' ? body.host.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) : '';
  const stream = body.stream === true;

  const now = Date.now();
  const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM ai_audit WHERE account_id = ? AND created_at > ?')
    .bind(accountId, now - 60_000).first<{ n: number }>();
  if ((recent?.n ?? 0) >= AI_RATE_LIMIT_PER_MINUTE) throw new APIError(`AI 请求过于频繁（每分钟最多 ${AI_RATE_LIMIT_PER_MINUTE} 次），请稍后再试。`, 429);

  const { config, providerId } = await resolveConfig(env, accountId, requestedProvider);
  const chosenModel = model || config.model;
  if (!chosenModel) throw new APIError('请先在设置中为这个 AI 配置填写默认模型。', 400);

  let redacted = 0;
  const messages = raw.map((message) => {
    const result = redactSecrets(message.content);
    redacted += result.count;
    return { ...message, content: result.text };
  });
  const requestChars = messages.reduce((total, message) => total + message.content.length, 0);

  const auditId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM ai_audit WHERE account_id = ? AND created_at < ?').bind(accountId, now - AUDIT_RETENTION_MS),
    env.DB.prepare(`INSERT INTO ai_audit(id, account_id, created_at, provider_id, provider_name, model, host, request_chars, redacted, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`).bind(auditId, accountId, now, providerId, config.name, chosenModel, host, requestChars, redacted),
  ]);
  const finishAudit = (status: string, replyChars: number) => env.DB.prepare('UPDATE ai_audit SET status = ?, reply_chars = ?, duration_ms = ? WHERE id = ? AND account_id = ?')
    .bind(status, replyChars, Date.now() - now, auditId, accountId).run().then(() => undefined);

  if (!stream) {
    try {
      const content = await sendChat(config, messages, chosenModel);
      await finishAudit('ok', content.length);
      return json({ content, redacted });
    } catch (error) {
      await finishAudit('error', 0).catch(() => undefined);
      throw error;
    }
  }
  const replyStream = streamChat(config, messages, chosenModel, { redacted }, ({ status, replyChars }) => finishAudit(status, replyChars));
  return secureResponse(new Response(replyStream, { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' } }));
}

export async function aiAuditRoute(env: Env, accountId: string): Promise<Response> {
  const rows = await env.DB.prepare(`SELECT id, created_at, provider_name, model, host, request_chars, redacted, status, reply_chars, duration_ms
    FROM ai_audit WHERE account_id = ? ORDER BY created_at DESC LIMIT ${AUDIT_PAGE}`).bind(accountId).all<AuditRow>();
  return json({
    entries: rows.results.map((row) => ({
      id: row.id, createdAt: row.created_at, provider: row.provider_name, model: row.model, host: row.host,
      requestChars: row.request_chars, redacted: row.redacted, status: row.status, replyChars: row.reply_chars, durationMs: row.duration_ms,
    })),
  });
}
