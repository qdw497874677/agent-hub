import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messageClock, messageTime, noteEntryTimes, noteLiveTime } from './message-times.ts';

test('历史时间优先于实时收到的时刻', () => {
  noteLiveTime('s1', 3, 1000);
  noteEntryTimes('s1', [{ seq: 3, at: 500 }, { seq: 4, at: 600 }]);
  assert.equal(messageTime('s1', 3), 500);
  noteLiveTime('s1', 4, 9999);
  assert.equal(messageTime('s1', 4), 600);
  assert.equal(messageTime('s2', 3), undefined);
});

test('今天只写时分，别的日子带日期', () => {
  const now = new Date(2026, 11, 3, 18, 0).getTime();
  assert.equal(messageClock(new Date(2026, 11, 3, 9, 5).getTime(), now), '09:05');
  assert.equal(messageClock(new Date(2026, 11, 2, 23, 59).getTime(), now), '12-02 23:59');
});
