import type { HostSystemInfo } from './cloud-api';

export const AI_TERMINAL_LINES = 80;
export const AI_TERMINAL_CHARS = 8000;

interface BufferLine { isWrapped: boolean; translateToString(trimRight?: boolean): string }
interface TerminalLike { buffer: { active: { length: number; getLine(y: number): BufferLine | undefined } } }

/** Last screenfuls of the shell as plain text; soft-wrapped rows are joined back into one line. */
export function terminalTail(terminal: TerminalLike, lines = AI_TERMINAL_LINES, maxChars = AI_TERMINAL_CHARS): string {
  const buffer = terminal.buffer.active;
  const logical: string[] = [];
  for (let y = 0; y < buffer.length; y += 1) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && logical.length) logical[logical.length - 1] += text;
    else logical.push(text);
  }
  while (logical.length && !logical[logical.length - 1].trim()) logical.pop();
  let tail = logical.slice(-lines).join('\n');
  if (tail.length > maxChars) tail = tail.slice(-maxChars);
  return tail;
}

export interface HostContext {
  name?: string;
  target?: string;
  state: string;
  system?: HostSystemInfo | null;
  output?: string;
}

export function buildHostContext(context: HostContext): string {
  const lines = [
    '你是 EdgeSSH 里的运维助手，帮助用户理解和操作当前 SSH 主机。',
    '你不能直接在主机上执行命令；需要操作时给出完整命令，由用户自己在终端运行，并说明风险较高的命令会做什么。',
  ];
  if (context.target) lines.push(`当前主机：${context.name ? `${context.name}（${context.target}）` : context.target}`);
  lines.push(`连接状态：${context.state}`);
  const system = context.system;
  if (system) {
    const os = [system.name || system.distribution, system.version, system.architecture].filter(Boolean).join(' · ');
    if (os) lines.push(`操作系统：${os}`);
  }
  if (context.output) {
    lines.push(`以下是终端最近的输出（最多 ${AI_TERMINAL_LINES} 行，可能被截断）：`, '```text', context.output, '```');
  }
  return lines.join('\n');
}
