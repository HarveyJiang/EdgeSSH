// 发往第三方 AI 之前的最后一道关：终端输出和提问里常见格式的凭据一律换成占位符。
// 宁可误伤一段普通文本，也不能把私钥或令牌送出 Worker。

const MASK = '[已打码]';

interface Rule { pattern: RegExp; replace: (match: string, ...groups: string[]) => string }

const RULES: Rule[] = [
  // PEM / OpenSSH 私钥块，含加密私钥和 PuTTY 格式头。
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, replace: () => '[已打码：私钥]' },
  { pattern: /PuTTY-User-Key-File-\d+:[\s\S]*?(?:Private-MAC: *[0-9a-f]+|$)/gi, replace: () => '[已打码：私钥]' },
  // URL 里的账号密码：scheme://user:pass@host
  { pattern: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)[^\s/:@'"]+:[^\s/@'"]+@/gi, replace: (_m, scheme) => `${scheme}${MASK}@` },
  // Authorization 头。
  { pattern: /\b(authorization\s*[:=]\s*["']?(?:bearer|basic|token|digest)\s+)[^\s"',;]+/gi, replace: (_m, head) => `${head}${MASK}` },
  { pattern: /\b(bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, replace: (_m, head) => `${head}${MASK}` },
  // 已知前缀的令牌。
  { pattern: /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,})/g, replace: () => MASK },
  { pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g, replace: () => MASK },
  { pattern: /\b(?:glpat-[A-Za-z0-9_-]{20,})/g, replace: () => MASK },
  { pattern: /\b(?:xox[abprs]-[A-Za-z0-9-]{10,})/g, replace: () => MASK },
  { pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replace: () => MASK },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: () => MASK },
  { pattern: /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/g, replace: () => MASK },
  { pattern: /\bnpm_[A-Za-z0-9]{36}\b/g, replace: () => MASK },
  { pattern: /\bhf_[A-Za-z0-9]{30,}\b/g, replace: () => MASK },
  // JWT：三段 base64url。
  { pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, replace: () => MASK },
  // key=value / key: value / "key": "value"，只遮住值。
  {
    pattern: /((?:["']?)\b[\w.-]*(?:password|passwd|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential)[\w.-]*["']?\s*[:=]\s*)(["']?)(?!\[已打码)(?!(?:bearer|basic|token|digest)\s)([^\s"',;}]{4,})\2/gi,
    replace: (_m, head, quote) => `${head}${quote}${MASK}${quote}`,
  },
  // 命令行参数：--password xxx / -p'xxx' 这类显式口令。
  { pattern: /(\s--?(?:password|passwd|pass|token|secret|api-key)[= ])(\S{4,})/gi, replace: (_m, head) => `${head}${MASK}` },
  { pattern: /(\bmysql\b[^\n]*?\s-p)(\S{4,})/g, replace: (_m, head) => `${head}${MASK}` },
];

export interface RedactResult { text: string; count: number }

export function redactSecrets(input: string): RedactResult {
  let text = input;
  let count = 0;
  for (const rule of RULES) {
    text = text.replace(rule.pattern, (...args) => {
      const match = args[0] as string;
      const groups = args.slice(1, -2) as string[];
      const replaced = rule.replace(match, ...groups);
      if (replaced !== match) count += 1;
      return replaced;
    });
  }
  return { text, count };
}
