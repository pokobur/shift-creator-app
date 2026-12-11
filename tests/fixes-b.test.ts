import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';

import { formatRemainingLeave } from '../src/domain/leave.ts';
import { generateDraft } from '../src/domain/generate.ts';
import type { FacilitySettings, ShiftType, Staff } from '../src/domain/types.ts';
import { Store } from '../src/store/store.ts';
import { createAppServer } from '../src/server/server.ts';

const weekdayHours = {
  0: null,
  1: { start: '09:00', end: '18:00' },
  2: { start: '09:00', end: '18:00' },
  3: { start: '09:00', end: '18:00' },
  4: { start: '09:00', end: '18:00' },
  5: { start: '09:00', end: '18:00' },
  6: null,
};

test('有給残日数フォーマット: 時間単位の端数がある場合のみ時間併記 (FR-05-5)', () => {
  assert.equal(formatRemainingLeave(9.75, 8).text, '9.75日（9日と6時間）');
  assert.equal(formatRemainingLeave(10, 8).text, '10日');
});

test('方式B(曜日別シフト種別)とグループ別設定(FR-03-2 / Q10)', () => {
  const shiftTypes: ShiftType[] = [
    { id: 'early', name: '早番', start: '07:30', end: '16:30' },
    { id: 'late', name: '遅番', start: '10:00', end: '19:00' },
  ];
  const st1: Staff = {
    id: 's1',
    name: '職員1',
    email: 's1@example.com',
    active: true,
    weekdayHours: {},
    defaultShiftTypeId: null,
    weekdayShiftTypeIds: { 0: null, 1: 'early', 2: 'early', 3: 'early', 4: 'early', 5: 'early', 6: 'late' },
    groupId: 'g1',
    publicHolidayTarget: 0,
    prescribedHoursPerDay: 8,
    linkToken: 't1',
    linkEnabled: true,
  };
  const st2: Staff = {
    ...st1,
    id: 's2',
    name: '職員2',
    groupId: 'g2',
    linkToken: 't2',
  };

  const settingsWithGroups: FacilitySettings = {
    patternMode: 'shiftTypes',
    maxConsecutiveWorkDays: 10,
    breakTiers: [{ overMinutes: 480, breakMinutes: 60 }],
    requiredStaffing: {},
    timeSlots: [{ label: '朝', start: '08:00', end: '09:00' }],
    useGroups: true,
    groups: [
      { id: 'g1', name: 'ひよこ組' },
      { id: 'g2', name: 'うさぎ組' },
    ],
    groupRequiredStaffing: {
      g1: { 1: { 朝: 1 } },
      g2: { 1: { 朝: 2 } }, // うさぎ組だけ1人不足
    },
  };

  const { cells, unmet } = generateDraft({
    month: '2027-02',
    staff: [st1, st2],
    requests: [],
    settings: settingsWithGroups,
    shiftTypes,
  });

  // 2027-02-01(月)は早番、2027-02-06(土)は遅番、2027-02-07(日)は公休
  const mon = cells.find((c) => c.staffId === 's1' && c.date === '2027-02-01');
  const sat = cells.find((c) => c.staffId === 's1' && c.date === '2027-02-06');
  const sun = cells.find((c) => c.staffId === 's1' && c.date === '2027-02-07');
  assert.equal(mon?.shiftTypeId, 'early');
  assert.equal(mon?.start, '07:30');
  assert.equal(sat?.shiftTypeId, 'late');
  assert.equal(sat?.start, '10:00');
  assert.equal(sun?.kind, 'publicHoliday');

  // うさぎ組だけグループ未達に出る
  assert.ok(unmet.some((u) => u.kind === 'staffing' && u.groupName === 'うさぎ組'));
  assert.ok(!unmet.some((u) => u.kind === 'staffing' && u.groupName === 'ひよこ組'));

  // useGroups: false の場合はグループ未達は出ない
  const offGroups = generateDraft({
    month: '2027-02',
    staff: [st1, st2],
    requests: [],
    settings: { ...settingsWithGroups, useGroups: false },
    shiftTypes,
  });
  assert.equal(offGroups.unmet.filter((u) => u.groupName).length, 0);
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
  dir = mkdtempSync(join(tmpdir(), 'shift-app-fix-b-'));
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

test('API統合(B): リンク日時・送信失敗記録・クエリURL・締切後確認・下書きプレビュー・月順・職員削除Q7案A', async () => {
  // 方式Bで早番シフト種別を登録
  await call('PUT', '/api/settings', {
    facilityName: 'テスト保育園',
    settings: {
      patternMode: 'shiftTypes',
      maxConsecutiveWorkDays: 5,
      breakTiers: [{ overMinutes: 480, breakMinutes: 60 }],
      requiredStaffing: { 1: { 午前: 1 } },
      timeSlots: [{ label: '午前', start: '09:00', end: '12:00' }],
      useGroups: false,
      groups: [],
      groupRequiredStaffing: {},
    },
    shiftTypes: [{ id: 'early', name: '早番', start: '07:30', end: '16:30' }],
  });

  const sKeep = (await call('POST', '/api/staff', {
    name: '残す花子',
    email: 'keep@example.com',
    weekdayHours,
    weekdayShiftTypeIds: { 0: null, 1: 'early', 2: 'early', 3: 'early', 4: 'early', 5: 'early', 6: null },
    publicHolidayTarget: 8,
    prescribedHoursPerDay: 8,
  })).json;
  const sAnon = (await call('POST', '/api/staff', {
    name: '匿名太郎',
    email: 'invalid-email', // メール形式不正で失敗記録される
    weekdayHours,
    weekdayShiftTypeIds: { 0: null, 1: 'early', 2: 'early', 3: 'early', 4: 'early', 5: 'early', 6: null },
    publicHolidayTarget: 8,
    prescribedHoursPerDay: 8,
  })).json;
  const sDisabled = (await call('POST', '/api/staff', {
    name: '無効三郎',
    email: 'dis@example.com',
    weekdayHours,
    publicHolidayTarget: 8,
    prescribedHoursPerDay: 8,
  })).json;

  // linkIssuedAt / linkDisabledAt の確認
  assert.ok(sKeep.linkIssuedAt);
  const disRes = (await call('POST', `/api/staff/${sDisabled.id}/link/disable`)).json;
  assert.equal(disRes.linkEnabled, false);
  assert.ok(disRes.linkDisabledAt);

  // Q5: /staff.html?t=... で職員ページが開けること
  const staffPage = await fetch(`${base}/staff.html?t=${sKeep.linkToken}`);
  assert.equal(staffPage.status, 200);

  // 月を順不同で作成しても GET /api/months が対象月昇順になり、requestStartDate が保持される
  await call('POST', '/api/months', { month: '2027-03', startDate: '2027-02-01', deadline: '2027-02-15' });
  await call('POST', '/api/months', { month: '2027-01', startDate: '2026-12-01', deadline: '2026-12-15' });
  const monthsList = (await call('GET', '/api/months')).json;
  assert.deepEqual(monthsList.map((m: any) => m.month), ['2027-01', '2027-03']);
  assert.equal(monthsList[0].requestStartDate, '2026-12-01');

  // 2027-01 募集開始: 無効リンク職員には送られず、不正メール職員は failed に記録される
  const openJan = (await call('POST', '/api/months/2027-01/open', { deadline: '2099-12-31' })).json;
  assert.deepEqual(openJan.recipients, ['keep@example.com']);
  assert.equal(openJan.failed.length, 1);
  assert.equal(openJan.failed[0].staffId, sAnon.id);

  // 希望提出後に過去締切に変更 → GETで提出内容確認可、POSTは409
  await fetch(`${base}/api/link/${sKeep.linkToken}/months/2027-01`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ days: { 12: { kind: 'leave' } }, note: '私用のため' }),
  });
  await call('POST', '/api/months/2027-01/open', { deadline: '2000-01-01' });
  const closedGet = await (await fetch(`${base}/api/link/${sKeep.linkToken}/months/2027-01`)).json();
  assert.equal(closedGet.isClosed, true);
  assert.equal(closedGet.request.note, '私用のため');
  const closedPost = await fetch(`${base}/api/link/${sKeep.linkToken}/months/2027-01`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ days: {}, note: '変更' }),
  });
  assert.equal(closedPost.status, 409);

  // 2027-01 生成→下書き集計プレビュー確認→セル編集で即時変化→確定
  await call('POST', '/api/months/2027-01/generate');
  const beforeEdit = (await call('GET', '/api/months/2027-01')).json;
  const keepMinutesBefore = beforeEdit.draftSummary.find((x: any) => x.staffId === sKeep.id).totalActualMinutes;
  const editRes = (await call('PUT', `/api/months/2027-01/cells/${sKeep.id}/2027-01-04`, { kind: 'publicHoliday', start: null, end: null })).json;
  const keepMinutesAfter = editRes.draftSummary.find((x: any) => x.staffId === sKeep.id).totalActualMinutes;
  assert.ok(keepMinutesAfter < keepMinutesBefore);
  await call('POST', '/api/months/2027-01/confirm');

  // print.html にシフト種別名「早番」が出る（FR-03-3）
  const printWithShift = await call('GET', '/api/months/2027-01/export/print.html');
  assert.ok(printWithShift.text!.includes('早番('));

  // 2027-03 は未確定のまま生成だけしておく
  await call('POST', '/api/months/2027-03/generate');

  // 職員削除プレビューで確定済み月 2027-01 が出ること
  const preview = (await call('GET', `/api/staff/${sKeep.id}/delete-preview`)).json;
  assert.deepEqual(preview.confirmedMonths, ['2027-01']);

  // Q7案A: sKeep は pastNames=keep で削除、sAnon は pastNames=anonymize で削除
  await call('DELETE', `/api/staff/${sKeep.id}?pastNames=keep`, { pastNames: 'keep' });
  await call('DELETE', `/api/staff/${sAnon.id}?pastNames=anonymize`, { pastNames: 'anonymize' });

  // 専用リンクは 404
  assert.equal((await fetch(`${base}/api/link/${sKeep.linkToken}`)).status, 404);
  // 現行名簿には残らない
  const currentStaff = (await call('GET', '/api/staff')).json;
  assert.ok(!currentStaff.some((s: any) => s.id === sKeep.id || s.id === sAnon.id));
  // 未確定の 2027-03 からはセルが消える
  const marData = (await call('GET', '/api/months/2027-03')).json;
  assert.ok(!marData.cells.some((c: any) => c.staffId === sKeep.id || c.staffId === sAnon.id));
  // 確定済みの 2027-01 出力には「残す花子」が残り、「匿名太郎」は「削除済み職員」になる
  const janPrint = (await call('GET', '/api/months/2027-01/export/print.html')).text!;
  assert.ok(janPrint.includes('残す花子'));
  assert.ok(janPrint.includes('削除済み職員'));
  assert.ok(!janPrint.includes('匿名太郎'));
});
