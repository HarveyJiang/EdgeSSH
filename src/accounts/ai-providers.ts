import type { Env } from '../types.ts';
import { decryptHost, encryptHost } from './crypto.ts';
import { APIError, json, readJSON } from './http.ts';

export type AIApi = 'chat' | 'responses' | 'messages';
export const AI_PROVIDER_KINDS = ['custom', 'openai', 'anthropic', 'deepseek', 'openrouter'] as const;
export type AIProviderKind = typeof AI_PROVIDER_KINDS[number];
export interface AIHeader { name: string; value: string }
export interface AIConfig {
  name: string;
  provider: AIProviderKind;
  apiKey?: string;
  endpoint: string;
  headers: AIHeader[];
  api: AIApi;
  model: string;
  contextWindow?: number;
}
export interface AIChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
interface Row { id: string; encrypted_payload: string; updated_at: number }

const API_PATHS: Record<AIApi, string> = { chat: '/chat/completions', responses: '/responses', messages: '/messages' };
const ANTHROPIC_VERSION = '2023-06-01';
const MAX_PROVIDERS = 50;
const MAX_HEADERS = 20;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
// 这些头由 Worker 的 fetch 管理或决定请求体格式，允许覆盖只会让请求失效或被走私。
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'keep-alive', 'cookie']);
const CONTROL = /[\x00-\x1f\x7f]/;

function aad(id: string): string { return `ai-provider:${id}`; }

function text(value: unknown, field: string, max: number, required = false): string {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' || value.length > max || CONTROL.test(value)) throw new APIError(`${field}格式无效，且不能超过 ${max} 个字符。`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new APIError(`${field}不能为空。`);
  return trimmed;
}

/** API Key 只该发往公网服务；本机、内网和保留地址一律拒绝，免得被当成探测内网的跳板。 */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host || host === 'localhost' || /\.(?:localhost|local|internal|lan|home|intranet)$/.test(host)) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
  }
  if (host.includes(':')) {
    return host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:');
  }
  return false;
}

/** Accepts a base URL or a full API URL and stores the base, so the API switch can change the path. */
export function normalizeEndpoint(value: unknown, api: AIApi): string {
  const raw = text(value, 'Endpoint ', 2048, true);
  let url: URL;
  try { url = new URL(raw); } catch { throw new APIError('Endpoint 必须是完整的 https:// 地址。'); }
  if (url.protocol !== 'https:') throw new APIError('Endpoint 必须使用 https://。');
  if (url.username || url.password) throw new APIError('Endpoint 不能包含用户名或密码，请改用 API Key 或请求头。');
  if (isPrivateHost(url.hostname)) throw new APIError('Endpoint 不能指向本机、内网或保留地址。');
  url.hash = '';
  let base = url.toString().replace(/\/+$/, '');
  for (const path of [API_PATHS[api], ...Object.values(API_PATHS)]) {
    if (base.endsWith(path)) { base = base.slice(0, -path.length); break; }
  }
  return base;
}

function parseHeaders(value: unknown, previous: AIHeader[] = []): AIHeader[] {
  if (value === undefined) return previous;
  if (!Array.isArray(value) || value.length > MAX_HEADERS) throw new APIError(`自定义请求头最多 ${MAX_HEADERS} 个。`);
  const seen = new Set<string>();
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new APIError('请求头格式无效。');
    const name = text((item as Record<string, unknown>).name, '请求头名称', 64, true);
    if (!HEADER_NAME.test(name)) throw new APIError(`请求头名称「${name}」包含不允许的字符。`);
    const key = name.toLowerCase();
    if (RESERVED_HEADERS.has(key)) throw new APIError(`请求头「${name}」由系统管理，不能自定义。`);
    if (seen.has(key)) throw new APIError(`请求头「${name}」重复。`);
    seen.add(key);
    const supplied = text((item as Record<string, unknown>).value, `请求头「${name}」的值`, 4096);
    // 列表接口不回传请求头的值；编辑时留空表示沿用已保存的值。
    const value = supplied || previous.find((header) => header.name.toLowerCase() === key)?.value || '';
    return { name, value };
  });
}

export function parseConfig(body: Record<string, unknown>, previous?: AIConfig): AIConfig {
  const provider = (body.provider ?? previous?.provider ?? 'custom') as AIProviderKind;
  if (!AI_PROVIDER_KINDS.includes(provider)) throw new APIError('提供商无效。');
  const api = (body.api ?? previous?.api ?? 'chat') as AIApi;
  if (!(api in API_PATHS)) throw new APIError('API 类型无效。');
  const apiKey = body.apiKey === undefined || body.apiKey === '' ? previous?.apiKey : text(body.apiKey, 'API Key ', 4096);
  let contextWindow: number | undefined;
  if (body.contextWindow !== undefined && body.contextWindow !== null && body.contextWindow !== '') {
    contextWindow = Number(body.contextWindow);
    if (!Number.isInteger(contextWindow) || contextWindow < 1024 || contextWindow > 10_000_000) throw new APIError('上下文窗口应为 1024 到 10000000 之间的整数。');
  }
  return {
    name: text(body.name, '配置名称', 80, true),
    provider,
    ...(apiKey ? { apiKey } : {}),
    endpoint: normalizeEndpoint(body.endpoint, api),
    headers: parseHeaders(body.headers, previous?.headers),
    api,
    model: text(body.model, '默认模型', 200),
    ...(contextWindow ? { contextWindow } : {}),
  };
}

function metadata(id: string, config: AIConfig, updatedAt: number) {
  // API Key 与请求头的值都可能是凭据，只告诉浏览器「有没有」。
  const { apiKey, headers, ...safe } = config;
  return { ...safe, id, updatedAt, hasApiKey: Boolean(apiKey), headers: headers.map((header) => ({ name: header.name, hasValue: Boolean(header.value) })) };
}

export async function readAIProvider(env: Env, accountId: string, id: string): Promise<AIConfig> {
  const row = await env.DB.prepare('SELECT encrypted_payload FROM ai_providers WHERE id = ? AND account_id = ?')
    .bind(id, accountId).first<Row>();
  if (!row) throw new APIError('AI 配置不存在，请在设置中重新选择。', 404);
  return decryptHost<AIConfig>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, aad(id));
}

function requestHeaders(config: AIConfig, json = true): Headers {
  const headers = new Headers();
  if (json) headers.set('Content-Type', 'application/json');
  if (config.api === 'messages') {
    headers.set('anthropic-version', ANTHROPIC_VERSION);
    if (config.apiKey) headers.set('x-api-key', config.apiKey);
  } else if (config.apiKey) headers.set('Authorization', `Bearer ${config.apiKey}`);
  for (const header of config.headers) headers.set(header.name, header.value);
  return headers;
}

/** Oldest turns go first once the rough token estimate passes 3/4 of the window; system prompts stay. */
export function fitContext(messages: AIChatMessage[], contextWindow?: number): AIChatMessage[] {
  if (!contextWindow) return messages;
  const budget = contextWindow * 0.75 * 3;
  const kept = [...messages];
  const size = () => kept.reduce((total, message) => total + message.content.length, 0);
  while (size() > budget) {
    const index = kept.findIndex((message, position) => message.role !== 'system' && position < kept.length - 1);
    if (index < 0) break;
    kept.splice(index, 1);
  }
  return kept;
}

export function buildChatRequest(config: AIConfig, model: string, messages: AIChatMessage[], stream = false): { url: string; init: RequestInit } {
  const url = config.endpoint + API_PATHS[config.api];
  let body: Record<string, unknown>;
  if (config.api === 'chat') body = { model, messages };
  else if (config.api === 'responses') body = { model, input: messages.map(({ role, content }) => ({ role, content })) };
  else {
    const system = messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n\n');
    body = { model, max_tokens: 4096, ...(system ? { system } : {}), messages: messages.filter((message) => message.role !== 'system') };
  }
  if (stream) body.stream = true;
  // 上游的重定向一律不跟：跟过去会把 API Key 带给另一个主机。
  return { url, init: { method: 'POST', headers: requestHeaders(config), body: JSON.stringify(body), redirect: 'manual' } };
}

export function readChatReply(api: AIApi, payload: unknown): string | undefined {
  const value = payload as Record<string, any>;
  if (api === 'chat') {
    const content = value?.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : undefined;
  }
  if (api === 'responses') {
    if (typeof value?.output_text === 'string') return value.output_text;
    const parts = (Array.isArray(value?.output) ? value.output : [])
      .flatMap((item: any) => Array.isArray(item?.content) ? item.content : [])
      .filter((part: any) => part?.type === 'output_text' && typeof part.text === 'string')
      .map((part: any) => part.text as string);
    return parts.length ? parts.join('') : undefined;
  }
  const parts = (Array.isArray(value?.content) ? value.content : [])
    .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: any) => part.text as string);
  return parts.length ? parts.join('') : undefined;
}

async function upstreamError(response: Response): Promise<APIError> {
  if (response.status >= 300 && response.status < 400) return new APIError('AI 服务返回了重定向，为保护 API Key 已拒绝跟随，请填写最终地址。', 502);
  let detail = '';
  try {
    const body = await response.json() as Record<string, any>;
    const message = body?.error?.message ?? body?.error ?? body?.message;
    if (typeof message === 'string') detail = `：${message.slice(0, 200)}`;
  } catch { /* 上游不一定返回 JSON */ }
  return new APIError(`AI 服务返回 ${response.status}${detail}`, 502);
}

export async function sendChat(config: AIConfig, messages: AIChatMessage[], modelOverride?: string): Promise<string> {
  const model = modelOverride || config.model;
  if (!model) throw new APIError('请先在设置中为这个 AI 配置填写默认模型。', 400);
  const { url, init } = buildChatRequest(config, model, fitContext(messages, config.contextWindow));
  let response: Response;
  try { response = await fetch(url, { ...init, signal: AbortSignal.timeout(FIRST_BYTE_TIMEOUT_MS + 30_000) }); }
  catch { throw new APIError('AI 服务不可连接。', 502); }
  if (!response.ok) throw await upstreamError(response);
  let payload: unknown;
  try { payload = await response.json(); } catch { throw new APIError('AI 服务返回了无效响应。', 502); }
  const content = readChatReply(config.api, payload);
  if (content === undefined) throw new APIError('AI 服务未返回消息。', 502);
  return content.slice(0, MAX_REPLY_CHARS);
}

export const MAX_REPLY_CHARS = 100_000;
const FIRST_BYTE_TIMEOUT_MS = 60_000;
const IDLE_TIMEOUT_MS = 60_000;
const TOTAL_TIMEOUT_MS = 5 * 60_000;

export interface StreamEvent { delta?: string; error?: string; done?: boolean }

/** One SSE `data:` payload of each API flavour, reduced to text deltas, errors and the end marker. */
export function parseStreamEvent(api: AIApi, data: string): StreamEvent {
  if (data === '[DONE]') return { done: true };
  let value: Record<string, any>;
  try { value = JSON.parse(data); } catch { return {}; }
  const errorMessage = (error: any): string => (typeof error?.message === 'string' ? error.message : typeof error === 'string' ? error : '未知错误').slice(0, 200);
  if (value?.error) return { error: errorMessage(value.error) };
  if (api === 'chat') {
    const delta = value?.choices?.[0]?.delta?.content;
    return typeof delta === 'string' && delta ? { delta } : {};
  }
  if (api === 'responses') {
    if (value?.type === 'response.output_text.delta' && typeof value.delta === 'string') return { delta: value.delta };
    if (value?.type === 'response.failed') return { error: errorMessage(value.response?.error) };
    if (value?.type === 'response.completed') return { done: true };
    return {};
  }
  if (value?.type === 'content_block_delta' && value.delta?.type === 'text_delta' && typeof value.delta.text === 'string') return { delta: value.delta.text };
  if (value?.type === 'message_stop') return { done: true };
  return {};
}

export interface StreamOutcome { status: 'ok' | 'error' | 'aborted'; replyChars: number }

/**
 * Proxies the upstream SSE stream as NDJSON lines (`{"delta"}`, `{"error"}`, `{"done"}`).
 * Cancelling the returned stream (the browser pressed stop or went away) aborts the upstream call.
 */
export function streamChat(
  config: AIConfig, messages: AIChatMessage[], model: string, prelude: Record<string, unknown>, onFinish: (outcome: StreamOutcome) => Promise<void>,
): ReadableStream<Uint8Array> {
  const upstream = new AbortController();
  const encoder = new TextEncoder();
  let replyChars = 0;
  let finished = false;
  const finish = async (status: StreamOutcome['status']) => {
    if (finished) return;
    finished = true;
    await onFinish({ status, replyChars }).catch(() => undefined);
  };
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: Record<string, unknown>) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      const total = setTimeout(() => upstream.abort('total'), TOTAL_TIMEOUT_MS);
      let idle = setTimeout(() => upstream.abort('first-byte'), FIRST_BYTE_TIMEOUT_MS);
      const touch = () => { clearTimeout(idle); idle = setTimeout(() => upstream.abort('idle'), IDLE_TIMEOUT_MS); };
      try {
        send(prelude);
        const { url, init } = buildChatRequest(config, model, fitContext(messages, config.contextWindow), true);
        let response: Response;
        try { response = await fetch(url, { ...init, signal: upstream.signal }); }
        catch { throw new APIError(upstream.signal.aborted ? 'AI 服务响应超时。' : 'AI 服务不可连接。', 502); }
        if (!response.ok) throw await upstreamError(response);
        touch();
        if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
          // 有的兼容服务忽略 stream 参数，直接回整段 JSON。
          const content = readChatReply(config.api, await response.json().catch(() => null));
          if (content === undefined) throw new APIError('AI 服务未返回消息。', 502);
          replyChars = Math.min(content.length, MAX_REPLY_CHARS);
          send({ delta: content.slice(0, MAX_REPLY_CHARS) });
          send({ done: true });
          await finish('ok');
          return;
        }
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        let done = false;
        while (!done) {
          const chunk = await reader.read();
          if (chunk.done) break;
          touch();
          buffer += chunk.value;
          const events = buffer.split(/\r?\n\r?\n/);
          buffer = events.pop() ?? '';
          for (const raw of events) {
            const data = raw.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
            if (!data) continue;
            const event = parseStreamEvent(config.api, data);
            if (event.error) throw new APIError(`AI 服务报错：${event.error}`, 502);
            if (event.delta) {
              const room = MAX_REPLY_CHARS - replyChars;
              const delta = event.delta.slice(0, room);
              replyChars += delta.length;
              if (delta) send({ delta });
              if (replyChars >= MAX_REPLY_CHARS) { send({ notice: '回复过长，已截断。' }); done = true; break; }
            }
            if (event.done) { done = true; break; }
          }
        }
        await reader.cancel().catch(() => undefined);
        send({ done: true });
        await finish('ok');
      } catch (error) {
        if (upstream.signal.aborted && upstream.signal.reason === 'client') { await finish('aborted'); return; }
        const message = error instanceof APIError ? error.message
          : upstream.signal.aborted ? 'AI 服务响应超时。' : 'AI 服务连接中断。';
        try { send({ error: message }); } catch { /* 浏览器已断开 */ }
        await finish('error');
      } finally {
        clearTimeout(total);
        clearTimeout(idle);
        try { controller.close(); } catch { /* 已被取消 */ }
      }
    },
    async cancel() {
      upstream.abort('client');
      await finish('aborted');
    },
  });
}

/** Connection test and model discovery share one call: listing models proves the endpoint and the credentials. */
export async function discoverModels(config: AIConfig): Promise<string[]> {
  let response: Response;
  try { response = await fetch(`${config.endpoint}/models`, { headers: requestHeaders(config, false), redirect: 'manual', signal: AbortSignal.timeout(15_000) }); }
  catch { throw new APIError('无法连接到 Endpoint，请检查地址。', 502); }
  if (!response.ok) throw await upstreamError(response);
  let payload: unknown;
  try { payload = await response.json(); } catch { throw new APIError('Endpoint 返回的模型列表不是 JSON。', 502); }
  const data = (payload as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new APIError('Endpoint 返回的模型列表格式无法识别。', 502);
  return [...new Set(data.map((item) => (item as { id?: unknown })?.id).filter((id): id is string => typeof id === 'string'))]
    .sort().slice(0, 500);
}

export async function aiProvidersRoute(request: Request, env: Env, accountId: string, pathname: string): Promise<Response> {
  if (pathname === '/api/ai/providers/test') {
    if (request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
    const body = await readJSON(request, 64 * 1024);
    const id = typeof body.id === 'string' && /^[a-f0-9-]{36}$/.test(body.id) ? body.id : undefined;
    const previous = id ? await readAIProvider(env, accountId, id) : undefined;
    const config = parseConfig({ ...body, name: '测试' }, previous);
    const models = await discoverModels(config);
    return json({ ok: true, models });
  }
  const match = /^\/api\/ai\/providers(?:\/([a-f0-9-]{36}))?$/.exec(pathname);
  if (!match) throw new APIError('接口不存在。', 404);
  const [, id] = match;
  if (!id && request.method === 'GET') {
    const rows = await env.DB.prepare('SELECT id, encrypted_payload, updated_at FROM ai_providers WHERE account_id = ? ORDER BY updated_at DESC, id')
      .bind(accountId).all<Row>();
    return json({ providers: await Promise.all(rows.results.map(async (row) => metadata(row.id,
      await decryptHost<AIConfig>(row.encrypted_payload, env.ENCRYPTION_KEY, accountId, aad(row.id)), row.updated_at))) });
  }
  if (id && request.method === 'DELETE') {
    const result = await env.DB.prepare('DELETE FROM ai_providers WHERE id = ? AND account_id = ?').bind(id, accountId).run();
    if (!result.meta.changes) throw new APIError('AI 配置不存在，请刷新列表。', 404);
    return json({ ok: true });
  }
  if (id ? request.method !== 'PUT' : request.method !== 'POST') throw new APIError('不支持此请求方法。', 405);
  const previous = id ? await readAIProvider(env, accountId, id) : undefined;
  const config = parseConfig(await readJSON(request, 64 * 1024), previous);
  const providerId = id ?? crypto.randomUUID();
  const encrypted = await encryptHost(config, env.ENCRYPTION_KEY, accountId, aad(providerId));
  const now = Date.now();
  const result = id
    ? await env.DB.prepare('UPDATE ai_providers SET encrypted_payload = ?, updated_at = ? WHERE id = ? AND account_id = ?').bind(encrypted, now, id, accountId).run()
    : await env.DB.prepare(`INSERT INTO ai_providers(id, account_id, encrypted_payload, updated_at)
      SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM ai_providers WHERE account_id = ?) < ${MAX_PROVIDERS}`).bind(providerId, accountId, encrypted, now, accountId).run();
  if (!result.meta.changes) throw new APIError(id ? 'AI 配置不存在，请刷新列表。' : `最多保存 ${MAX_PROVIDERS} 个 AI 配置。`, id ? 404 : 409);
  return json({ provider: metadata(providerId, config, now) }, id ? 200 : 201);
}
