import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import vm from 'node:vm';
import type { Server } from 'node:http';

import { dailyHeadcount } from '../src/domain/aggregate.ts';
import type { ScheduleCell } from '../src/domain/types.ts';
import { MemoryMultiFacilityRepo } from '../src/core/repository.ts';
import { ResendMailer } from '../src/core/mailer.ts';
import { AppService } from '../src/core/service.ts';
import { Store } from '../src/store/store.ts';
import { createAppServer } from '../src/server/server.ts';

function readZipEntry(zipBuf: Buffer, targetName: string): Buffer {
  let offset = 0;
  while (offset + 30 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBuf.subarray(nameStart, nameStart + nameLen).toString('utf-8');
    const dataStart = nameStart + nameLen + extraLen;
    const compressed = zipBuf.subarray(dataStart, dataStart + compSize);
    if (name === targetName) return inflateRawSync(compressed);
    offset = dataStart + compSize;
  }
  throw new Error(`ZIP entry not found: ${targetName}`);
}

const monFriHours = {
  0: null,
  1: { start: '09:00', end: '18:00' },
  2: { start: '09:00', end: '18:00' },
  3: { start: '09:00', end: '18:00' },
  4: { start: '09:00', end: '18:00' },
  5: { start: '09:00', end: '18:00' },
  6: null,
};

test('dailyHeadcount は勤務(work)のみを数え、有給・公休・休みを数えないこと', () => {
  const cells: ScheduleCell[] = [
    { staffId: 's1', date: '2027-01-04', kind: 'work', start: '09:00', end: '18:00', shiftTypeId: null },
    { staffId: 's2', date: '2027-01-04', kind: 'leave', start: null, end: null, shiftTypeId: null, leaveUnit: 'full' },
    { staffId: 's3', date: '2027-01-04', kind: 'publicHoliday', start: null, end: null, shiftTypeId: null },
    { staffId: 's4', date: '2027-01-04', kind: 'off', start: null, end: null, shiftTypeId: null },
    { staffId: 's1', date: '2027-01-05', kind: 'work', start: '09:00', end: '13:00', shiftTypeId: null, leaveUnit: 'half' },
    { staffId: 's2', date: '2027-01-05', kind: 'work', start: '09:00', end: '18:00', shiftTypeId: null },
  ];
  const hc = dailyHeadcount(cells, '2027-01');
  assert.equal(hc['2027-01-04'], 1);
  assert.equal(hc['2027-01-05'], 2);
  assert.equal(hc['2027-01-06'], 0);
});

test('Excel・PDF・印刷用HTML の体制表に日ごとの出勤人数行（休所日は-）が出ること', async () => {
  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer(async () => ({ ok: true, status: 200, json: async () => ({ id: '1' }) })));
  const uid = 'uid-hc-export';

  const s1 = await service.createStaff(uid, {
    name: 'あかい 常勤',
    email: 's1@example.com',
    employmentType: 'fulltime',
    weekdayHours: monFriHours,
    publicHolidayTarget: 4,
  });
  const s2 = await service.createStaff(uid, {
    name: 'いのうえ 非常勤',
    email: 's2@example.com',
    employmentType: 'parttime',
    weekdayHours: monFriHours,
  });

  await service.createMonth(uid, { month: '2027-01' });
  await service.updateMonthMeta(uid, '2027-01', { closedDates: ['2027-01-01'] });
  await service.generateMonth(uid, '2027-01');
  // 2027-01-04(月): s1=work, s2=work -> 出勤人数 2
  await service.updateCell(uid, '2027-01', s1.id, '2027-01-04', { kind: 'work', start: '09:00', end: '18:00' });
  await service.updateCell(uid, '2027-01', s2.id, '2027-01-04', { kind: 'work', start: '09:00', end: '18:00' });
  // 2027-01-05(火): s1=leave, s2=off -> 出勤人数 0
  await service.updateCell(uid, '2027-01', s1.id, '2027-01-05', { kind: 'leave', leaveUnit: 'full' });
  await service.updateCell(uid, '2027-01', s2.id, '2027-01-05', { kind: 'off' });

  // 未確定状態でも schedule.xlsx / schedule.pdf / print.html に予定の出勤人数が出ること
  const schedXlsx = await service.exportFile(uid, '2027-01', 'schedule.xlsx');
  const schedXml = readZipEntry(schedXlsx.buffer, 'xl/worksheets/sheet1.xml').toString('utf-8');
  assert.ok(schedXml.includes('出勤人数'), 'schedule.xlsx に出勤人数行が含まれること');

  const schedPdf = await service.exportFile(uid, '2027-01', 'schedule.pdf');
  assert.equal(schedPdf.buffer.subarray(0, 5).toString('latin1'), '%PDF-');

  const planPrint = (await service.exportFile(uid, '2027-01', 'print.html')).buffer.toString('utf-8');
  const hcRowMatch = planPrint.match(/<tr><th>出勤人数<\/th>(.*?)<\/tr>/);
  assert.ok(hcRowMatch, 'print.html(予定) に出勤人数行があること');
  const tds = [...hcRowMatch[1].matchAll(/<td>(.*?)<\/td>/g)].map((m) => m[1]);
  assert.equal(tds[0], '-', '1/1(元日・手動休所) は -');
  assert.equal(tds[2], '-', '1/3(日曜・自動休所) は -');
  assert.equal(tds[3], '2', '1/4 は 2 人');
  assert.equal(tds[4], '0', '1/5(有給+休み) は 0 人');

  // 確定→実績を修正（1/4 の s1 を欠勤に）→ actuals.xlsx / actuals.pdf / print.html?source=actuals は 1 人になる
  await service.confirmMonth(uid, '2027-01');
  await service.updateActual(uid, '2027-01', s1.id, '2027-01-04', { kind: 'absent', start: null, end: null });

  const actXlsx = await service.exportFile(uid, '2027-01', 'actuals.xlsx');
  const actXml = readZipEntry(actXlsx.buffer, 'xl/worksheets/sheet1.xml').toString('utf-8');
  assert.ok(actXml.includes('出勤人数'));

  const actPdf = await service.exportFile(uid, '2027-01', 'actuals.pdf');
  assert.equal(actPdf.buffer.subarray(0, 5).toString('latin1'), '%PDF-');

  const actPrint = (await service.exportFile(uid, '2027-01', 'print.html', 'actuals')).buffer.toString('utf-8');
  const actHcMatch = actPrint.match(/<tr><th>出勤人数<\/th>(.*?)<\/tr>/);
  assert.ok(actHcMatch);
  const actTds = [...actHcMatch[1].matchAll(/<td>(.*?)<\/td>/g)].map((m) => m[1]);
  assert.equal(actTds[3], '1', 'actuals では 1/4 が 1 人になること');
  assert.ok(actPrint.includes('<h2>日ごとの出勤人数（実績）</h2>'), 'print.html に日ごとの出勤人数表があること');

  // summary.xlsx / summary.pdf の日ごとの出勤人数でも休所日が - 表記になること
  const sumXlsx = await service.exportFile(uid, '2027-01', 'summary.xlsx');
  const sumXml = readZipEntry(sumXlsx.buffer, 'xl/worksheets/sheet1.xml').toString('utf-8');
  assert.ok(sumXml.includes('出勤人数'), 'summary.xlsx に出勤人数行があること');
  assert.ok(sumXml.includes('1（金）'), 'summary.xlsx に曜日見出しがあること');
  assert.ok(sumXml.includes('>-<') || sumXml.includes('<t>-</t>'), 'summary.xlsx の休所日が - になること');

  const sumPdf = await service.exportFile(uid, '2027-01', 'summary.pdf');
  assert.equal(sumPdf.buffer.subarray(0, 5).toString('latin1'), '%PDF-');
});

let server: Server;
let base: string;
let dir: string;
let token = '';

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'shift-app-v4-'));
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
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

test('土台サーバー print.html と管理UI（全体表示ナビ・印刷CSS・出勤人数行）検証', async () => {
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  await fetch(base + '/api/staff', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: '常勤テスト', email: 't@example.com', weekdayHours: monFriHours, publicHolidayTarget: 4 }),
  });
  await fetch(base + '/api/months', { method: 'POST', headers: auth, body: JSON.stringify({ month: '2027-01' }) });
  await fetch(base + '/api/months/2027-01/generate', { method: 'POST', headers: auth });
  const printHtml = await (await fetch(base + '/api/months/2027-01/export/print.html', { headers: auth })).text();
  assert.ok(printHtml.includes('<tr><th>出勤人数</th>'));
  assert.ok(printHtml.includes('<h2>日ごとの出勤人数（実績）</h2>'));
  assert.ok(printHtml.includes('<td>-</td>'));

  const root = new URL('..', import.meta.url).pathname;
  for (const relPath of ['docs/index.html', 'public/admin.html']) {
    const html = readFileSync(join(root, relPath), 'utf-8');
    // 「月一覧」の隣に「体制表（全体表示）」ボタンがあること
    assert.ok(
      /<button data-view="months">月一覧<\/button>\s*<button data-view="overview">体制表（全体表示）<\/button>/.test(html),
      `${relPath} missing overview nav button next to months`,
    );
    assert.ok(html.includes('id="overviewView"'), `${relPath} missing overviewView`);
    assert.ok(html.includes('id="overviewMonthSelect"'), `${relPath} missing overviewMonthSelect`);
    assert.ok(html.includes('id="overviewSourceSelect"'), `${relPath} missing overviewSourceSelect`);
    assert.ok(html.includes('id="overviewPrintBtn"'), `${relPath} missing overviewPrintBtn`);
    assert.ok(html.includes('@media print'), `${relPath} missing print CSS`);
    assert.ok(html.includes('overview-table'), `${relPath} missing overview-table`);
    assert.ok(html.includes('headcountRowHtml('), `${relPath} missing headcountRowHtml`);
    assert.ok(html.includes('function computeHeadcount('), `${relPath} missing computeHeadcount`);
    assert.ok(html.includes('class="daily-hc-table"'), `${relPath} missing daily-hc-table`);
    assert.ok(!html.includes('日:${n}人'), `${relPath} should not contain old text headcount enumeration`);

    const scriptMatch = html.match(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, `${relPath} script tag missing`);
    const cleaned = scriptMatch[1].replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?/gm, '');
    assert.doesNotThrow(() => new vm.Script(cleaned, { filename: relPath }), `${relPath} script syntax error`);
  }
});
