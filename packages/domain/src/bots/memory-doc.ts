import { MEMORY_INDEX_LINE_CAP, MEMORY_LINE_MAX } from './model.ts';

/** 看着像密钥的行：拒收（规则也告诉 Bot 不存，这里是兜底）。 */
const SECRET = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S{6,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./
];
export const looksSecret = (text: string): boolean => SECRET.some((re) => re.test(text));

export const MEMORY_SEED = '# 记忆\n\n一行一条：日期 + 事实。细节放 memory/<主题>.md。\n';

const pad = (n: number) => String(n).padStart(2, '0');
/** 'YYYY-MM-DD'，按给定时区偏移（分钟，东正）算，domain 不读时区库。 */
export function dayOf(at: number, offsetMinutes = 0): string {
  const d = new Date(at + offsetMinutes * 60_000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export type MemoryEdit = { ok: true; body: string } | { ok: false; reason: string };

const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
const factOf = (line: string) => norm(line.replace(/^\s*[-*]\s*/, '').replace(/^\d{4}-\d{2}-\d{2}\s+/, ''));

/** 追加一行「- 日期 事实」；同一条事实已在就不重复。 */
export function addMemoryLine(body: string, fact: string, day: string): MemoryEdit {
  const text = norm(fact);
  if (!text) return { ok: false, reason: '记忆不能为空' };
  if (text.length > MEMORY_LINE_MAX) return { ok: false, reason: `一行最多 ${MEMORY_LINE_MAX} 字，细节放主题文件` };
  if (looksSecret(text)) return { ok: false, reason: '看起来像密钥，不能存进记忆' };
  const base = body.trim() ? body : MEMORY_SEED;
  if (base.split('\n').some((line) => /^\s*[-*]\s/.test(line) && factOf(line) === text)) return { ok: true, body: base };
  return { ok: true, body: `${base.replace(/\n*$/, '\n')}- ${day} ${text}\n` };
}

/** 按原文删一行（忽略日期前缀与空白差异）。 */
export function forgetMemoryLine(body: string, fact: string): MemoryEdit {
  const text = norm(fact);
  const lines = body.split('\n');
  const keep = lines.filter((line) => !(/^\s*[-*]\s/.test(line) && factOf(line) === text));
  if (keep.length === lines.length) return { ok: false, reason: '记忆里没有这一行，原文要一致' };
  return { ok: true, body: keep.join('\n') };
}

export interface MemoryLine { readonly day: string | null; readonly text: string }
export function memoryLines(body: string): MemoryLine[] {
  return body.split('\n').filter((line) => /^\s*[-*]\s/.test(line)).map((line) => {
    const m = /^\s*[-*]\s*(\d{4}-\d{2}-\d{2})?\s*(.*)$/.exec(line)!;
    return { day: m[1] ?? null, text: m[2]!.trim() };
  });
}

/** 注入时截断：只载入前 cap 行，说明还剩几行。 */
export function capMemory(body: string, cap = MEMORY_INDEX_LINE_CAP): string {
  const lines = body.trim().split('\n');
  if (lines.length <= cap) return lines.join('\n');
  return [...lines.slice(0, cap), `（另有 ${lines.length - cap} 行未载入，用 bot.memory.read 读 MEMORY.md）`].join('\n');
}
