import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeCron, nextCronAt, normalizeSchedule, parseCron, rruleToCron, zonedTime } from './schedule.ts';

const SH = 'Asia/Shanghai';
test('cron 解析：范围、步长、列表、周名、周日 7', () => {
  assert.deepEqual(parseCron('*/15 8-10 * * MON-FRI')?.minutes, [0, 15, 30, 45]);
  assert.deepEqual(parseCron('0 9 * * 7')?.weekdays, [0]);
  assert.equal(parseCron('0 9 * *'), null);
  assert.equal(parseCron('61 9 * * *'), null);
});

test('预设 / RRULE / cron 规范化；太密的不收', () => {
  assert.deepEqual(normalizeSchedule({ preset: 'weekdays', at: '09:30' }), { ok: true, cron: '30 9 * * 1-5' });
  assert.deepEqual(normalizeSchedule({ preset: 'weekly', at: '18:00', weekday: 5 }), { ok: true, cron: '0 18 * * 5' });
  assert.equal(rruleToCron('FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=10;BYMINUTE=0'), '0 10 * * 1,3');
  assert.equal(rruleToCron('RRULE:FREQ=HOURLY;INTERVAL=2'), '0 */2 * * *');
  assert.equal(rruleToCron('FREQ=DAILY;COUNT=3'), null);
  assert.equal(normalizeSchedule({ cron: '* * * * *' }).ok, false);
  assert.equal(normalizeSchedule({ cron: '*/5 * * * *' }).ok, true);
});

test('下一次按时区墙钟对齐：上海 09:00 = UTC 01:00；工作日跳过周末', () => {
  const fri2am = Date.UTC(2026, 11, 4, 2, 0); // 2026-12-04 周五 上海 10:00
  assert.equal(nextCronAt('0 9 * * *', fri2am, SH), Date.UTC(2026, 11, 5, 1, 0));
  assert.equal(nextCronAt('0 9 * * 1-5', fri2am, SH), Date.UTC(2026, 11, 7, 1, 0)); // 下周一
  assert.equal(nextCronAt('30 10 * * *', fri2am, SH), Date.UTC(2026, 11, 4, 2, 30)); // 当天稍后
  assert.equal(zonedTime(2026, 7, 1, 9, 0, 'America/Los_Angeles'), Date.UTC(2026, 6, 1, 16, 0)); // 夏令时 UTC-7
  assert.equal(nextCronAt('0 9 * * *', Date.UTC(2026, 6, 1, 15, 0), 'America/Los_Angeles'), Date.UTC(2026, 6, 1, 16, 0));
});

test('摘要说人话', () => {
  assert.equal(describeCron('30 9 * * 1-5'), '工作日 09:30');
  assert.equal(describeCron('0 9 * * *'), '每天 09:00');
  assert.equal(describeCron('0 */2 * * *'), '每 2 小时');
  assert.equal(describeCron('0 8,12,16,20 * * 1-5'), '工作日 08:00、12:00、16:00、20:00');
  assert.equal(describeCron('0 18 * * 5'), '每周五 18:00');
});
