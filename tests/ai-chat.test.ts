import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AI_RATE_LIMIT_PER_MINUTE, aiAuditRoute, aiChatRoute } from '../src/accounts/ai-chat.ts';
import { aiProvidersRoute, isPrivateHost, normalizeEndpoint, parseStreamEvent } from '../src/accounts/ai-providers.ts';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of ['0006_ai_providers.sql', '0007_ai_audit.sql']) sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  const prepare = (sql: string) => {
    let params: any[] = [];
    const query = sqlite.prepare(sql);
    const statement = {
      bind(...values: any[]) { params = values; return statement; },
      async first() { return query.get(...params) ?? null; },
      async all() { return { results: query.all(...params) }; },
      async run() { return { meta: { changes: Number(query.run(...params).changes) } }; },
    };
    return statement;
  };
  const env = { ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), DB: { prepare, batch: async (list: any[]) => Promise.all(list.map((item) => item.run())) } } as any;
  return { sqlite, env };
}

const jsonRequest = (path: string, body: unknown) => new Request(`https://example.com${path}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

async function provider(env: any, api = 'chat') {
  const response = await aiProvidersRoute(jsonRequest('/api/ai/providers', {
    name: '测试', provider: 'custom', apiKey: 'sk-upstream-key-000000000000', endpoint: 'https://api.example.com/v1', api, model: 'm',
  }), env, 'owner', '/api/ai/providers');
  return ((await response.json()) as any).provider.id as string;
}

function sse(events: string[]): Response {
  return new Response(events.map((data) => `data: ${data}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}

async function readLines(response: Response): Promise<any[]> {
  return (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
}

test('发往上游前打码，使用记录只有元数据', async () => {
  const { sqlite, env } = fixture();
  const providerId = await provider(env);
  const original = globalThis.fetch;
  let sent = '';
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent = init.body as string;
    return Response.json({ choices: [{ message: { content: '好的' } }] });
  }) as typeof fetch;
  try {
    const response = await aiChatRoute(jsonRequest('/api/ai/chat', {
      providerId, host: 'root@192.0.2.10:22',
      messages: [{ role: 'system', content: '终端：export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789' }, { role: 'user', content: '密码是 password=hunter2hunter2' }],
    }), env, 'owner');
    assert.deepEqual(await response.json(), { content: '好的', redacted: 2 });
  } finally { globalThis.fetch = original; }
  assert.equal(sent.includes('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), false);
  assert.equal(sent.includes('hunter2hunter2'), false);

  const rows = sqlite.prepare('SELECT * FROM ai_audit').all() as any[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'ok');
  assert.equal(rows[0].host, 'root@192.0.2.10:22');
  assert.equal(rows[0].redacted, 2);
  assert.equal(JSON.stringify(rows).includes('终端'), false);
  const audit = await (await aiAuditRoute(env, 'owner')).json() as any;
  assert.equal(audit.entries.length, 1);
  assert.equal((await (await aiAuditRoute(env, 'intruder')).json() as any).entries.length, 0);
});

test('每分钟请求数超过上限返回 429', async () => {
  const { sqlite, env } = fixture();
  const providerId = await provider(env);
  const insert = sqlite.prepare(`INSERT INTO ai_audit(id, account_id, created_at, provider_name, model, request_chars, status) VALUES (?, 'owner', ?, 'x', 'm', 1, 'ok')`);
  for (let index = 0; index < AI_RATE_LIMIT_PER_MINUTE; index += 1) insert.run(`r${index}`, Date.now());
  await assert.rejects(aiChatRoute(jsonRequest('/api/ai/chat', { providerId, messages: [{ role: 'user', content: 'hi' }] }), env, 'owner'), /过于频繁/);
});

test('流式回复转成逐行 JSON，并记录字数', async () => {
  const { sqlite, env } = fixture();
  const providerId = await provider(env);
  const original = globalThis.fetch;
  let body: any;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    body = JSON.parse(init.body as string);
    assert.equal(init.redirect, 'manual');
    return sse([JSON.stringify({ choices: [{ delta: { content: '你' } }] }), JSON.stringify({ choices: [{ delta: { content: '好' } }] }), '[DONE]']);
  }) as typeof fetch;
  try {
    const response = await aiChatRoute(jsonRequest('/api/ai/chat', { providerId, stream: true, messages: [{ role: 'user', content: 'hi' }] }), env, 'owner');
    assert.match(response.headers.get('Content-Type')!, /ndjson/);
    assert.deepEqual(await readLines(response), [{ redacted: 0 }, { delta: '你' }, { delta: '好' }, { done: true }]);
  } finally { globalThis.fetch = original; }
  assert.equal(body.stream, true);
  const row = sqlite.prepare('SELECT status, reply_chars FROM ai_audit').get() as any;
  assert.deepEqual({ ...row }, { status: 'ok', reply_chars: 2 });
});

test('上游报错和重定向都以 error 行结束，不跟随重定向', async () => {
  const { sqlite, env } = fixture();
  const providerId = await provider(env);
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example' } })) as typeof fetch;
  try {
    const response = await aiChatRoute(jsonRequest('/api/ai/chat', { providerId, stream: true, messages: [{ role: 'user', content: 'hi' }] }), env, 'owner');
    const lines = await readLines(response);
    assert.match(lines.at(-1).error, /重定向/);
  } finally { globalThis.fetch = original; }
  assert.equal((sqlite.prepare('SELECT status FROM ai_audit').get() as any).status, 'error');
});

test('浏览器停止后中断上游并记为 aborted', async () => {
  const { sqlite, env } = fixture();
  const providerId = await provider(env);
  const original = globalThis.fetch;
  let upstreamSignal: AbortSignal | undefined;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    upstreamSignal = init.signal!;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '一' } }] })}\n\n`));
        init.signal!.addEventListener('abort', () => controller.error(new Error('aborted')));
      },
    });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    const response = await aiChatRoute(jsonRequest('/api/ai/chat', { providerId, stream: true, messages: [{ role: 'user', content: 'hi' }] }), env, 'owner');
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally { globalThis.fetch = original; }
  assert.equal(upstreamSignal?.aborted, true);
  assert.equal((sqlite.prepare('SELECT status FROM ai_audit').get() as any).status, 'aborted');
});

test('三种 API 的流式事件解析', () => {
  assert.deepEqual(parseStreamEvent('chat', JSON.stringify({ choices: [{ delta: { content: 'a' } }] })), { delta: 'a' });
  assert.deepEqual(parseStreamEvent('chat', '[DONE]'), { done: true });
  assert.deepEqual(parseStreamEvent('responses', JSON.stringify({ type: 'response.output_text.delta', delta: 'b' })), { delta: 'b' });
  assert.deepEqual(parseStreamEvent('responses', JSON.stringify({ type: 'response.failed', response: { error: { message: 'x' } } })), { error: 'x' });
  assert.deepEqual(parseStreamEvent('messages', JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'c' } })), { delta: 'c' });
  assert.deepEqual(parseStreamEvent('messages', JSON.stringify({ type: 'error', error: { message: 'overloaded' } })), { error: 'overloaded' });
  assert.deepEqual(parseStreamEvent('messages', 'not json'), {});
});

test('Endpoint 不能指向本机、内网或保留地址', () => {
  for (const host of ['localhost', 'api.localhost', 'nas.local', '127.0.0.1', '10.0.0.8', '172.20.1.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '[::1]', '[fd00::1]', '[fe80::1]']) {
    assert.equal(isPrivateHost(host), true, host);
  }
  for (const host of ['api.openai.com', '8.8.8.8', '172.32.0.1', '[2606:4700::1111]']) assert.equal(isPrivateHost(host), false, host);
  assert.throws(() => normalizeEndpoint('https://169.254.169.254/v1', 'chat'), /内网/);
});
