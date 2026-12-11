import { test } from 'node:test';
import assert from 'node:assert/strict';

import { makeGrant, remainingDays, usageInDays } from '../src/domain/leave.ts';
import { actualWorkMinutes, breakMinutesFor } from '../src/domain/breaks.ts';
import { dailyHeadcount, summarizeStaff } from '../src/domain/aggregate.ts';
import { generateDraft } from '../src/domain/generate.ts';
import type { FacilitySettings, Staff } from '../src/domain/types.ts';

const settings: FacilitySettings = {
  patternMode: 'weekdayHours',
  maxConsecutiveWorkDays: 5,
  breakTiers: [
    { overMinutes: 360, breakMinutes: 45 },
    { overMinutes: 480, breakMinutes: 60 },
  ],
  requiredStaffing: { 1: { 午前: 1 }, 2: { 午前: 1 }, 3: { 午前: 1 }, 4: { 午前: 1 }, 5: { 午前: 1 } },
  timeSlots: [{ label: '午前', start: '09:00', end: '12:00' }],
  useGroups: false,
};

const staffA: Staff = {
  id: 'a',
  name: 'A',
  email: 'a@example.com',
  active: true,
  weekdayHours: {
    0: null,
    1: { start: '09:00', end: '18:00' },
    2: { start: '09:00', end: '18:00' },
    3: { start: '09:00', end: '18:00' },
    4: { start: '09:00', end: '18:00' },
    5: { start: '09:00', end: '18:00' },
    6: null,
  },
  defaultShiftTypeId: null,
  publicHolidayTarget: 8,
  prescribedHoursPerDay: 8,
  linkToken: 'tok-a',
  linkEnabled: true,
};

test('有給: 付与日から2年で消滅する (FR-05-2)', () => {
  const g = makeGrant('g1', 'a', '2024-04-01', 10);
  assert.equal(g.expiresOn, '2026-03-31');
  assert.equal(remainingDays([g], [], staffA, '2026-03-31'), 10);
  assert.equal(remainingDays([g], [], staffA, '2026-04-01'), 0);
});

test('有給: 古い付与分から消化し、時間単位は所定時間で換算する (FR-05-2/3)', () => {
  const grants = [makeGrant('g1', 'a', '2025-04-01', 5), makeGrant('g2', 'a', '2026-04-01', 10)];
  const usages = [
    { id: 'u1', staffId: 'a', date: '2026-05-01', unit: 'full' as const, hours: null, source: 'schedule' as const, cancelled: false },
    { id: 'u2', staffId: 'a', date: '2026-05-02', unit: 'hours' as const, hours: 4, source: 'manual' as const, cancelled: false },
  ];
  assert.equal(usageInDays(usages[1], staffA), 0.5); // 4時間 / 所定8時間
  // 合計取得 1.5日 -> 残り 13.5日
  assert.equal(remainingDays(grants, usages, staffA, '2026-05-10'), 13.5);
  // 取り消した取得は数えない
  const cancelled = [{ ...usages[0], cancelled: true }];
  assert.equal(remainingDays(grants, cancelled, staffA, '2026-05-10'), 15);
});

test('休憩: 段階ルールで自動控除し、上書きが優先される (FR-07-1)', () => {
  assert.equal(breakMinutesFor(360, settings), 0); // 6時間ちょうどは控除なし（超えた場合のみ）
  assert.equal(breakMinutesFor(420, settings), 45);
  assert.equal(breakMinutesFor(540, settings), 60);
  assert.equal(actualWorkMinutes('09:00', '18:00', settings), 480); // 9h - 60分
  assert.equal(actualWorkMinutes('09:00', '18:00', settings, 30), 510); // 上書き30分
});

test('集計: 出勤日数は勤務日+有給日で二重計上しない (FR-07-2)', () => {
  const actuals = [
    { staffId: 'a', date: '2027-01-04', kind: 'work' as const, start: '09:00', end: '18:00', breakOverrideMinutes: null },
    { staffId: 'a', date: '2027-01-05', kind: 'work' as const, start: '09:00', end: '13:00', breakOverrideMinutes: null, leaveUnit: 'half' as const },
    { staffId: 'a', date: '2027-01-06', kind: 'leave' as const, start: null, end: null, breakOverrideMinutes: null, leaveUnit: 'full' as const },
    { staffId: 'a', date: '2027-01-07', kind: 'publicHoliday' as const, start: null, end: null, breakOverrideMinutes: null },
    { staffId: 'a', date: '2027-01-08', kind: 'absent' as const, start: null, end: null, breakOverrideMinutes: null },
  ];
  const s = summarizeStaff(actuals, staffA, '2027-01', settings);
  assert.equal(s.workDays, 2);
  assert.equal(s.attendanceDays, 3); // 勤務2 + 有給(全日)1。半日有給の日は勤務日に含め二重にしない
  assert.equal(s.leaveFullDays, 1);
  assert.equal(s.leaveHalfDays, 1);
  assert.equal(s.publicHolidays, 1);
  assert.equal(s.absentDays, 1);
  assert.equal(s.totalActualMinutes, 480 + 240);
  const hc = dailyHeadcount(actuals, '2027-01');
  assert.equal(hc['2027-01-04'], 1);
  assert.equal(hc['2027-01-06'], 0);
  assert.equal(Object.keys(hc).length, 31);
});

test('生成: 希望が反映され、公休目標と連勤上限を満たす叩き台になる (FR-03)', () => {
  const { cells, unmet } = generateDraft({
    month: '2027-01',
    staff: [staffA],
    requests: [
      {
        staffId: 'a',
        month: '2027-01',
        days: { 12: { kind: 'leave' }, 19: { kind: 'off' } },
        note: '',
        submittedAt: '2026-12-20T00:00:00.000Z',
      },
    ],
    settings,
    shiftTypes: [],
  });
  const byDate = new Map(cells.map((c) => [c.date, c]));
  assert.equal(byDate.get('2027-01-12')?.kind, 'leave');
  assert.equal(byDate.get('2027-01-19')?.kind, 'publicHoliday');
  const pub = cells.filter((c) => c.kind === 'publicHoliday').length;
  assert.ok(pub >= staffA.publicHolidayTarget, `公休 ${pub} 日`);
  assert.equal(unmet.filter((u) => u.kind === 'publicHoliday').length, 0);
  assert.equal(unmet.filter((u) => u.kind === 'consecutive').length, 0);
  // 職員が1人なので、平日午前の必要人数は勤務日に満たされる
  assert.equal(unmet.filter((u) => u.kind === 'staffing' && u.date === '2027-01-04').length, 0);
});
