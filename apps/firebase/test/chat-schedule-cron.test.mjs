import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatCron } from '../src/chat-schedule-cron.mjs';

const next = (expr, zone, iso) => new Date(chatCron(expr, zone).next(Date.parse(iso))).toISOString();
const latest = (expr, zone, iso) => new Date(chatCron(expr, zone).latest(Date.parse(iso))).toISOString();

test('cron uses calendar dates, steps, lists, standard day-of-week/day-of-month OR, and a non-hour offset', () => {
  assert.equal(next('0 9 * * MON-FRI', 'Asia/Kathmandu', '2026-12-04T03:15:00Z'), '2026-12-07T03:15:00.000Z');
  assert.equal(next('1,11-16/2 1 * * 7', 'UTC', '2026-12-06T01:12:10Z'), '2026-12-06T01:13:00.000Z');
  assert.equal(next('0 0 13 JAN MON', 'UTC', '2026-01-12T00:00:00Z'), '2026-01-13T00:00:00.000Z');
  assert.equal(next('0 0 29 FEB *', 'UTC', '2096-02-29T00:00:00Z'), '2104-02-29T00:00:00.000Z');
  assert.equal(latest('*/10 * * * *', 'UTC', '2026-12-06T01:20:35Z'), '2026-12-06T01:20:00.000Z');
});

test('nonexistent local minutes are skipped, and fixed and interval jobs use the first instant of a repeated minute', () => {
  const zone = 'America/New_York';
  assert.equal(next('30 2 * * *', zone, '2026-03-07T07:30:00Z'), '2026-03-09T06:30:00.000Z');
  assert.equal(next('30 1 * * *', zone, '2026-11-01T05:29:00Z'), '2026-11-01T05:30:00.000Z');
  assert.equal(next('30 1 * * *', zone, '2026-11-01T05:30:00Z'), '2026-11-02T06:30:00.000Z');
  assert.equal(next('*/10 * * * *', zone, '2026-11-01T06:10:00Z'), '2026-11-01T07:00:00.000Z');
  assert.equal(latest('*/10 * * * *', zone, '2026-11-01T06:10:00Z'), '2026-11-01T05:50:00.000Z');
});

test('half-hour DST transitions skip nonexistent minutes', () => {
  assert.equal(next('15 2 * * *', 'Australia/Lord_Howe', '2026-10-02T15:45:00Z'), '2026-10-04T15:15:00.000Z');
});

test('invalid fields, empty calendar intersections and unknown time zones are rejected', () => {
  for (const expression of ['* * * * * *', '*/0 * * * *', 'bad * * * *', '60 * * * *', '2-1 * * * *', '0 0 31 FEB *']) {
    assert.throws(() => chatCron(expression, 'UTC').next(Date.now()), { code: 'INVALID_SCHEDULE_CRON' });
  }
  assert.throws(() => chatCron('* * * * *', 'Mars/Mons'), { code: 'INVALID_SCHEDULE_TIME_ZONE' });
  assert.throws(() => chatCron('* * * * *', '+00:30'), { code: 'INVALID_SCHEDULE_TIME_ZONE' });
  assert.throws(() => chatCron('* * * * *'), { code: 'TIME_ZONE_REQUIRED' });
});
