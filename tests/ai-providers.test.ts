import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  aiProvidersRoute, buildChatRequest, fitContext, normalizeEndpoint, readAIProvider, readChatReply, sendChat, type AIConfig,
} from '../src/accounts/ai-providers.ts';

function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../migrations/0006_ai_providers.sql', import.meta.url), 'utf8'));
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
  const env = { ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'), DB: { prepare } } as any;
  const request = async (method: string, path = '/api/ai/providers', body?: unknown, owner = 'owner') =>
    aiProvidersRoute(new Request(`https://example.com${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, owner, path);
  return { sqlite, env, request };
}

const base = {
  name: '正式 OpenAI', provider: 'openai', apiKey: 'sk-test-secret', endpoint: 'https://api.openai.com/v1/chat/completions/',
  headers: [{ name: 'X-Org', value: 'org-secret' }], api: 'chat', model: 'gpt-4.1-mini', contextWindow: 128000,
};

test('AI 配置加密入库，列表只告诉浏览器有没有密钥', async () => {
  const { sqlite, env, request } = fixture();
  const created = await request('POST', '/api/ai/providers', base);
  assert.equal(created.status, 201);
  const { provider } = await created.json() as any;
  assert.equal(provider.endpoint, 'https://api.openai.com/v1');
  assert.equal(provider.hasApiKey, true);
  assert.deepEqual(provider.headers, [{ name: 'X-Org', hasValue: true }]);
  assert.equal(JSON.stringify(provider).includes('secret'), false);

  const row = sqlite.prepare('SELECT encrypted_payload FROM ai_providers').get() as { encrypted_payload: string };
  assert.equal(row.encrypted_payload.includes('secret'), false);

  const list = await (await request('GET')).json() as any;
  assert.equal(list.providers.length, 1);
  assert.equal(JSON.stringify(list).includes('secret'), false);

  // 别的账户看不到，也读不到。
  assert.equal((await (await request('GET', '/api/ai/providers', undefined, 'intruder')).json() as any).providers.length, 0);
  await assert.rejects(readAIProvider(env, 'intruder', provider.id), /不存在/);
});

test('编辑时留空的 API Key 和请求头值沿用已保存的值', async () => {
  const { env, request } = fixture();
  const { provider } = await (await request('POST', '/api/ai/providers', base)).json() as any;
  const updated = await request('PUT', `/api/ai/providers/${provider.id}`, {
    ...base, name: '改名', apiKey: '', headers: [{ name: 'x-org', value: '' }, { name: 'X-New', value: 'n' }], api: 'responses',
  });
  assert.equal(updated.status, 200);
  const saved = await readAIProvider(env, 'owner', provider.id);
  assert.equal(saved.name, '改名');
  assert.equal(saved.apiKey, 'sk-test-secret');
  assert.deepEqual(saved.headers, [{ name: 'x-org', value: 'org-secret' }, { name: 'X-New', value: 'n' }]);
  assert.equal(saved.api, 'responses');

  assert.equal((await request('DELETE', `/api/ai/providers/${provider.id}`)).status, 200);
  assert.equal((await (await request('GET')).json() as any).providers.length, 0);
});

test('拒绝非 https、带账号的地址和系统保留请求头', async () => {
  const { request } = fixture();
  await assert.rejects(request('POST', '/api/ai/providers', { ...base, endpoint: 'http://api.example.com/v1' }), /https/);
  await assert.rejects(request('POST', '/api/ai/providers', { ...base, endpoint: 'https://u:p@api.example.com/v1' }), /用户名或密码/);
  await assert.rejects(request('POST', '/api/ai/providers', { ...base, headers: [{ name: 'Host', value: 'x' }] }), /系统管理/);
  await assert.rejects(request('POST', '/api/ai/providers', { ...base, headers: [{ name: 'Bad Name', value: 'x' }] }), /不允许的字符/);
  await assert.rejects(request('POST', '/api/ai/providers', { ...base, contextWindow: 10 }), /上下文窗口/);
  assert.equal(normalizeEndpoint('https://api.anthropic.com/v1/messages', 'messages'), 'https://api.anthropic.com/v1');
});

const config: AIConfig = {
  name: 't', provider: 'custom', apiKey: 'k', endpoint: 'https://api.example.com/v1', headers: [{ name: 'X-Extra', value: '1' }], api: 'chat', model: 'm',
};
const messages = [{ role: 'system' as const, content: 'sys' }, { role: 'user' as const, content: 'hi' }];

test('三种 API 各自的请求地址、认证头和请求体', () => {
  const chat = buildChatRequest(config, 'm', messages);
  assert.equal(chat.url, 'https://api.example.com/v1/chat/completions');
  assert.equal((chat.init.headers as Headers).get('Authorization'), 'Bearer k');
  assert.equal((chat.init.headers as Headers).get('X-Extra'), '1');
  assert.deepEqual(JSON.parse(chat.init.body as string), { model: 'm', messages });

  const responses = buildChatRequest({ ...config, api: 'responses' }, 'm', messages);
  assert.equal(responses.url, 'https://api.example.com/v1/responses');
  assert.deepEqual(JSON.parse(responses.init.body as string).input, messages);

  const anthropic = buildChatRequest({ ...config, api: 'messages' }, 'm', messages);
  const headers = anthropic.init.headers as Headers;
  assert.equal(anthropic.url, 'https://api.example.com/v1/messages');
  assert.equal(headers.get('x-api-key'), 'k');
  assert.equal(headers.get('anthropic-version'), '2023-06-01');
  assert.equal(headers.get('Authorization'), null);
  assert.deepEqual(JSON.parse(anthropic.init.body as string), { model: 'm', max_tokens: 4096, system: 'sys', messages: [messages[1]] });
});

test('解析三种 API 的回复', () => {
  assert.equal(readChatReply('chat', { choices: [{ message: { content: 'a' } }] }), 'a');
  assert.equal(readChatReply('responses', { output: [{ type: 'message', content: [{ type: 'output_text', text: 'b' }] }] }), 'b');
  assert.equal(readChatReply('messages', { content: [{ type: 'text', text: 'c' }, { type: 'tool_use' }] }), 'c');
  assert.equal(readChatReply('chat', {}), undefined);
});

test('超出上下文窗口时先丢最早的对话，保留系统提示和最后一条', () => {
  const long = [{ role: 'system' as const, content: 's' }, ...Array.from({ length: 5 }, (_, index) => ({ role: 'user' as const, content: `${index}`.repeat(1000) }))];
  const kept = fitContext(long, 1024);
  assert.equal(kept[0].role, 'system');
  assert.equal(kept.at(-1)!.content, long.at(-1)!.content);
  assert.ok(kept.length < long.length);
  assert.equal(fitContext(long).length, long.length);
});

test('上游报错带回状态码和错误信息', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({ error: { message: 'model not found' } }, { status: 404 })) as typeof fetch;
  try {
    await assert.rejects(sendChat(config, messages), /AI 服务返回 404：model not found/);
    await assert.rejects(sendChat({ ...config, model: '' }, messages), /默认模型/);
  } finally { globalThis.fetch = original; }
});
