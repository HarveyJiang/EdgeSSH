// 右侧 AI 助手：按主机分开的对话、流式回复、停止、命令卡片和终端选区引用。
// 这里只管界面；凭据打码、频率限制和使用记录都在 Worker 端，浏览器绕不过去。

import { assessCommand, isShellBlock, sanitizeCommand, splitReply } from './agent-commands';
import { activeAIProvider } from './ai-settings';

type InsertResult = 'ok' | 'offline' | 'multiline';

export interface AgentPanelOptions {
  conversation: HTMLElement;
  composer: HTMLFormElement;
  input: HTMLTextAreaElement;
  send: HTMLButtonElement;
  quote: HTMLButtonElement;
  clear: HTMLButtonElement;
  /** Conversation bucket: one per host, so switching tabs never mixes two machines. */
  hostKey(): string;
  /** `user@host:port` for the usage log; empty without a session. */
  hostLabel(): string;
  /** System prompt with host facts and (if allowed) the terminal tail. */
  hostContext(): string;
  enabled(): boolean;
  insertIntoTerminal(command: string): InsertResult;
  notify(message: string, tone?: 'info' | 'error'): void;
}

interface Turn {
  role: 'user' | 'assistant';
  content: string;
  error?: boolean;
  redacted?: number;
  notice?: string;
  streaming?: boolean;
}

/** `/api/ai/chat` accepts at most 30 messages, the host context included. */
const HISTORY_LIMIT = 29;
const QUOTE_LIMIT = 8000;
const SEND_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M5 12l7-7 7 7" /></svg>';
const STOP_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5" /></svg>';

export class AgentPanel {
  private readonly conversations = new Map<string, Turn[]>();
  private readonly bubbles = new WeakMap<Turn, HTMLElement>();
  private readonly emptyState: HTMLElement | null;
  private shownKey = '';
  private controller: AbortController | null = null;
  private renderQueued = new Set<Turn>();
  private selection = '';

  constructor(private readonly options: AgentPanelOptions) {
    this.emptyState = options.conversation.querySelector('.agent-empty');
    options.input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (!this.controller) options.composer.requestSubmit();
    });
    options.composer.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.controller) this.stop();
      else void this.ask();
    });
    options.quote.addEventListener('click', () => this.quoteSelection());
    options.clear.addEventListener('click', () => {
      if (this.controller) this.stop();
      this.conversations.delete(this.options.hostKey());
      this.render();
    });
    this.render();
  }

  /** Called when the front session changes; redraws only if the host actually changed. */
  hostChanged(): void {
    if (this.options.hostKey() !== this.shownKey) this.render();
  }

  /** Latest terminal selection; an empty string hides the quote chip. */
  setSelection(text: string): void {
    this.selection = text.trim() ? text.slice(0, QUOTE_LIMIT) : '';
    const lines = this.selection ? this.selection.split('\n').length : 0;
    this.options.quote.hidden = !this.selection;
    this.options.quote.textContent = lines ? `引用终端选中内容（${lines} 行）` : '';
  }

  private turns(key = this.options.hostKey()): Turn[] {
    let list = this.conversations.get(key);
    if (!list) { list = []; this.conversations.set(key, list); }
    return list;
  }

  private quoteSelection(): void {
    if (!this.selection) return;
    const input = this.options.input;
    const block = `\`\`\`text\n${this.selection}\n\`\`\`\n`;
    input.value = input.value ? `${block}${input.value}` : block;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    this.setSelection('');
  }

  private setBusy(busy: boolean): void {
    const button = this.options.send;
    button.innerHTML = busy ? STOP_ICON : SEND_ICON;
    button.classList.toggle('is-stop', busy);
    button.setAttribute('aria-label', busy ? '停止生成' : '发送');
    button.title = busy ? '停止生成' : '发送';
  }

  stop(): void {
    this.controller?.abort();
  }

  private async ask(): Promise<void> {
    const text = this.options.input.value.trim();
    if (!text) return;
    const key = this.options.hostKey();
    const turns = this.turns(key);
    if (!this.options.enabled()) {
      turns.push({ role: 'assistant', content: 'AI 助手尚未启用。请在“设置 → AI 助手”中启用并保存。', error: true });
      this.render();
      return;
    }
    const history = turns.filter((turn) => !turn.error && turn.content).slice(-(HISTORY_LIMIT - 1))
      .map(({ role, content }) => ({ role, content }));
    turns.push({ role: 'user', content: text });
    const reply: Turn = { role: 'assistant', content: '', streaming: true };
    turns.push(reply);
    this.options.input.value = '';
    this.render();

    const controller = new AbortController();
    this.controller = controller;
    this.setBusy(true);
    try {
      const response = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: activeAIProvider() ?? undefined,
          host: this.options.hostLabel(),
          stream: true,
          messages: [{ role: 'system', content: this.options.hostContext() }, ...history, { role: 'user', content: text }],
        }),
        signal: controller.signal,
      });
      if (!(response.headers.get('Content-Type') ?? '').includes('ndjson')) {
        const payload = await response.json().catch(() => ({})) as { content?: string; error?: string; redacted?: number };
        if (!response.ok) throw new Error(payload.error || `AI 请求失败（${response.status}）`);
        reply.content = payload.content ?? '';
        reply.redacted = payload.redacted;
      } else {
        await this.readStream(response, reply);
      }
    } catch (error) {
      if (controller.signal.aborted) reply.notice = reply.content ? '已停止生成。' : '已停止。';
      else {
        reply.error = !reply.content;
        const message = error instanceof Error ? error.message : 'AI 请求失败';
        if (reply.content) reply.notice = message; else reply.content = message;
      }
    } finally {
      reply.streaming = false;
      if (this.controller === controller) this.controller = null;
      this.setBusy(false);
      this.paint(reply);
    }
  }

  private async readStream(response: Response, reply: Turn): Promise<void> {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let event: { delta?: string; error?: string; redacted?: number; notice?: string; done?: boolean };
        try { event = JSON.parse(line); } catch { continue; }
        if (typeof event.redacted === 'number') reply.redacted = event.redacted;
        if (typeof event.delta === 'string') reply.content += event.delta;
        if (typeof event.notice === 'string') reply.notice = event.notice;
        if (typeof event.error === 'string') throw new Error(event.error);
      }
      this.schedulePaint(reply);
    }
  }

  private schedulePaint(turn: Turn): void {
    if (this.renderQueued.has(turn)) return;
    this.renderQueued.add(turn);
    requestAnimationFrame(() => {
      this.renderQueued.delete(turn);
      this.paint(turn);
    });
  }

  private render(): void {
    const key = this.options.hostKey();
    this.shownKey = key;
    const { conversation } = this.options;
    conversation.replaceChildren();
    const turns = this.conversations.get(key) ?? [];
    if (!turns.length && this.emptyState) conversation.append(this.emptyState);
    for (const turn of turns) conversation.append(this.bubble(turn));
    this.options.clear.hidden = !turns.length;
    conversation.scrollTop = conversation.scrollHeight;
  }

  private bubble(turn: Turn): HTMLElement {
    const article = document.createElement('article');
    article.className = `agent-message ${turn.role}`;
    this.bubbles.set(turn, article);
    this.fill(article, turn);
    return article;
  }

  /** Repaints one message in place if it belongs to the conversation on screen. */
  private paint(turn: Turn): void {
    const article = this.bubbles.get(turn);
    if (!article?.isConnected) return;
    const { conversation } = this.options;
    const pinned = conversation.scrollHeight - conversation.scrollTop - conversation.clientHeight < 40;
    this.fill(article, turn);
    this.options.clear.hidden = false;
    if (pinned) conversation.scrollTop = conversation.scrollHeight;
  }

  private fill(article: HTMLElement, turn: Turn): void {
    const role = document.createElement('span');
    role.className = 'agent-message-role';
    role.textContent = turn.role === 'user' ? '你' : 'AI';
    const body = document.createElement('div');
    body.className = `agent-message-body${turn.error ? ' is-error' : ''}`;
    if (turn.role === 'user' || turn.error) body.textContent = turn.content;
    else if (!turn.content && turn.streaming) body.append(Object.assign(document.createElement('span'), { className: 'agent-typing', textContent: '正在思考…' }));
    else for (const segment of splitReply(turn.content)) body.append(segment.kind === 'text' ? this.text(segment.text) : this.codeCard(segment.code, segment.language, segment.complete && !turn.streaming));
    article.replaceChildren(role, body);
    if (turn.redacted) article.append(this.note(`已自动打码 ${turn.redacted} 处疑似密钥或口令后再发送给 AI。`));
    if (turn.notice) article.append(this.note(turn.notice));
  }

  private note(text: string): HTMLElement {
    const note = document.createElement('small');
    note.className = 'agent-message-note';
    note.textContent = text;
    return note;
  }

  /** Plain text with `inline code`; built from text nodes only, never HTML. */
  private text(text: string): DocumentFragment {
    const fragment = document.createDocumentFragment();
    text.split(/(`[^`\n]+`)/).forEach((part) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
        fragment.append(Object.assign(document.createElement('code'), { textContent: part.slice(1, -1) }));
      } else if (part) fragment.append(document.createTextNode(part));
    });
    return fragment;
  }

  private codeCard(code: string, language: string, complete: boolean): HTMLElement {
    const card = document.createElement('div');
    card.className = 'agent-code';
    const command = sanitizeCommand(code);
    const risks = isShellBlock(language) ? assessCommand(command) : [];
    const header = document.createElement('div');
    header.className = 'agent-code-header';
    header.append(Object.assign(document.createElement('span'), { className: 'agent-code-lang', textContent: language || 'shell' }));
    if (risks.length) {
      const badge = Object.assign(document.createElement('span'), { className: 'agent-code-risk', textContent: '高风险' });
      badge.title = risks.join('；');
      header.append(badge);
    }
    const actions = document.createElement('div');
    actions.className = 'agent-code-actions';
    if (complete) {
      actions.append(this.action('复制', () => {
        void navigator.clipboard.writeText(code).then(
          () => this.options.notify('已复制。'),
          () => this.options.notify('复制失败，请手动选择文本。', 'error'),
        );
      }));
      if (isShellBlock(language) && command) actions.append(this.action('插入终端', () => this.insert(command, risks), '插入到当前终端的输入行，不会自动执行'));
    }
    header.append(actions);
    const pre = document.createElement('pre');
    pre.textContent = code;
    card.append(header, pre);
    if (risks.length) card.append(Object.assign(document.createElement('p'), { className: 'agent-code-warning', textContent: `注意：${risks.join('；')}。执行前请确认目标和影响。` }));
    return card;
  }

  private action(label: string, run: () => void, title = label): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'agent-code-action';
    button.textContent = label;
    button.title = title;
    button.addEventListener('click', run);
    return button;
  }

  private insert(command: string, risks: string[]): void {
    if (risks.length && !confirm(`这条命令有风险：${risks.join('；')}。\n\n${command}\n\n仍然插入终端吗？插入后不会自动执行，需要你自己按回车。`)) return;
    const result = this.options.insertIntoTerminal(command);
    if (result === 'offline') this.options.notify('当前没有已连接的会话，无法插入。', 'error');
    else if (result === 'multiline') this.options.notify('当前 Shell 不支持安全粘贴多行命令，请复制后自行逐行执行。', 'error');
    else this.options.notify('已插入终端，确认无误后按回车执行。');
  }
}
