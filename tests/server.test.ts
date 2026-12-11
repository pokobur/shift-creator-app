import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';

import { Store } from '../src/store/store.ts';
import { createAppServer } from '../src/server/server.ts';

let server: Server;
let base: string;
let dir: string;
let token = '';
let staffA: any;
let staffB: any;

const weekdayHours = {
  0: null,
  1: { start: '09:00', end: '18:00' },
  2: { start: '09:00', end: '18:00' },
  3: { start: '09:00', end: '18:00' },
  4: { start: '09:00', end: '18:00' },
  5: { start: '09:00', end: '18:00' },
  6: null,
};

async function call(method: string, path: string, body?: unknown, auth = true): Promise<{ status: number; json: any }> {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(auth && token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'shift-app-'));
  const store = new Store(join(dir, 'data.json'));
  server = createAppServer(store);
  await new Promise<void>((r) => server.listen(0, r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

test('API一巡: ログイン→職員→募集→希望→生成→確定→実績→集計 (利用の旅)', async () => {
  // 未ログインでは管理APIに入れない
  assert.equal((await call('GET', '/api/staff', undefined, false)).status, 401);
  // ログイン
  assert.equal((await call('POST', '/api/login', { password: 'wrong' }, false)).status, 401);
  const login = await call('POST', '/api/login', { password: 'admin' }, false);
  assert.equal(login.status, 200);
  token = login.json.token;

  // 職員を2人登録
  staffA = (await call('POST', '/api/staff', { name: 'A', email: 'a@example.com', weekdayHours, publicHolidayTarget: 8, prescribedHoursPerDay: 8 })).json;
  staffB = (await call('POST', '/api/staff', { name: 'B', email: 'b@example.com', weekdayHours, publicHolidayTarget: 8, prescribedHoursPerDay: 8 })).json;
  assert.ok(staffA.linkToken && staffB.linkToken && staffA.linkToken !== staffB.linkToken);

  // 有給付与（Aに10日）
  const grant = await call('POST', '/api/leave/grants', { staffId: staffA.id, grantedOn: '2026-04-01', days: 10 });
  assert.equal(grant.json.expiresOn, '2028-03-31');

  // 月を作って募集開始（リンク配布メールはスタブに記録される）
  await call('POST', '/api/months', { month: '2027-01' });
  const open = await call('POST', '/api/months/2027-01/open', { deadline: '2099-12-20' });
  assert.deepEqual(open.json.recipients.sort(), ['a@example.com', 'b@example.com']);
  const mailLog = (await call('GET', '/api/mail-log')).json;
  assert.equal(mailLog.length, 2);
  assert.ok(mailLog[0].body.includes(staffA.linkToken) || mailLog[1].body.includes(staffA.linkToken));

  // Aが専用リンクから希望を提出（12日=有給希望、19日=休み希望）
  const submit = await fetch(`${base}/api/link/${staffA.linkToken}/months/2027-01`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ days: { 12: { kind: 'leave' }, 19: { kind: 'off' } }, note: '' }),
  });
  assert.equal(submit.status, 200);

  // 提出状況: A=提出済み、B=未提出
  const statuses = (await call('GET', '/api/months/2027-01/requests')).json;
  assert.equal(statuses.find((s: any) => s.staffId === staffA.id).submitted, true);
  assert.equal(statuses.find((s: any) => s.staffId === staffB.id).submitted, false);

  // 叩き台生成: Aの12日が有給になっている
  const gen = await call('POST', '/api/months/2027-01/generate');
  const cellA12 = gen.json.cells.find((c: any) => c.staffId === staffA.id && c.date === '2027-01-12');
  assert.equal(cellA12.kind, 'leave');

  // 確定: 有給取得記録が自動で作られ、Aの残日数が9になる
  const confirm = await call('POST', '/api/months/2027-01/confirm');
  assert.equal(confirm.json.recipients.length, 2);
  const leaveA = (await call('GET', `/api/staff/${staffA.id}/leave?asOf=2027-01-31`)).json;
  assert.equal(leaveA.remainingDays, 9);
  assert.equal(leaveA.usages.filter((u: any) => !u.cancelled).length, 1);

  // A本人がリンクで確定シフトを見られる。他人の行は含まれない
  const my = await (await fetch(`${base}/api/link/${staffA.linkToken}/months/2027-01`)).json();
  assert.ok(my.mySchedule.length > 0);
  assert.ok(my.mySchedule.every((c: any) => c.staffId === staffA.id));

  // 実績: Aの1/4を欠勤に直すと、集計と日別人数に反映される。予定は変わらない
  await call('PUT', `/api/months/2027-01/actuals/${staffA.id}/2027-01-04`, { kind: 'absent', start: null, end: null });
  const summary = (await call('GET', '/api/months/2027-01/summary')).json;
  const sumA = summary.staff.find((s: any) => s.staffId === staffA.id);
  assert.equal(sumA.absentDays, 1);
  assert.equal(summary.dailyHeadcount['2027-01-04'], 1); // Bのみ
  const scheduleAfter = (await call('GET', '/api/months/2027-01')).json;
  const plannedA4 = scheduleAfter.cells.find((c: any) => c.staffId === staffA.id && c.date === '2027-01-04');
  assert.equal(plannedA4.kind, 'work'); // 予定はそのまま

  // リンク無効化後は開けない
  await call('POST', `/api/staff/${staffB.id}/link/disable`);
  const disabled = await fetch(`${base}/api/link/${staffB.linkToken}`);
  assert.equal(disabled.status, 404);
});
