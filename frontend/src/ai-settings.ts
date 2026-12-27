import { api } from './cloud-api';

type AIApi = 'chat' | 'responses' | 'messages';
type ProviderKind = 'custom' | 'openai' | 'anthropic' | 'deepseek' | 'openrouter';

interface ProviderSummary {
  id: string;
  name: string;
  provider: ProviderKind;
  endpoint: string;
  api: AIApi;
  model: string;
  contextWindow?: number;
  hasApiKey: boolean;
  headers: Array<{ name: string; hasValue: boolean }>;
  updatedAt: number;
}

interface AuditEntry {
  id: string; createdAt: number; provider: string; model: string; host: string;
  requestChars: number; redacted: number; status: string; replyChars: number; durationMs: number;
}
const AUDIT_STATUS: Record<string, string> = { ok: '成功', error: '失败', aborted: '已停止', pending: '进行中' };

const PRESETS: Record<ProviderKind, { label: string; endpoint: string; api: AIApi }> = {
  custom: { label: 'Custom', endpoint: '', api: 'chat' },
  openai: { label: 'OpenAI', endpoint: 'https://api.openai.com/v1', api: 'chat' },
  anthropic: { label: 'Anthropic', endpoint: 'https://api.anthropic.com/v1', api: 'messages' },
  deepseek: { label: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1', api: 'chat' },
  openrouter: { label: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1', api: 'chat' },
};
const API_LABELS: Record<AIApi, string> = { chat: '/chat/completions', responses: '/responses', messages: '/messages' };
const ACTIVE_KEY = 'edgessh.ai.provider';
const ENABLED_KEY = 'edgessh.ai.enabled';
const TERMINAL_CONTEXT_KEY = 'edgessh.ai.terminal-context';
const SAVED_SECRET = '已保存，留空保持不变';
const EYE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';

/** Id of the configuration the AI panel talks to, or null to fall back to the deployment's AI_API_* variables. */
export function activeAIProvider(): string | null {
  try { return localStorage.getItem(ACTIVE_KEY); } catch { return null; }
}

/** On unless the user opted out: the AI sees the tail of the active terminal with each question. */
export function aiTerminalContextEnabled(): boolean {
  try { return localStorage.getItem(TERMINAL_CONTEXT_KEY) !== 'false'; } catch { return true; }
}

function setActive(id: string | null): void {
  try { if (id) localStorage.setItem(ACTIVE_KEY, id); else localStorage.removeItem(ACTIVE_KEY); } catch { /* 隐私模式下只影响本页 */ }
  window.dispatchEvent(new CustomEvent('edge-ai-settings-changed'));
}

export class AISettings {
  private providers: ProviderSummary[] = [];
  private editing?: ProviderSummary;
  private api: AIApi = 'chat';
  private busy = false;
  private readonly listView: HTMLElement;
  private readonly form: HTMLFormElement;

  constructor(private readonly section: HTMLElement) {
    section.innerHTML = `
      <div class="ai-list-view">
        <div class="ai-settings-heading">
          <div><p class="home-eyebrow">AI ASSISTANT</p><h2>AI 助手</h2></div>
          <button type="button" class="home-button primary" id="ai-new">＋ 新增配置</button>
        </div>
        <label class="settings-row"><span><strong>启用右侧 AI 助手</strong><small>API Key 与请求头由 Worker 加密保存在 D1，不写入浏览器。</small></span><input id="ai-enabled" type="checkbox" role="switch"></label>
        <label class="settings-row"><span><strong>附带终端最近输出</strong><small>提问时把当前终端最近 80 行连同主机名、系统信息发给所选 AI 服务。Worker 会先自动打码常见的私钥、令牌和口令，但无法识别所有敏感内容。AI 只读，不会自动执行命令。</small></span><input id="ai-terminal-context" type="checkbox" role="switch"></label>
        <div id="ai-provider-list" class="ai-provider-list" role="radiogroup" aria-label="选择 AI 助手使用的配置"></div>
        <p id="ai-config-status" class="settings-status"></p>
        <div class="ai-audit">
          <div class="ai-audit-heading"><span><strong>使用记录</strong><small>只记录时间、主机、配置、字数和结果，不保存提问和回复内容；保留 90 天。每个账户每分钟最多 20 次请求。</small></span><button type="button" class="home-button" id="ai-audit-load">查看最近 100 条</button></div>
          <div id="ai-audit-list" class="ai-audit-list" hidden></div>
        </div>
      </div>
      <form id="ai-form" class="ai-form" autocomplete="off" hidden>
        <div class="ai-form-top"><button type="button" class="home-text-button ai-back">← 返回</button><strong id="ai-form-title">新增配置</strong></div>
        <div class="ai-form-row"><label for="ai-name">配置名称</label><div><input id="ai-name" maxlength="80" placeholder="请输入配置名称" required></div></div>
        <div class="ai-form-row"><label for="ai-provider">提供商</label><div><select id="ai-provider">${
          (Object.keys(PRESETS) as ProviderKind[]).map((kind) => `<option value="${kind}">${PRESETS[kind].label}</option>`).join('')
        }</select></div></div>
        <div class="ai-form-row"><label for="ai-key">API Key</label><div><div class="ai-secret"><input id="ai-key" type="password" maxlength="4096" placeholder="Optional" spellcheck="false"><button type="button" class="ai-reveal" aria-label="显示 API Key" aria-pressed="false" title="显示 / 隐藏">${EYE}</button></div></div></div>
        <div class="ai-form-row"><label for="ai-endpoint">Endpoint</label><div><input id="ai-endpoint" type="url" maxlength="2048" placeholder="https://api.example.com/v1" spellcheck="false" required><small>大多数 OpenAI 兼容 API 需要 /v1 路径前缀</small></div></div>
        <div class="ai-form-row"><span class="ai-form-label">自定义请求头</span><div><div id="ai-headers" class="ai-headers"></div><button type="button" class="home-button ai-add-header">＋ 添加请求头</button><small>模型发现、连接测试和对话请求都会携带这些请求头；值可能包含敏感信息，保存后不再显示。</small></div></div>
        <div class="ai-form-row"><span class="ai-form-label" id="ai-api-label">API</span><div class="ai-api-switch" role="radiogroup" aria-labelledby="ai-api-label">${
          (Object.keys(API_LABELS) as AIApi[]).map((value) => `<button type="button" role="radio" aria-checked="false" data-api="${value}">${API_LABELS[value]}</button>`).join('')
        }</div></div>
        <div class="ai-form-row"><label for="ai-model">默认模型</label><div><div class="ai-model-field"><input id="ai-model" list="ai-model-options" maxlength="200" placeholder="模型 ID" spellcheck="false"><button type="button" class="home-button" id="ai-discover">获取模型</button></div><datalist id="ai-model-options"></datalist></div></div>
        <div class="ai-form-row"><label for="ai-context">上下文窗口</label><div><input id="ai-context" type="number" min="1024" max="10000000" step="1" placeholder="例如 128000（可选）"><small>按 token 计；对话超出时先丢弃最早的消息。</small></div></div>
        <p id="ai-form-status" class="ai-form-status" role="status" hidden></p>
        <div class="ai-form-actions">
          <button type="button" class="home-button danger" id="ai-delete" hidden>删除</button>
          <button type="button" class="home-button" id="ai-test">测试连接</button>
          <button type="submit" class="home-button primary" id="ai-save">保存</button>
        </div>
      </form>`;
    this.listView = this.get('.ai-list-view');
    this.form = this.get<HTMLFormElement>('#ai-form');

    const enabled = this.get<HTMLInputElement>('#ai-enabled');
    try { enabled.checked = localStorage.getItem(ENABLED_KEY) === 'true'; } catch { /* */ }
    enabled.addEventListener('change', () => {
      try { localStorage.setItem(ENABLED_KEY, String(enabled.checked)); } catch { /* */ }
      window.dispatchEvent(new CustomEvent('edge-ai-settings-changed'));
    });
    const terminalContext = this.get<HTMLInputElement>('#ai-terminal-context');
    terminalContext.checked = aiTerminalContextEnabled();
    terminalContext.addEventListener('change', () => {
      try { localStorage.setItem(TERMINAL_CONTEXT_KEY, String(terminalContext.checked)); } catch { /* */ }
    });
    this.get('#ai-audit-load').addEventListener('click', () => void this.loadAudit());
    this.get('#ai-new').addEventListener('click', () => this.openForm());
    this.get('.ai-back').addEventListener('click', () => this.closeForm());
    this.get('#ai-provider').addEventListener('change', () => this.applyPreset());
    this.get('.ai-reveal').addEventListener('click', () => {
      const input = this.get<HTMLInputElement>('#ai-key');
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      this.get('.ai-reveal').setAttribute('aria-pressed', String(reveal));
      this.get('.ai-reveal').setAttribute('aria-label', reveal ? '隐藏 API Key' : '显示 API Key');
    });
    this.get('.ai-add-header').addEventListener('click', () => this.addHeaderRow().querySelector('input')?.focus());
    this.section.querySelectorAll<HTMLButtonElement>('[data-api]').forEach((button) => {
      button.addEventListener('click', () => this.setApi(button.dataset.api as AIApi));
    });
    this.get('#ai-discover').addEventListener('click', () => void this.test(true));
    this.get('#ai-test').addEventListener('click', () => void this.test(false));
    this.get('#ai-delete').addEventListener('click', () => void this.remove());
    this.form.addEventListener('submit', (event) => { event.preventDefault(); void this.save(); });
  }

  private get<T extends HTMLElement = HTMLElement>(selector: string): T { return this.section.querySelector<T>(selector)!; }
  private value(selector: string): string { return this.get<HTMLInputElement>(selector).value.trim(); }

  async load(): Promise<void> {
    const status = this.get('#ai-config-status');
    try {
      const [{ providers }, env] = await Promise.all([
        api<{ providers: ProviderSummary[] }>('/api/ai/providers'),
        api<{ available: boolean; model: string | null }>('/api/ai/status').catch(() => ({ available: false, model: null })),
      ]);
      this.providers = providers;
      const active = activeAIProvider();
      if (!providers.some((provider) => provider.id === active)) setActive(providers[0]?.id ?? null);
      this.renderList();
      status.textContent = providers.length
        ? '右侧 AI 助手使用选中的配置。'
        : env.available
          ? `还没有 AI 配置；目前使用部署时设置的 AI_API_URL${env.model ? `（${env.model}）` : ''}。`
          : '还没有 AI 配置，点「新增配置」添加一个。';
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : '无法读取 AI 配置。';
    }
  }

  private async loadAudit(): Promise<void> {
    const list = this.get('#ai-audit-list');
    list.hidden = false;
    list.textContent = '正在读取…';
    try {
      const { entries } = await api<{ entries: AuditEntry[] }>('/api/ai/audit');
      if (!entries.length) { list.textContent = '还没有使用记录。'; return; }
      const table = document.createElement('table');
      const head = table.createTHead().insertRow();
      for (const label of ['时间', '主机', '配置 / 模型', '发送字数', '打码', '结果', '耗时']) head.append(Object.assign(document.createElement('th'), { textContent: label }));
      const body = table.createTBody();
      const time = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
      for (const entry of entries) {
        const row = body.insertRow();
        const cells = [
          time.format(entry.createdAt), entry.host || '—', `${entry.provider} / ${entry.model}`, String(entry.requestChars),
          entry.redacted ? `${entry.redacted} 处` : '—', AUDIT_STATUS[entry.status] ?? entry.status, `${(entry.durationMs / 1000).toFixed(1)} 秒`,
        ];
        for (const value of cells) row.insertCell().textContent = value;
        if (entry.status === 'error') row.classList.add('is-error');
      }
      list.replaceChildren(table);
    } catch (error) {
      list.textContent = error instanceof Error ? error.message : '无法读取使用记录。';
    }
  }

  private renderList(): void {
    const list = this.get('#ai-provider-list');
    list.replaceChildren();
    const active = activeAIProvider();
    for (const provider of this.providers) {
      const item = document.createElement('article');
      item.className = provider.id === active ? 'ai-provider-item active' : 'ai-provider-item';
      const pick = document.createElement('label'); pick.className = 'ai-provider-pick';
      const radio = document.createElement('input');
      radio.type = 'radio'; radio.name = 'ai-active'; radio.value = provider.id; radio.checked = provider.id === active;
      radio.addEventListener('change', () => { setActive(provider.id); this.renderList(); });
      const copy = document.createElement('span');
      const name = document.createElement('strong'); name.textContent = provider.name;
      const meta = document.createElement('small');
      meta.textContent = [PRESETS[provider.provider]?.label ?? provider.provider, provider.model || '未设默认模型', API_LABELS[provider.api]].join(' · ');
      copy.append(name, meta);
      pick.append(radio, copy);
      item.append(pick);
      if (provider.id === active) {
        const tag = document.createElement('span'); tag.className = 'ai-provider-tag'; tag.textContent = '使用中';
        item.append(tag);
      }
      const edit = document.createElement('button');
      edit.type = 'button'; edit.className = 'home-text-button'; edit.textContent = '编辑';
      edit.setAttribute('aria-label', `编辑 ${provider.name}`);
      edit.addEventListener('click', () => this.openForm(provider));
      item.append(edit);
      list.append(item);
    }
  }

  private openForm(provider?: ProviderSummary): void {
    this.editing = provider;
    this.form.reset();
    this.get('#ai-form-title').textContent = provider ? '编辑配置' : '新增配置';
    this.get<HTMLInputElement>('#ai-name').value = provider?.name ?? '';
    this.get<HTMLSelectElement>('#ai-provider').value = provider?.provider ?? 'custom';
    const key = this.get<HTMLInputElement>('#ai-key');
    key.type = 'password'; key.placeholder = provider?.hasApiKey ? SAVED_SECRET : 'Optional';
    this.get('.ai-reveal').setAttribute('aria-pressed', 'false');
    this.get<HTMLInputElement>('#ai-endpoint').value = provider?.endpoint ?? '';
    this.get<HTMLInputElement>('#ai-model').value = provider?.model ?? '';
    this.get<HTMLInputElement>('#ai-context').value = provider?.contextWindow ? String(provider.contextWindow) : '';
    this.get('#ai-model-options').replaceChildren();
    this.get('#ai-headers').replaceChildren();
    for (const header of provider?.headers ?? []) this.addHeaderRow(header.name, header.hasValue);
    this.setApi(provider?.api ?? 'chat');
    this.get('#ai-delete').hidden = !provider;
    this.showStatus('');
    this.listView.hidden = true;
    this.form.hidden = false;
    this.get<HTMLInputElement>('#ai-name').focus();
  }

  private closeForm(): void {
    this.form.hidden = true;
    this.listView.hidden = false;
    this.editing = undefined;
  }

  /** Picking a vendor fills its endpoint and API style, unless the user already typed their own endpoint. */
  private applyPreset(): void {
    const kind = this.get<HTMLSelectElement>('#ai-provider').value as ProviderKind;
    const preset = PRESETS[kind];
    const endpoint = this.get<HTMLInputElement>('#ai-endpoint');
    const presetEndpoints = Object.values(PRESETS).map((item) => item.endpoint);
    if (preset.endpoint && (!endpoint.value.trim() || presetEndpoints.includes(endpoint.value.trim()))) endpoint.value = preset.endpoint;
    if (kind !== 'custom') this.setApi(preset.api);
    const name = this.get<HTMLInputElement>('#ai-name');
    if (!name.value.trim() && kind !== 'custom') name.value = preset.label;
  }

  private setApi(value: AIApi): void {
    this.api = value;
    this.section.querySelectorAll<HTMLButtonElement>('[data-api]').forEach((button) => {
      button.setAttribute('aria-checked', String(button.dataset.api === value));
    });
  }

  private addHeaderRow(name = '', saved = false): HTMLElement {
    const row = document.createElement('div'); row.className = 'ai-header-row';
    const key = document.createElement('input');
    key.maxLength = 64; key.placeholder = '名称，例如 X-Org-Id'; key.value = name; key.spellcheck = false;
    key.setAttribute('aria-label', '请求头名称');
    const value = document.createElement('input');
    value.type = 'password'; value.maxLength = 4096; value.placeholder = saved ? SAVED_SECRET : '值'; value.spellcheck = false;
    value.setAttribute('aria-label', '请求头的值');
    const remove = document.createElement('button');
    remove.type = 'button'; remove.className = 'ai-header-remove'; remove.textContent = '×';
    remove.setAttribute('aria-label', '删除这个请求头');
    remove.addEventListener('click', () => row.remove());
    row.append(key, value, remove);
    this.get('#ai-headers').append(row);
    return row;
  }

  private collect(): Record<string, unknown> {
    const headers = [...this.section.querySelectorAll<HTMLElement>('.ai-header-row')].map((row) => {
      const [name, value] = row.querySelectorAll('input');
      return { name: name.value.trim(), value: value.value };
    }).filter((header) => header.name);
    const apiKey = this.get<HTMLInputElement>('#ai-key').value.trim();
    const context = this.value('#ai-context');
    return {
      ...(this.editing ? { id: this.editing.id } : {}),
      name: this.value('#ai-name'),
      provider: this.get<HTMLSelectElement>('#ai-provider').value,
      ...(apiKey ? { apiKey } : {}),
      endpoint: this.value('#ai-endpoint'),
      headers,
      api: this.api,
      model: this.value('#ai-model'),
      contextWindow: context ? Number(context) : null,
    };
  }

  private showStatus(message: string, ok = true): void {
    const status = this.get('#ai-form-status');
    status.textContent = message;
    status.hidden = !message;
    status.classList.toggle('is-error', !ok);
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    for (const id of ['#ai-save', '#ai-test', '#ai-discover', '#ai-delete']) this.get<HTMLButtonElement>(id).disabled = busy;
  }

  private async test(fillModel: boolean): Promise<void> {
    if (this.busy) return;
    if (!this.value('#ai-endpoint')) { this.showStatus('请先填写 Endpoint。', false); this.get('#ai-endpoint').focus(); return; }
    this.setBusy(true);
    this.showStatus('正在连接…');
    try {
      const { models } = await api<{ models: string[] }>('/api/ai/providers/test', 'POST', this.collect());
      const options = this.get('#ai-model-options');
      options.replaceChildren(...models.map((model) => Object.assign(document.createElement('option'), { value: model })));
      const model = this.get<HTMLInputElement>('#ai-model');
      if (fillModel && !model.value && models.length) model.value = models[0];
      this.showStatus(models.length ? `连接成功，发现 ${models.length} 个模型，可在「默认模型」中选择。` : '连接成功，但服务没有返回模型列表，请手动填写模型 ID。');
      if (fillModel) model.focus();
    } catch (error) {
      this.showStatus(error instanceof Error ? error.message : '连接失败。', false);
    } finally { this.setBusy(false); }
  }

  private async save(): Promise<void> {
    if (this.busy || !this.form.reportValidity()) return;
    this.setBusy(true);
    try {
      const body = this.collect();
      const { provider } = this.editing
        ? await api<{ provider: ProviderSummary }>(`/api/ai/providers/${this.editing.id}`, 'PUT', body)
        : await api<{ provider: ProviderSummary }>('/api/ai/providers', 'POST', body);
      if (!activeAIProvider()) setActive(provider.id);
      this.closeForm();
      await this.load();
    } catch (error) {
      this.showStatus(error instanceof Error ? error.message : '保存失败。', false);
    } finally { this.setBusy(false); }
  }

  private async remove(): Promise<void> {
    const provider = this.editing;
    if (!provider || this.busy || !confirm(`删除 AI 配置「${provider.name}」？保存的 API Key 会一并删除。`)) return;
    this.setBusy(true);
    try {
      await api(`/api/ai/providers/${provider.id}`, 'DELETE');
      if (activeAIProvider() === provider.id) setActive(null);
      this.closeForm();
      await this.load();
    } catch (error) {
      this.showStatus(error instanceof Error ? error.message : '删除失败。', false);
    } finally { this.setBusy(false); }
  }
}
