/**
 * 墙钟定时（对齐 Orca automation schedules：hourly / daily / weekdays / weekly / cron / RRULE，按时区）。纯函数。
 * 内部统一存 5 段 cron（分 时 日 月 周），RRULE 只认能翻成 cron 的子集。
 */

export interface ParsedCron {
  readonly minutes: readonly number[]; readonly hours: readonly number[];
  readonly days: readonly number[] | null; readonly months: readonly number[]; readonly weekdays: readonly number[] | null;
}
export type SchedulePreset = 'hourly' | 'daily' | 'weekdays' | 'weekly';
export const SCHEDULE_PRESETS: readonly SchedulePreset[] = ['hourly', 'daily', 'weekdays', 'weekly'];
export const DEFAULT_BOT_TIMEZONE = 'Asia/Shanghai';

const NAMES: Record<string, number> = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };
const RR_DAYS: Record<string, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function field(raw: string, min: number, max: number, names?: Record<string, number>): number[] | null {
  const out = new Set<number>();
  for (const part of raw.split(',')) {
    const m = /^(\*|[A-Za-z]{3}|\d+)(?:-([A-Za-z]{3}|\d+))?(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return null;
    const val = (s: string) => (names && /^[A-Za-z]{3}$/.test(s) ? names[s.toUpperCase()] ?? NaN : Number(s));
    let lo = m[1] === '*' ? min : val(m[1]!);
    let hi = m[1] === '*' ? max : m[2] !== undefined ? val(m[2]) : m[3] !== undefined ? max : lo;
    const step = m[3] !== undefined ? Number(m[3]) : 1;
    if (max === 7 && hi === 7) hi = 7; // 周日可以写 0 或 7
    if (![lo, hi, step].every(Number.isInteger) || step < 1 || lo < min || hi > max || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(max === 7 && v === 7 ? 0 : v);
    lo = hi;
  }
  return [...out].sort((a, b) => a - b);
}

/** 解析 5 段 cron；不合法 = null。 */
export function parseCron(expr: string): ParsedCron | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [mi, h, d, mo, w] = parts as [string, string, string, string, string];
  const minutes = field(mi, 0, 59); const hours = field(h, 0, 23);
  const days = d === '*' || d === '?' ? null : field(d, 1, 31);
  const months = field(mo, 1, 12);
  const weekdays = w === '*' || w === '?' ? null : field(w, 0, 7, NAMES);
  if (!minutes || !hours || !months || (d !== '*' && d !== '?' && !days) || (w !== '*' && w !== '?' && !weekdays)) return null;
  return { minutes, hours, days, months, weekdays };
}

/** RRULE 子集 → cron：FREQ=HOURLY|DAILY|WEEKLY|MONTHLY，INTERVAL（只限小时），BYDAY、BYHOUR、BYMINUTE、BYMONTHDAY。 */
export function rruleToCron(rrule: string): string | null {
  const body = rrule.trim().replace(/^RRULE:/i, '');
  const kv = new Map<string, string>();
  for (const part of body.split(';')) {
    const [k, v] = part.split('=');
    if (!k || v === undefined) return null;
    kv.set(k.toUpperCase(), v.toUpperCase());
  }
  const freq = kv.get('FREQ');
  const interval = Number(kv.get('INTERVAL') ?? '1');
  if (!Number.isInteger(interval) || interval < 1) return null;
  for (const k of kv.keys()) if (!['FREQ', 'INTERVAL', 'BYDAY', 'BYHOUR', 'BYMINUTE', 'BYMONTHDAY', 'WKST'].includes(k)) return null;
  const minute = kv.get('BYMINUTE') ?? '0';
  const hour = kv.get('BYHOUR');
  const byday = kv.get('BYDAY');
  const days = byday ? byday.split(',').map((d) => RR_DAYS[d]) : null;
  if (days && days.some((d) => d === undefined)) return null;
  const dow = days ? days.join(',') : '*';
  let cron: string;
  if (freq === 'HOURLY') cron = `${minute} ${hour ?? (interval > 1 ? `*/${interval}` : '*')} * * ${dow}`;
  else if (interval !== 1) return null;
  else if (freq === 'DAILY') cron = `${minute} ${hour ?? '9'} * * ${dow}`;
  else if (freq === 'WEEKLY') cron = `${minute} ${hour ?? '9'} * * ${days ? dow : '1'}`;
  else if (freq === 'MONTHLY') cron = `${minute} ${hour ?? '9'} ${kv.get('BYMONTHDAY') ?? '1'} * *`;
  else return null;
  return parseCron(cron) ? cron : null;
}

/** 预设 → cron；at = "HH:MM"，weekday 0–6（周日 0）。 */
export function presetCron(preset: SchedulePreset, at = '09:00', weekday = 1): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(at);
  if (!m) return null;
  const h = Number(m[1]); const mi = Number(m[2]);
  if (h > 23 || mi > 59 || !Number.isInteger(weekday) || weekday < 0 || weekday > 6) return null;
  if (preset === 'hourly') return `${mi} * * * *`;
  if (preset === 'daily') return `${mi} ${h} * * *`;
  if (preset === 'weekdays') return `${mi} ${h} * * 1-5`;
  return `${mi} ${h} * * ${weekday}`;
}

/** 输入（cron / RRULE / 预设名）规范成 cron；错误给中文原因。 */
export function normalizeSchedule(input: { cron?: string; rrule?: string; preset?: string; at?: string; weekday?: number }): { ok: true; cron: string } | { ok: false; reason: string } {
  if (input.preset) {
    if (!(SCHEDULE_PRESETS as readonly string[]).includes(input.preset)) return { ok: false, reason: '预设只有 hourly / daily / weekdays / weekly' };
    const c = presetCron(input.preset as SchedulePreset, input.at, input.weekday);
    return c ? { ok: true, cron: c } : { ok: false, reason: '时间要写成 HH:MM，星期 0–6' };
  }
  if (input.rrule) { const c = rruleToCron(input.rrule); return c ? { ok: true, cron: c } : { ok: false, reason: 'RRULE 只支持 FREQ=HOURLY/DAILY/WEEKLY/MONTHLY + BYDAY/BYHOUR/BYMINUTE/BYMONTHDAY' }; }
  if (input.cron) {
    if (input.cron.length > 200) return { ok: false, reason: 'cron 太长' };
    const p = parseCron(input.cron);
    if (!p) return { ok: false, reason: 'cron 要 5 段：分 时 日 月 周' };
    // 每分钟都跑的不收：最密每 5 分钟。
    if (p.hours.length === 24 && minGap(p.minutes) < 5) return { ok: false, reason: '最密每 5 分钟' };
    return { ok: true, cron: input.cron.trim().split(/\s+/).join(' ') };
  }
  return { ok: false, reason: '要给 cron、rrule 或 preset' };
}
function minGap(mins: readonly number[]): number {
  if (mins.length <= 1) return 60;
  let gap = 60 - mins[mins.length - 1]! + mins[0]!;
  for (let i = 1; i < mins.length; i++) gap = Math.min(gap, mins[i]! - mins[i - 1]!);
  return gap;
}

const safeZone = (tz: string): string => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'UTC'; } };
const fmtCache = new Map<string, Intl.DateTimeFormat>();
/** 某时刻在时区里的墙钟（wd：0 = 周日）。 */
export function partsIn(at: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; wd: number } {
  let f = fmtCache.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' }); fmtCache.set(tz, f); }
  const p = Object.fromEntries(f.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), wd: NAMES[String(p.weekday).toUpperCase()] ?? 0 };
}
/** 时区里的墙钟 → UTC 毫秒（两次校正，夏令时跳过的时刻顺延）。 */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): number {
  const tz = safeZone(timeZone);
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = partsIn(guess, tz);
    const seen = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
    if (seen === want) return guess;
    guess += want - seen;
  }
  return guess;
}

/** after 之后（不含）cron 的下一次，时区墙钟；400 天内找不到 = null。 */
export function nextCronAt(expr: string | ParsedCron, after: number, timeZone: string): number | null {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  if (!c) return null;
  const tz = safeZone(timeZone);
  const start = partsIn(after, tz);
  let day = Date.UTC(start.y, start.mo - 1, start.d);
  for (let i = 0; i < 400; i++, day += 86_400_000) {
    const dt = new Date(day);
    const y = dt.getUTCFullYear(); const mo = dt.getUTCMonth() + 1; const d = dt.getUTCDate(); const wd = dt.getUTCDay();
    if (!c.months.includes(mo)) continue;
    const domOk = c.days ? c.days.includes(d) : true; const dowOk = c.weekdays ? c.weekdays.includes(wd) : true;
    // cron 语义：日和周都限定时，任一满足即可。
    if (c.days && c.weekdays ? !(domOk || dowOk) : !(domOk && dowOk)) continue;
    for (const h of c.hours) for (const mi of c.minutes) {
      const at = zonedTime(y, mo, d, h, mi, tz);
      if (at > after) return at;
    }
  }
  return null;
}

const WD = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const pad = (n: number) => String(n).padStart(2, '0');
/** 给人看的 cron 摘要（常见形状说人话，别的原样）。 */
export function describeCron(expr: string): string {
  const c = parseCron(expr);
  if (!c) return expr;
  const parts = expr.split(' ');
  const timeOf = () => (c.hours.length === 1 && c.minutes.length === 1 ? `${pad(c.hours[0]!)}:${pad(c.minutes[0]!)}` : null);
  if (c.days === null && c.months.length === 12) {
    if (c.hours.length === 24 && c.minutes.length === 1 && c.weekdays === null) return `每小时 ${pad(c.minutes[0]!)} 分`;
    if (parts[1]!.startsWith('*/') && c.minutes.length === 1 && c.weekdays === null) return `每 ${parts[1]!.slice(2)} 小时`;
    const t = timeOf();
    if (t && c.weekdays === null) return `每天 ${t}`;
    if (t && c.weekdays && c.weekdays.join() === '1,2,3,4,5') return `工作日 ${t}`;
    if (t && c.weekdays) return `每${c.weekdays.map((w) => WD[w]).join('、')} ${t}`;
    if (c.minutes.length === 1 && c.weekdays && c.weekdays.join() === '1,2,3,4,5') return `工作日 ${c.hours.map((h) => `${pad(h)}:${pad(c.minutes[0]!)}`).join('、')}`;
    if (c.minutes.length === 1 && c.weekdays === null) return `每天 ${c.hours.map((h) => `${pad(h)}:${pad(c.minutes[0]!)}`).join('、')}`;
  }
  if (c.days && c.days.length === 1 && c.months.length === 12 && c.weekdays === null && timeOf()) return `每月 ${c.days[0]} 号 ${timeOf()}`;
  return `cron ${expr}`;
}
