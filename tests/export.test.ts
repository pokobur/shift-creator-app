import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';

import { Store } from '../src/store/store.ts';
import { createAppServer } from '../src/server/server.ts';
import { makeXlsx } from '../src/server/xlsx.ts';

let server: Server;
let base: string;
let dir: string;
let token = '';

const weekdayHours = {
  0: null,
  1: { start: '09:00', end: '18:00' },
  2: { start: '09:00', end: '18:00' },
  3: { start: '09:00', end: '18:00' },
  4: { start: '09:00', end: '18:00' },
  5: { start: '09:00', end: '18:00' },
  6: null,
};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'shift-app-export-'));
  const store = new Store(join(dir, 'data.json'));
  server = createAppServer(store);
  await new Promise<void>((r) => server.listen(0, r));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  const login = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'admin' }),
  });
  token = (await login.json()).token;
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  await fetch(base + '/api/staff', { method: 'POST', headers: auth, body: JSON.stringify({ name: 'A', email: 'a@example.com', weekdayHours, publicHolidayTarget: 8, prescribedHoursPerDay: 8 }) });
  await fetch(base + '/api/months', { method: 'POST', headers: auth, body: JSON.stringify({ month: '2027-01' }) });
  await fetch(base + '/api/months/2027-01/generate', { method: 'POST', headers: auth });
  await fetch(base + '/api/months/2027-01/confirm', { method: 'POST', headers: auth });
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

test('xlsx: ZIPとして開ける形で生成される', () => {
  const buf = makeXlsx('テスト', [['氏名', '値'], ['A', 3]]);
  assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK');
  assert.ok(buf.includes(Buffer.from('sheet1.xml')));
});

test('出力: 体制表・集計のExcelと印刷用HTMLが返る (FR-07-3)', async () => {
  const auth = { authorization: `Bearer ${token}` };
  for (const kind of ['schedule.xlsx', 'summary.xlsx', 'actuals.xlsx']) {
    const res = await fetch(`${base}/api/months/2027-01/export/${kind}`, { headers: auth });
    assert.equal(res.status, 200, kind);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.subarray(0, 2).toString('latin1'), 'PK', kind);
  }
  const html = await fetch(`${base}/api/months/2027-01/export/print.html`, { headers: auth });
  assert.equal(html.status, 200);
  const text = await html.text();
  assert.ok(text.includes('体制表'));
  assert.ok(text.includes('A'));
});
