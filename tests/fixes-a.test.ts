import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';

import { makeGrant, grantBalances, remainingDays } from '../src/domain/leave.ts';
import { generateDraft } from '../src/domain/generate.ts';
import { summarizeStaff } from '../src/domain/aggregate.ts';
import type { FacilitySettings, Staff } from '../src/domain/types.ts';
import { Store } from '../src/store/store.ts';
import { createAppServer } from '../src/server/server.ts';

const baseSettings: FacilitySettings = {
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

const weekdayHours = {
  0: null,
  1: { start: '09:00', end: '18:00' },
  2: { start: '09:00', end: '18:00' },
  3: { start: '09:00', end: '18:00' },
  4: { start: '09:00', end: '18:00' },
  5: { start: '09:00', end: '18:00' },
  6: null,
};

const staffA: Staff = {
  id: 'a',
  name: 'A',
  email: 'a@example.com',
  active: true,
  weekdayHours,
  defaultShiftTypeId: null,
  publicHolidayTarget: 8,
  prescribedHoursPerDay: 8,
  linkToken: 'tok-a',
  linkEnabled: true,
};

test('有給時系列配分: 期限切れ分が後の付与分から二重引きされず、未来付与分も含まない (FR-05-2)', () => {
  const grants = [
    makeGrant('g1', 'a', '2024-04-01', 10), // 2026-03-31 期限
    makeGrant('g2', 'a', '2025-04-01', 10), // 2027-03-31 期限
    makeGrant('g3', 'a', '2026-04-01', 10), // 2026-03-31 時点では未来
  ];
  const usages = [
    { id: 'u1', staffId: 'a', date: '2024-05-10', unit: 'full' as const, hours: null, source: 'manual' as const, cancelled: false },
    { id: 'u2', staffId: 'a', date: '2024-05-11', unit: 'full' as const, hours: null, source: 'manual' as const, cancelled: false },
    { id: 'u3', staffId: 'a', date: '2024-05-12', unit: 'full' as const, hours: null, source: 'manual' as const, cancelled: false },
    { id: 'u4', staffId: 'a', date: '2024-05-13', unit: 'full' as const, hours: null, source: 'manual' as const, cancelled: false },
    { id: 'u5', staffId: 'a', date: '2024-05-14', unit: 'full' as const, hours: null, source: 'manual' as const, cancelled: false },
  ];
  // 2026-03-31時点: g1残り5 + g2残り10 = 15日（g3は未来なので含めない）
  assert.equal(remainingDays(grants, usages, staffA, '2026-03-31'), 15);
  // 2026-04-01時点: g1は期限切れ消滅、2024年取得5日はg1から消化済みのためg2は10日残る + g3の10日 = 20日
  const b2 = grantBalances(grants, usages, staffA, '2026-04-01');
  assert.equal(b2[0].expired, true);
  assert.equal(b2[0].usedDays, 5);
  assert.equal(b2[0].remainingDays, 0);
  assert.equal(b2[1].remainingDays, 10);
  assert.equal(remainingDays(grants, usages, staffA, '2026-04-01'), 20);
  // g3なしなら10日
  assert.equal(remainingDays(grants.slice(0, 2), usages, staffA, '2026-04-01'), 10);
});

test('生成ルール(Q4): 時間帯一部重複・連勤維持・勤務なし曜日の出勤希望反映', () => {
  // Q4-b: 09:00-12:00 のスロットに対し 10:00-14:00 は重複(1人)、12:00-15:00 は境界接触(0人)
  const overlapStaff: Staff = {
    ...staffA,
    id: 'o1',
    weekdayHours: {
      0: null,
      1: { start: '10:00', end: '14:00' },
      2: { start: '12:00', end: '15:00' },
      3: { start: '10:00', end: '14:00' },
      4: { start: '10:00', end: '14:00' },
      5: { start: '10:00', end: '14:00' },
      6: null,
    },
    publicHolidayTarget: 0,
  };
  const { unmet: u1 } = generateDraft({
    month: '2027-01',
    staff: [overlapStaff],
    requests: [],
    settings: { ...baseSettings, maxConsecutiveWorkDays: 10 },
    shiftTypes: [],
  });
  // 月曜(10-14)は未達にならない
  assert.equal(u1.filter((u) => u.kind === 'staffing' && u.date === '2027-01-04').length, 0);
  // 火曜(12-15)は境界接触のため未達になる
  assert.equal(u1.filter((u) => u.kind === 'staffing' && u.date === '2027-01-05').length, 1);

  // Q4-a & Q4-d: 毎日必要人数1がある状態で、普段休みの土曜に available を出すと勤務になり、連勤上限を超えても必要人数を割る日は変えず連勤未達に残る
  const fullReq: FacilitySettings = {
    ...baseSettings,
    maxConsecutiveWorkDays: 3,
    requiredStaffing: { 0: { 午前: 1 }, 1: { 午前: 1 }, 2: { 午前: 1 }, 3: { 午前: 1 }, 4: { 午前: 1 }, 5: { 午前: 1 }, 6: { 午前: 1 } },
  };
  const everyDayStaff: Staff = {
    ...staffA,
    id: 'e1',
    weekdayHours: {
      0: { start: '09:00', end: '18:00' },
      1: { start: '09:00', end: '18:00' },
      2: { start: '09:00', end: '18:00' },
      3: { start: '09:00', end: '18:00' },
      4: { start: '09:00', end: '18:00' },
      5: { start: '09:00', end: '18:00' },
      6: null, // 土曜は基本休み
    },
    publicHolidayTarget: 0,
  };
  const { cells, unmet } = generateDraft({
    month: '2027-01',
    staff: [everyDayStaff],
    requests: [
      {
        staffId: 'e1',
        month: '2027-01',
        days: { 2: { kind: 'available', start: '09:00', end: '13:00' } }, // 2027-01-02 (土)
        note: '',
        submittedAt: '2026-12-20T00:00:00Z',
      },
    ],
    settings: fullReq,
    shiftTypes: [],
  });
  const sat = cells.find((c) => c.date === '2027-01-02');
  assert.equal(sat?.kind, 'work');
  assert.equal(sat?.start, '09:00');
  assert.equal(sat?.end, '13:00');
  assert.ok(unmet.some((u) => u.kind === 'consecutive' && u.staffId === 'e1'));
  // 必要人数を守るため土曜以外も減らさず、1/1..1/8の必要人数未達が増えない
  assert.equal(unmet.filter((u) => u.kind === 'staffing' && u.date === '2027-01-02').length, 0);
});

test('集計: 勤務日ごとの開始・終了・休憩・実働の明細が含まれる (FR-07-2)', () => {
  const actuals = [
    { staffId: 'a', date: '2027-01-05', kind: 'work' as const, start: '09:00', end: '18:00', breakOverrideMinutes: 30 },
    { staffId: 'a', date: '2027-01-04', kind: 'work' as const, start: '09:00', end: '18:00', breakOverrideMinutes: null },
  ];
  const sum = summarizeStaff(actuals, staffA, '2027-01', baseSettings);
  assert.equal(sum.details.length, 2);
  assert.equal(sum.details[0].date, '2027-01-04');
  assert.equal(sum.details[0].breakMinutes, 60);
  assert.equal(sum.details[0].actualMinutes, 480);
  assert.equal(sum.details[0].breakOverridden, false);
  assert.equal(sum.details[1].date, '2027-01-05');
  assert.equal(sum.details[1].breakMinutes, 30);
  assert.equal(sum.details[1].actualMinutes, 510);
  assert.equal(sum.details[1].breakOverridden, true);
});

let server: Server;
let base: string;
let dir: string;
let token = '';

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text?: string }> {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text), text };
  } catch {
    return { status: res.status, json: null, text };
  }
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'shift-app-fix-a-'));
  const store = new Store(join(dir, 'data.json'));
  server = createAppServer(store);
  await new Promise<void>((r) => server.listen(0, r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const login = await call('POST', '/api/login', { password: 'admin' });
  token = login.json.token;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

test('API整合性: 確定ガード・退職職員保全・有給連動・確定取消Q9案A・月締め・XSS対策', async () => {
  const xssName = '山田<script>alert(1)</script>';
  const s1 = (await call('POST', '/api/staff', { name: xssName, email: 'y@example.com', weekdayHours, publicHolidayTarget: 8, prescribedHoursPerDay: 8 })).json;
  const s2 = (await call('POST', '/api/staff', { name: '佐藤', email: 's@example.com', weekdayHours, publicHolidayTarget: 8, prescribedHoursPerDay: 8 })).json;
  await call('POST', '/api/leave/grants', { staffId: s1.id, grantedOn: '2026-04-01', days: 10 });

  // 月1 (2027-01): 生成→セル編集で1/4を有給に→確定
  await call('POST', '/api/months', { month: '2027-01' });
  await call('POST', '/api/months/2027-01/generate');
  await call('PUT', `/api/months/2027-01/cells/${s1.id}/2027-01-04`, { kind: 'leave', start: null, end: null, leaveUnit: 'full' });
  assert.equal((await call('POST', '/api/months/2027-01/confirm')).status, 200);

  // 確定済み月への generate / cells編集 / open は 409 で拒否される
  assert.equal((await call('POST', '/api/months/2027-01/generate')).status, 409);
  assert.equal((await call('PUT', `/api/months/2027-01/cells/${s1.id}/2027-01-05`, { kind: 'off' })).status, 409);
  assert.equal((await call('POST', '/api/months/2027-01/open', {})).status, 409);

  // 1/5の実績を手修正で半日有給にし、その後「なし」に戻して残日数が元に戻ること
  await call('PUT', `/api/months/2027-01/actuals/${s1.id}/2027-01-05`, { kind: 'work', start: '09:00', end: '13:00', leaveUnit: 'half', leaveHours: null });
  let leave1 = (await call('GET', `/api/staff/${s1.id}/leave?asOf=2027-01-31`)).json;
  assert.equal(leave1.remainingDays, 8.5); // 1/4(1日) + 1/5(0.5日)
  await call('PUT', `/api/months/2027-01/actuals/${s1.id}/2027-01-05`, { kind: 'work', start: '09:00', end: '18:00', leaveUnit: null, leaveHours: null });
  leave1 = (await call('GET', `/api/staff/${s1.id}/leave?asOf=2027-01-31`)).json;
  assert.equal(leave1.remainingDays, 9); // 1/4(1日)のみ

  // 1/6を実績で欠勤に手修正（manuallyEdited=true）
  await call('PUT', `/api/months/2027-01/actuals/${s1.id}/2027-01-06`, { kind: 'absent', start: null, end: null, leaveUnit: null });

  // 確定取り消し: 手修正済み日が返り、1/4の予定有給は一旦キャンセルされる
  const unconf = await call('POST', '/api/months/2027-01/unconfirm');
  assert.equal(unconf.status, 200);
  assert.equal(unconf.json.preservedEditedActuals.length, 2); // 1/5と1/6
  const leaveDuringEdit = (await call('GET', `/api/staff/${s1.id}/leave?asOf=2027-01-31`)).json;
  assert.equal(leaveDuringEdit.remainingDays, 10);

  // 下書きで1/7も有給にし、1/4は有給のまま再確定 → 1/4が再作成され、手修正済み1/6(欠勤)は保持される（Q9案A）
  await call('PUT', `/api/months/2027-01/cells/${s1.id}/2027-01-07`, { kind: 'leave', start: null, end: null, leaveUnit: 'full' });
  await call('POST', '/api/months/2027-01/confirm');
  const leaveAfterReconfirm = (await call('GET', `/api/staff/${s1.id}/leave?asOf=2027-01-31`)).json;
  assert.equal(leaveAfterReconfirm.remainingDays, 8); // 1/4と1/7
  const actualsAfterReconfirm = (await call('GET', '/api/months/2027-01/actuals')).json;
  assert.equal(actualsAfterReconfirm.find((a: any) => a.staffId === s1.id && a.date === '2027-01-06').kind, 'absent');

  // 2027-01 を月締め（aggregated）にし、2027-02 も作成・確定（未締め）
  assert.equal((await call('POST', '/api/months/2027-01/aggregate')).status, 200);
  assert.equal((await call('PUT', `/api/months/2027-01/actuals/${s1.id}/2027-01-08`, { kind: 'absent' })).status, 409);
  await call('POST', '/api/months', { month: '2027-02' });
  await call('POST', '/api/months/2027-02/generate');
  await call('POST', '/api/months/2027-02/confirm');

  // 休憩ルールを変更（60分→90分）しても、締め済み 2027-01 の実働時間は変わらず、未締め 2027-02 は新ルールで計算される
  const beforeJan = (await call('GET', '/api/months/2027-01/summary')).json.staff.find((x: any) => x.staffId === s2.id).totalActualMinutes;
  const beforeFeb = (await call('GET', '/api/months/2027-02/summary')).json.staff.find((x: any) => x.staffId === s2.id).totalActualMinutes;
  const curSet = (await call('GET', '/api/settings')).json;
  await call('PUT', '/api/settings', {
    settings: { ...curSet.settings, breakTiers: [{ overMinutes: 480, breakMinutes: 90 }] },
  });
  const afterJan = (await call('GET', '/api/months/2027-01/summary')).json.staff.find((x: any) => x.staffId === s2.id).totalActualMinutes;
  const afterFeb = (await call('GET', '/api/months/2027-02/summary')).json.staff.find((x: any) => x.staffId === s2.id).totalActualMinutes;
  assert.equal(afterJan, beforeJan);
  assert.ok(afterFeb < beforeFeb);

  // s1を退職にしても、過去月 2027-01 の summary と print.html に s1 が残り、かつ XSS がエスケープされている
  await call('PUT', `/api/staff/${s1.id}`, { active: false });
  const janSum = (await call('GET', '/api/months/2027-01/summary')).json;
  assert.ok(janSum.staff.some((x: any) => x.staffId === s1.id));
  const printRes = await call('GET', '/api/months/2027-01/export/print.html?source=actuals');
  assert.equal(printRes.status, 200);
  assert.ok(printRes.text!.includes('山田&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!printRes.text!.includes('<script>alert(1)</script>'));
  assert.ok(printRes.text!.includes('勤務日ごとの明細'));
});
