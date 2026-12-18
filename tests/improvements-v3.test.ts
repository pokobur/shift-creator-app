import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import vm from 'node:vm';
import type { Server } from 'node:http';

import {
  filterRequestDaysForClosed,
  formatStaffDisplayName,
  sortStaffForDisplay,
} from '../src/domain/dates.ts';
import { summarizeDraft, summarizeStaff } from '../src/domain/aggregate.ts';
import { generateDraft } from '../src/domain/generate.ts';
import type { FacilitySettings, Staff } from '../src/domain/types.ts';
import { MemoryMultiFacilityRepo } from '../src/core/repository.ts';
import { ResendMailer } from '../src/core/mailer.ts';
import { AppService, HttpError } from '../src/core/service.ts';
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

const baseSettings: FacilitySettings = {
  patternMode: 'weekdayHours',
  maxConsecutiveWorkDays: 5,
  breakTiers: [
    { overMinutes: 360, breakMinutes: 45 },
    { overMinutes: 480, breakMinutes: 60 },
  ],
  timeSlots: [{ label: '全日', start: '09:00', end: '18:00' }],
  requiredStaffing: {
    1: { 全日: 1 },
    2: { 全日: 1 },
    3: { 全日: 1 },
    4: { 全日: 1 },
    5: { 全日: 1 },
  },
  useGroups: false,
  groups: [],
  groupRequiredStaffing: {},
  closeOnSundays: true,
};

test('1. 休み希望から休所日（日曜・手動休所日）を除外し、既存データも二重表示しないこと', async () => {
  const closed = ['2027-01-01', '2027-01-03', '2027-01-10'];
  const filtered = filterRequestDaysForClosed(
    '2027-01',
    {
      1: { kind: 'off' }, // 元日(休所)
      3: { kind: 'off' }, // 日曜(休所)
      5: { kind: 'off' }, // 火曜(営業日)
      10: { kind: 'leave' }, // 日曜(休所)
    },
    closed,
  );
  assert.deepEqual(Object.keys(filtered), ['5']);

  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer(async () => ({ ok: true, status: 200, json: async () => ({ id: '1' }) })));
  const uid = 'uid-closed-req';
  const st = await service.createStaff(uid, {
    name: '希望テスト',
    email: 'req@example.com',
    weekdayHours: monFriHours,
    publicHolidayTarget: 4,
  });
  await service.createMonth(uid, { month: '2027-01', deadline: '2099-12-20' });
  await service.updateMonthMeta(uid, '2027-01', { closedDates: ['2027-01-01'] });

  // 職員リンクから休所日(1/1元日, 1/3日曜)を含むリクエストを送っても保存時に除外される
  await service.submitLinkRequest(st.linkToken, '2027-01', {
    days: { 1: { kind: 'off' }, 3: { kind: 'off' }, 6: { kind: 'off' } },
    note: '',
  });
  const linkView = await service.getLinkMonth(st.linkToken, '2027-01');
  assert.deepEqual(Object.keys(linkView.request?.days ?? {}), ['6']);

  // 管理者代理入力でも同様に休所日が除外される
  await service.updateStaffRequestByAdmin(uid, '2027-01', st.id, {
    days: { 1: { kind: 'leave' }, 10: { kind: 'off' }, 7: { kind: 'off' } },
    note: '代理',
  });
  let reqs = await service.getMonthRequests(uid, '2027-01');
  assert.deepEqual(Object.keys(reqs[0].request?.days ?? {}), ['7']);

  // 既存保存データに直接休所日の希望が残っていた場合も getMonthRequests / getLinkMonth がフィルタして返すこと
  const raw = await repo.loadFacility(uid);
  raw.requests[0].days[1] = { kind: 'off' };
  raw.requests[0].days[3] = { kind: 'off' };
  await repo.saveFacility(uid, raw);
  reqs = await service.getMonthRequests(uid, '2027-01');
  assert.deepEqual(Object.keys(reqs[0].request?.days ?? {}), ['7']);
  const linkViewExisting = await service.getLinkMonth(st.linkToken, '2027-01');
  assert.deepEqual(Object.keys(linkViewExisting.request?.days ?? {}), ['7']);
});

test('2 & 5. 職員表示順の手動変更とヘルプ職員の「（ヘルプ）」表示・最下段固定', async () => {
  assert.equal(formatStaffDisplayName({ name: '山田 太郎', isHelp: true }), '山田 太郎（ヘルプ）');
  assert.equal(formatStaffDisplayName({ name: '山田 太郎（ヘルプ）', isHelp: true }), '山田 太郎（ヘルプ）');
  assert.equal(formatStaffDisplayName({ name: '山田 太郎', isHelp: false }), '山田 太郎');

  // 並び順ルール確認: 常勤(displayOrder昇順→あいうえお) < 非常勤(displayOrder昇順→あいうえお) < ヘルプ(常に最下段)
  const list = sortStaffForDisplay([
    { id: 'h1', name: 'あ ヘルプ', employmentType: 'parttime', isHelp: true, displayOrder: 0 },
    { id: 'f2', name: 'あべ', employmentType: 'fulltime', isHelp: false, displayOrder: null },
    { id: 'f1', name: 'わだ 施設長', employmentType: 'fulltime', isHelp: false, displayOrder: 1 },
    { id: 'p1', name: 'いのうえ', employmentType: 'parttime', isHelp: false, displayOrder: null },
  ]);
  assert.deepEqual(
    list.map((s) => s.id),
    ['f1', 'f2', 'p1', 'h1'],
  );

  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer(async () => ({ ok: true, status: 200, json: async () => ({ id: '1' }) })));
  const uid = 'uid-order-help';

  const stHelp = await service.createStaff(uid, {
    name: 'あかい 応援',
    email: '',
    employmentType: 'parttime',
    isHelp: true,
    weekdayHours: { 0: null, 1: null, 2: null, 3: null, 4: null, 5: null, 6: null },
    publicHolidayTarget: 8, // ヘルプは0に正規化
  });
  assert.equal(stHelp.publicHolidayTarget, 0);

  const stPart = await service.createStaff(uid, {
    name: 'さとう 非常勤',
    email: 'sp@example.com',
    employmentType: 'parttime',
    weekdayHours: { 0: null, 1: { start: '14:00', end: '18:30' }, 2: null, 3: null, 4: null, 5: null, 6: null },
  });
  const stFullA = await service.createStaff(uid, {
    name: 'あおき 一般',
    email: 'fa@example.com',
    employmentType: 'fulltime',
    weekdayHours: monFriHours,
    publicHolidayTarget: 4,
  });
  const stChief = await service.createStaff(uid, {
    name: 'わだ 施設長',
    email: 'chief@example.com',
    employmentType: 'fulltime',
    weekdayHours: monFriHours,
    publicHolidayTarget: 4,
  });

  // 並び替えAPIで「わだ 施設長」を常勤1位にする
  const reordered = await service.reorderStaff(uid, { orderedIds: [stChief.id, stFullA.id] });
  assert.deepEqual(
    reordered.map((s) => s.id),
    [stChief.id, stFullA.id, stPart.id, stHelp.id],
  );

  await service.createMonth(uid, { month: '2027-01' });
  await service.generateMonth(uid, '2027-01');
  // ヘルプ職員を 1/14 に勤務追加
  await service.updateCell(uid, '2027-01', stHelp.id, '2027-01-14', {
    kind: 'work',
    start: '14:00',
    end: '18:30',
    note: 'ヘルプ',
  });
  await service.confirmMonth(uid, '2027-01');

  const mDetail = await service.getMonth(uid, '2027-01');
  assert.deepEqual(
    mDetail.staffList.map((s) => s.id),
    [stChief.id, stFullA.id, stPart.id, stHelp.id],
  );
  assert.equal(mDetail.staffList[3].isHelp, true);

  const reqs = await service.getMonthRequests(uid, '2027-01');
  assert.deepEqual(
    reqs.map((r) => r.staffId),
    [stChief.id, stFullA.id, stPart.id, stHelp.id],
  );

  const schedXlsx = await service.exportFile(uid, '2027-01', 'schedule.xlsx');
  const schedXml = readZipEntry(schedXlsx.buffer, 'xl/worksheets/sheet1.xml').toString('utf-8');
  assert.ok(schedXml.includes('あかい 応援（ヘルプ）'), 'schedule.xlsx に（ヘルプ）が付くこと');
  assert.ok(
    schedXml.indexOf('わだ 施設長') < schedXml.indexOf('あおき 一般') &&
      schedXml.indexOf('あおき 一般') < schedXml.indexOf('さとう 非常勤') &&
      schedXml.indexOf('さとう 非常勤') < schedXml.indexOf('あかい 応援（ヘルプ）'),
    'schedule.xlsx の行順が 手動常勤 → 非常勤 → ヘルプ最下段 であること',
  );

  const sumXlsx = await service.exportFile(uid, '2027-01', 'summary.xlsx');
  const sumXml = readZipEntry(sumXlsx.buffer, 'xl/worksheets/sheet1.xml').toString('utf-8');
  assert.ok(sumXml.includes('あかい 応援（ヘルプ）'));
  assert.ok(sumXml.includes('休み日数'), 'summary.xlsx に休み日数列が含まれること');

  const printHtml = (await service.exportFile(uid, '2027-01', 'print.html')).buffer.toString('utf-8');
  assert.ok(printHtml.includes('<th>休み日数</th>'));
  assert.ok(printHtml.includes('あかい 応援（ヘルプ）'));

  const schedPdf = await service.exportFile(uid, '2027-01', 'schedule.pdf');
  const sumPdf = await service.exportFile(uid, '2027-01', 'summary.pdf');
  assert.equal(schedPdf.buffer.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.equal(sumPdf.buffer.subarray(0, 5).toString('latin1'), '%PDF-');
});

test('3. 集計に休み日数(offDays)が計上され、下書き集計・月次集計に反映されること', () => {
  const part: Staff = {
    id: 'p-sum',
    name: '非常勤集計',
    email: 'ps@example.com',
    active: true,
    employmentType: 'parttime',
    weekdayHours: monFriHours,
    defaultShiftTypeId: null,
    publicHolidayTarget: 0,
    prescribedHoursPerDay: 8,
    linkToken: 'tps',
    linkEnabled: true,
  };
  const { cells } = generateDraft({
    month: '2027-01',
    staff: [part],
    requests: [],
    settings: baseSettings,
    shiftTypes: [],
    closedDates: ['2027-01-01'],
  });
  const draft = summarizeDraft(cells, part, '2027-01', baseSettings);
  assert.equal(draft.publicHolidays, 0);
  // 2027-01(31日): 土曜5日 + 日曜5日 + 元日(金曜)1日 = 11日が off
  assert.equal(draft.offDays, 11);

  const actualsSum = summarizeStaff(
    [
      { staffId: part.id, date: '2027-01-02', kind: 'off', start: null, end: null, breakOverrideMinutes: null },
      { staffId: part.id, date: '2027-01-03', kind: 'off', start: null, end: null, breakOverrideMinutes: null },
      { staffId: part.id, date: '2027-01-04', kind: 'work', start: '09:00', end: '18:00', breakOverrideMinutes: null },
    ],
    part,
    '2027-01',
    baseSettings,
  );
  assert.equal(actualsSum.workDays, 1);
  assert.equal(actualsSum.offDays, 2);
});

test('4. 日ごとの勤務時刻一括変更（対象フィルタ・非勤務セル維持・確定ロック・バリデーション）', async () => {
  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer(async () => ({ ok: true, status: 200, json: async () => ({ id: '1' }) })));
  const uid = 'uid-bulk-day';

  const fullA = await service.createStaff(uid, {
    name: '常勤A',
    email: 'a@example.com',
    employmentType: 'fulltime',
    weekdayHours: monFriHours,
    publicHolidayTarget: 4,
  });
  const fullB = await service.createStaff(uid, {
    name: '常勤B(有給)',
    email: 'b@example.com',
    employmentType: 'fulltime',
    weekdayHours: monFriHours,
    publicHolidayTarget: 4,
  });
  const partC = await service.createStaff(uid, {
    name: '非常勤C',
    email: 'c@example.com',
    employmentType: 'parttime',
    weekdayHours: monFriHours,
  });

  await service.createMonth(uid, { month: '2027-01' });
  await service.generateMonth(uid, '2027-01');

  // 2027-01-05(火): fullA=勤務, fullB=有給, partC=勤務 に設定
  await service.updateCell(uid, '2027-01', fullA.id, '2027-01-05', { kind: 'work', start: '09:00', end: '18:00' });
  await service.updateCell(uid, '2027-01', fullB.id, '2027-01-05', { kind: 'leave', leaveUnit: 'full' });
  await service.updateCell(uid, '2027-01', partC.id, '2027-01-05', { kind: 'work', start: '14:00', end: '18:30' });

  // 常勤のみ一括変更 -> fullA のみ変わり、fullB(有給) と partC(非常勤) は変わらない
  const rFullOnly = await service.bulkUpdateDayWork(uid, '2027-01', '2027-01-05', {
    start: '08:00',
    end: '17:00',
    target: 'fulltime',
  });
  assert.equal(rFullOnly.updatedCount, 1);
  assert.equal(rFullOnly.cells.find((c) => c.staffId === fullA.id && c.date === '2027-01-05')?.start, '08:00');
  assert.equal(rFullOnly.cells.find((c) => c.staffId === fullB.id && c.date === '2027-01-05')?.kind, 'leave');
  assert.equal(rFullOnly.cells.find((c) => c.staffId === partC.id && c.date === '2027-01-05')?.start, '14:00');

  // 全員一括変更 -> 勤務中の fullA と partC の両方が変わり、fullB(有給) はそのまま
  const rAll = await service.bulkUpdateDayWork(uid, '2027-01', '2027-01-05', {
    start: '08:30',
    end: '17:30',
    target: 'all',
  });
  assert.equal(rAll.updatedCount, 2);
  assert.equal(rAll.cells.find((c) => c.staffId === fullA.id && c.date === '2027-01-05')?.start, '08:30');
  assert.equal(rAll.cells.find((c) => c.staffId === partC.id && c.date === '2027-01-05')?.start, '08:30');
  assert.equal(rAll.cells.find((c) => c.staffId === fullB.id && c.date === '2027-01-05')?.kind, 'leave');

  // 不正時刻・不正日付は 400
  await assert.rejects(
    () => service.bulkUpdateDayWork(uid, '2027-01', '2027-01-05', { start: '18:00', end: '09:00', target: 'all' }),
    (e: any) => e instanceof HttpError && e.status === 400,
  );
  await assert.rejects(
    () => service.bulkUpdateDayWork(uid, '2027-01', '2027-02-01', { start: '09:00', end: '18:00', target: 'all' }),
    (e: any) => e instanceof HttpError && e.status === 400,
  );

  // 確定後は 409
  await service.confirmMonth(uid, '2027-01');
  await assert.rejects(
    () => service.bulkUpdateDayWork(uid, '2027-01', '2027-01-05', { start: '09:00', end: '18:00', target: 'all' }),
    (e: any) => e instanceof HttpError && e.status === 409,
  );
});

let server: Server;
let base: string;
let dir: string;
let token = '';

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'shift-app-v3-'));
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

test('土台サーバー(/api/staff/order & /days/:date/bulk-work) と UI構文検証', async () => {
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const s1 = await (await fetch(base + '/api/staff', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: 'あおき', email: 'a@example.com', weekdayHours: monFriHours, publicHolidayTarget: 4 }),
  })).json();
  const s2 = await (await fetch(base + '/api/staff', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: 'わだ 施設長', email: 'w@example.com', weekdayHours: monFriHours, publicHolidayTarget: 4 }),
  })).json();
  const sHelp = await (await fetch(base + '/api/staff', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({
      name: 'いとう',
      email: '',
      employmentType: 'parttime',
      isHelp: true,
      weekdayHours: { 0: null, 1: null, 2: null, 3: null, 4: null, 5: null, 6: null },
    }),
  })).json();

  const ordRes = await (await fetch(base + '/api/staff/order', {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ orderedIds: [s2.id, s1.id] }),
  })).json();
  assert.deepEqual(
    ordRes.map((x: any) => x.id),
    [s2.id, s1.id, sHelp.id],
  );

  await fetch(base + '/api/months', { method: 'POST', headers: auth, body: JSON.stringify({ month: '2027-01' }) });
  await fetch(base + '/api/months/2027-01/generate', { method: 'POST', headers: auth });
  const bulkRes = await (await fetch(base + '/api/months/2027-01/days/2027-01-05/bulk-work', {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ start: '08:30', end: '17:30', target: 'all' }),
  })).json();
  assert.ok(bulkRes.updatedCount >= 1);

  const root = new URL('..', import.meta.url).pathname;
  for (const relPath of ['docs/index.html', 'public/admin.html']) {
    const html = readFileSync(join(root, relPath), 'utf-8');
    assert.ok(html.includes('id="dlgStIsHelp"'), `${relPath} missing dlgStIsHelp`);
    assert.ok(html.includes('id="dlgStDisplayOrder"'), `${relPath} missing dlgStDisplayOrder`);
    assert.ok(html.includes('id="bulkWorkSection"'), `${relPath} missing bulkWorkSection`);
    assert.ok(html.includes('id="bulkWorkApplyBtn"'), `${relPath} missing bulkWorkApplyBtn`);
    assert.ok(html.includes('<th>休み</th>'), `${relPath} missing offDays summary column`);
    assert.ok(html.includes('/api/staff/order'), `${relPath} missing staff reorder call`);

    const scriptMatch = html.match(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, `${relPath} script tag missing`);
    const cleaned = scriptMatch[1].replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?/gm, '');
    assert.doesNotThrow(() => new vm.Script(cleaned, { filename: relPath }), `${relPath} script syntax error`);
  }
  for (const relPath of ['docs/staff.html', 'public/staff.html']) {
    const html = readFileSync(join(root, relPath), 'utf-8');
    assert.ok(html.includes('badge-off">休所</span>'), `${relPath} missing 休所 badge`);
    assert.ok(html.includes('if (closedSet && closedSet.has(date))'), `${relPath} missing readonly closedSet filter`);
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, `${relPath} script tag missing`);
    assert.doesNotThrow(() => new vm.Script(scriptMatch[1], { filename: relPath }), `${relPath} script syntax error`);
  }
});
