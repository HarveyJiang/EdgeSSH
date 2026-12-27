// AI 回复里的命令只是建议：这里负责把它切出来、洗干净、标出风险，
// 真正写进终端的永远是用户确认过、且不带回车的文本。

export type ReplySegment = { kind: 'text'; text: string } | { kind: 'code'; language: string; code: string; complete: boolean };

/** Splits fenced code blocks out of a (possibly still streaming) reply. */
export function splitReply(reply: string): ReplySegment[] {
  const segments: ReplySegment[] = [];
  const fence = /```([\w+.-]*)[^\n]*\n?([\s\S]*?)(```|$)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(reply)) !== null) {
    if (match.index > last) segments.push({ kind: 'text', text: reply.slice(last, match.index) });
    segments.push({ kind: 'code', language: match[1].toLowerCase(), code: match[2].replace(/\n$/, ''), complete: match[3] === '```' });
    last = fence.lastIndex;
    if (match[0].length === 0) break;
  }
  if (last < reply.length) segments.push({ kind: 'text', text: reply.slice(last) });
  return segments.filter((segment) => segment.kind === 'code' || segment.text.length > 0);
}

/** Languages whose blocks are shell input rather than file contents or output. */
export function isShellBlock(language: string): boolean {
  return ['', 'sh', 'bash', 'shell', 'zsh', 'console', 'shell-session', 'fish', 'ps', 'powershell', 'cmd'].includes(language);
}

/**
 * 去掉所有控制字符（含 ESC，防止伪造括号粘贴结束符或终端转义序列）、回车和结尾换行，
 * 并去掉行首的 `$ ` 提示符（`# ` 不动：它更可能是注释）。插入终端后由用户自己按回车。
 */
export function sanitizeCommand(code: string): string {
  return code
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\$\s+/, ''))
    .join('\n')
    .replace(/\s+$/, '');
}

const DANGER: Array<[RegExp, string]> = [
  [/\brm\s+(?:-[a-zA-Z]*[rRf][a-zA-Z]*\s+|--(?:recursive|force)\s+)/, '递归或强制删除文件'],
  [/\bfind\b[^\n]*(?:-delete\b|-exec\s+rm\b)/, '批量删除文件'],
  [/\b(?:mkfs(?:\.\w+)?|fdisk|sfdisk|parted|wipefs|blkdiscard)\b/, '改写磁盘或分区'],
  [/\bdd\b[^\n]*\bof=\/dev\//, '直接写入磁盘设备'],
  [/>\s*\/dev\/(?:sd|nvme|vd|xvd|hd|mmcblk)/, '直接写入磁盘设备'],
  [/\b(?:shutdown|reboot|halt|poweroff)\b|\binit\s+[06]\b|\bsystemctl\s+(?:reboot|poweroff|halt)\b/, '关机或重启主机'],
  [/\bsystemctl\s+(?:stop|disable|mask|kill)\b|\bservice\s+\S+\s+stop\b/, '停止系统服务'],
  [/\b(?:systemctl\s+restart|service)\s+(?:ssh|sshd)\b|\b(?:ifdown|ip\s+link\s+set\s+\S+\s+down)\b/, '可能断开当前 SSH 连接'],
  [/\b(?:chmod|chown|chgrp)\s+(?:-[a-zA-Z]*R[a-zA-Z]*\s+)/, '递归修改权限或属主'],
  [/\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/, '下载脚本并直接执行'],
  [/\b(?:iptables|ip6tables)\s+(?:-F|--flush|-X|-P\s+\w+\s+DROP)\b|\bnft\s+flush\b|\bufw\s+(?:disable|reset)\b/, '清空或改写防火墙规则（可能把自己锁在外面）'],
  [/\b(?:userdel|deluser|groupdel|passwd|chpasswd)\b|\busermod\s+-L\b/, '修改或删除系统账号'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, 'Fork 炸弹'],
  [/\bkill(?:all)?\s+-9\s+-1\b|\bkillall\b|\bpkill\b/, '批量结束进程'],
  [/\b(?:drop\s+(?:database|schema|table)|truncate\s+table)\b/i, '删除数据库或数据表'],
  [/\bdocker\s+(?:system\s+prune|volume\s+(?:rm|prune)|rm\s+-f|rmi\s+-f)\b|\bkubectl\s+delete\b/, '删除容器、镜像、数据卷或集群资源'],
  [/\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f|push\s+(?:-f|--force))\b/, '丢弃代码改动或强推'],
  [/\bcrontab\s+-r\b/, '清空定时任务'],
  [/(?:^|[^>])>\s*\/etc\/\S+/m, '覆盖系统配置文件'],
  [/\bmv\s+[^\n]*\s\/dev\/null\b/, '把文件移到 /dev/null'],
];

/** Reasons a command deserves a second look before it reaches a shell; empty when nothing matched. */
export function assessCommand(command: string): string[] {
  return [...new Set(DANGER.filter(([pattern]) => pattern.test(command)).map(([, reason]) => reason))];
}
