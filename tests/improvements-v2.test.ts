import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import vm from 'node:vm';
import type { Server } from 'node:http';

import { generateDraft } from '../src/domain/generate.ts';
import { dayWithWeekday, effectiveClosedDates, sortStaffForDisplay } from '../src/domain/dates.ts';
import type { FacilitySettings, Staff } from '../src/domain/types.ts';
import { MemoryMultiFacilityRepo, defaultFacilitySettings } from '../src/core/repository.ts';
import { ResendMailer } from '../src/core/mailer.ts';
import { AppService, HttpError } from '../src/core/service.ts';
import { Store, defaultSettings } from '../src/store/store.ts';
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

const monSatHours = {
  0: { start: '09:00', end: '18:00' },
  1: { start: '09:00', end: '18:00' },
  2: { start: '09:00', end: '18:00' },
  3: { start: '09:00', end: '18:00' },
  4: { start: '09:00', end: '18:00' },
  5: { start: '09:00', end: '18:00' },
  6: null,
};

const baseSettings: FacilitySettings = {
  patternMode: 'weekdayHours',
  maxConsecutiveWorkDays: 6,
  breakTiers: [
    { overMinutes: 360, breakMinutes: 45 },
    { overMinutes: 480, breakMinutes: 60 },
  ],
  timeSlots: [{ label: '全日', start: '09:00', end: '18:00' }],
  requiredStaffing: {
    0: { 全日: 1 }, // 日曜に必要人数設定があっても、日曜休所ONなら除外される
    1: { 全日: 1 },
    2: { 全日: 1 },
    3: { 全日: 1 },
    4: { 全日: 1 },
    5: { 全日: 1 },
    6: { 全日: 0 },
  },
  useGroups: false,
  groups: [],
  groupRequiredStaffing: {},
  closeOnSundays: true,
};

test('非常勤の休みはoff（休み）になり公休目標・公休未達から外れること', () => {
  const full: Staff = {
    id: 'f1',
    name: 'あかい 常勤',
    email: 'f1@example.com',
    active: true,
    employmentType: 'fulltime',
    weekdayHours: monSatHours,
    defaultShiftTypeId: null,
    publicHolidayTarget: 4,
    prescribedHoursPerDay: 8,
    linkToken: 'tf1',
    linkEnabled: true,
  };
  const part: Staff = {
    id: 'p1',
    name: 'あいだ 非常勤',
    email: 'p1@example.com',
    active: true,
    employmentType: 'parttime',
    weekdayHours: {
      0: null,
      1: { start: '14:00', end: '18:30' },
      2: null,
      3: { start: '14:00', end: '18:30' },
      4: null,
      5: { start: '14:00', end: '18:30' },
      6: null,
    },
    defaultShiftTypeId: null,
    publicHolidayTarget: 99, // 非常勤は公休目標の対象外
    prescribedHoursPerDay: 4.5,
    linkToken: 'tp1',
    linkEnabled: true,
  };

  const { cells, unmet } = generateDraft({
    month: '2027-01',
    staff: [part, full],
    requests: [
      {
        staffId: part.id,
        month: '2027-01',
        days: { 6: { kind: 'off' } }, // 水曜休み希望も非常勤は off
        note: '',
        submittedAt: '2026-12-10T00:00:00Z',
      },
    ],
    settings: baseSettings,
    shiftTypes: [],
  });

  const partCells = cells.filter((c) => c.staffId === part.id);
  assert.ok(partCells.every((c) => c.kind !== 'publicHoliday'), '非常勤に publicHoliday が入らないこと');
  assert.equal(partCells.find((c) => c.date === '2027-01-06')?.kind, 'off');
  assert.ok(!unmet.some((u) => u.kind === 'publicHoliday' && u.staffId === part.id), '非常勤に公休未達が出ないこと');

  // 常勤は土曜(勤務なし)や平日に公休を持ち、目標4日以上を満たす
  const fullPub = cells.filter((c) => c.staffId === full.id && c.kind === 'publicHoliday').length;
  assert.ok(fullPub >= 4, `常勤の公休数が ${fullPub} 日`);
});

test('日曜自動休所（初期値ON）: 日曜は全員offになり必要人数・公休に含めず、OFF切替も可能であること', () => {
  assert.equal(defaultFacilitySettings().closeOnSundays, true);
  assert.equal(defaultSettings().closeOnSundays, true);

  const stSunWorker: Staff = {
    id: 'sw1',
    name: '日曜枠あり常勤',
    email: 'sw@example.com',
    active: true,
    employmentType: 'fulltime',
    weekdayHours: monSatHours, // 日曜も基本勤務時間を設定
    defaultShiftTypeId: null,
    publicHolidayTarget: 4,
    prescribedHoursPerDay: 8,
    linkToken: 'tsw',
    linkEnabled: true,
  };

  // closeOnSundays: true のとき日曜 (2027-01-03, 10, 17, 24, 31) は全員 off かつ staffing 未達なし
  const effClosed = effectiveClosedDates('2027-01', ['2027-01-01'], true);
  assert.deepEqual(effClosed, ['2027-01-01', '2027-01-03', '2027-01-10', '2027-01-17', '2027-01-24', '2027-01-31']);

  const resClosed = generateDraft({
    month: '2027-01',
    staff: [stSunWorker],
    requests: [
      {
        staffId: stSunWorker.id,
        month: '2027-01',
        days: { 3: { kind: 'available', start: '09:00', end: '18:00' } },
        note: '',
        submittedAt: '2026-12-10T00:00:00Z',
      },
    ],
    settings: { ...baseSettings, closeOnSundays: true },
    shiftTypes: [],
  });

  for (const sun of ['2027-01-03', '2027-01-10', '2027-01-17', '2027-01-24', '2027-01-31']) {
    const cell = resClosed.cells.find((c) => c.staffId === stSunWorker.id && c.date === sun);
    assert.equal(cell?.kind, 'off', `${sun} は日曜自動休所のため off になること`);
    assert.ok(!resClosed.unmet.some((u) => u.kind === 'staffing' && u.date === sun), `${sun} は必要人数未達にならないこと`);
  }

  // closeOnSundays: false にすると日曜 (1/3) は勤務可能になる
  const resOpen = generateDraft({
    month: '2027-01',
    staff: [stSunWorker],
    requests: [],
    settings: { ...baseSettings, closeOnSundays: false, maxConsecutiveWorkDays: 10 },
    shiftTypes: [],
  });
  const sun3Open = resOpen.cells.find((c) => c.staffId === stSunWorker.id && c.date === '2027-01-03');
  assert.equal(sun3Open?.kind, 'work', '日曜休所OFF時は日曜勤務が入ること');
});

test('表示順・曜日見出し・API/Excel/PDF/職員画面の一貫性', async () => {
  assert.equal(dayWithWeekday('2027-01-15'), '15（金）');

  const sorted = sortStaffForDisplay([
    { name: 'やまだ', employmentType: 'parttime', id: '4' },
    { name: 'たなか', employmentType: 'fulltime', id: '2' },
    { name: 'あおき', employmentType: 'parttime', id: '3' },
    { name: 'さとう', employmentType: 'fulltime', id: '1' },
  ]);
  assert.deepEqual(
    sorted.map((s) => s.name),
    ['さとう', 'たなか', 'あおき', 'やまだ'],
  );

  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer(async () => ({ ok: true, status: 200, json: async () => ({ id: '1' }) })));
  const uid = 'uid-v2-test';

  // 不正な employmentType は 400
  await assert.rejects(
    () => service.createStaff(uid, { name: '不正', email: '', employmentType: 'contractor', weekdayHours: monSatHours }),
    (e: any) => e instanceof HttpError && e.status === 400,
  );

  // 登録順をあえてバラバラ（非常勤 → 常勤わ → 常勤あ → 非常勤い）にする
  const pWa = await service.createStaff(uid, {
    name: 'わだ 非常勤',
    email: 'pwa@example.com',
    employmentType: 'parttime',
    weekdayHours: { 0: null, 1: { start: '14:00', end: '18:30' }, 2: null, 3: null, 4: null, 5: null, 6: null },
    publicHolidayTarget: 5, // 非常勤なので 0 に正規化される
  });
  assert.equal(pWa.publicHolidayTarget, 0);

  const fTa = await service.createStaff(uid, {
    name: 'たかはし 常勤',
    email: 'fta@example.com',
    employmentType: 'fulltime',
    weekdayHours: monSatHours,
    publicHolidayTarget: 6,
  });
  const fA = await service.createStaff(uid, {
    name: 'あべ 常勤',
    email: 'fa@example.com',
    employmentType: 'fulltime',
    weekdayHours: monSatHours,
    publicHolidayTarget: 6,
  });
  const pI = await service.createStaff(uid, {
    name: 'いとう 非常勤',
    email: 'pi@example.com',
    employmentType: 'parttime',
    weekdayHours: { 0: null, 1: null, 2: { start: '14:00', end: '18:30' }, 3: null, 4: null, 5: null, 6: null },
  });

  // listStaff が 常勤(あいうえお) → 非常勤(あいうえお) で並ぶこと
  const listed = await service.listStaff(uid);
  assert.deepEqual(
    listed.map((s) => s.name),
    ['あべ 常勤', 'たかはし 常勤', 'いとう 非常勤', 'わだ 非常勤'],
  );

  await service.createMonth(uid, { month: '2027-01', startDate: '2026-12-10', deadline: '2099-12-20' });
  const reqs = await service.getMonthRequests(uid, '2027-01');
  assert.deepEqual(
    reqs.map((r) => r.name),
    ['あべ 常勤', 'たかはし 常勤', 'いとう 非常勤', 'わだ 非常勤'],
  );

  await service.generateMonth(uid, '2027-01');
  const monthDetail = await service.getMonth(uid, '2027-01');
  assert.equal(monthDetail.closeOnSundays, true);
  assert.ok(monthDetail.effectiveClosedDates.includes('2027-01-03'));
  assert.deepEqual(
    monthDetail.staffList.map((s) => s.name),
    ['あべ 常勤', 'たかはし 常勤', 'いとう 非常勤', 'わだ 非常勤'],
  );
  assert.deepEqual(
    monthDetail.draftSummary.map((s) => s.staffId),
    [fA.id, fTa.id, pI.id, pWa.id],
  );

  await service.confirmMonth(uid, '2027-01');

  // 職員ページ（非常勤）でも日曜が休所日に含まれ、自分の確定シフトに休所日が含まれること
  const linkView = await service.getLinkMonth(pI.linkToken, '2027-01');
  assert.ok(linkView.closedDates.includes('2027-01-03'));

  // schedule.xlsx / actuals.xlsx / summary.xlsx に曜日見出し「15（金）」と「休み」が含まれ、並び順が常勤→非常勤であること
  const schedXlsx = await service.exportFile(uid, '2027-01', 'schedule.xlsx');
  const schedXml = readZipEntry(schedXlsx.buffer, 'xl/worksheets/sheet1.xml').toString('utf-8');
  assert.ok(schedXml.includes('15（金）'), 'schedule.xlsx 見出しに 15（金）が含まれること');
  assert.ok(schedXml.includes('3（日）'), 'schedule.xlsx 見出しに 3（日）が含まれること');
  assert.ok(schedXml.includes('休所'), 'schedule.xlsx に日曜の休所が含まれること');
  assert.ok(schedXml.includes('休み'), 'schedule.xlsx に非常勤の「休み」が含まれること');
  assert.ok(
    schedXml.indexOf('あべ 常勤') < schedXml.indexOf('たかはし 常勤') &&
      schedXml.indexOf('たかはし 常勤') < schedXml.indexOf('いとう 非常勤') &&
      schedXml.indexOf('いとう 非常勤') < schedXml.indexOf('わだ 非常勤'),
    'schedule.xlsx の行順が 常勤(あいうえお) → 非常勤(あいうえお) であること',
  );

  const actXlsx = await service.exportFile(uid, '2027-01', 'actuals.xlsx');
  const actXml = readZipEntry(actXlsx.buffer, 'xl/worksheets/sheet1.xml').toString('utf-8');
  assert.ok(actXml.includes('15（金）'), 'actuals.xlsx 見出しに 15（金）が含まれること');

  const sumXlsx = await service.exportFile(uid, '2027-01', 'summary.xlsx');
  const sumXml = readZipEntry(sumXlsx.buffer, 'xl/worksheets/sheet1.xml').toString('utf-8');
  assert.ok(sumXml.includes('15（金）'), 'summary.xlsx 日ごとの出勤人数見出しに 15（金）が含まれること');
  assert.ok(
    sumXml.indexOf('あべ 常勤') < sumXml.indexOf('たかはし 常勤') &&
      sumXml.indexOf('たかはし 常勤') < sumXml.indexOf('いとう 非常勤'),
    'summary.xlsx の並び順が 常勤→非常勤 であること',
  );

  // print.html にも 15（金）と並び順が反映されること
  const printRes = await service.exportFile(uid, '2027-01', 'print.html');
  const printHtml = printRes.buffer.toString('utf-8');
  assert.ok(printHtml.includes('<th>15（金）</th>'));
  assert.ok(printHtml.includes('<th>3（日）<br>休所</th>'));

  // PDF 3種が正常に出力されること
  for (const kind of ['schedule.pdf', 'actuals.pdf', 'summary.pdf']) {
    const pdf = await service.exportFile(uid, '2027-01', kind);
    assert.equal(pdf.buffer.subarray(0, 5).toString('latin1'), '%PDF-', kind);
  }
});

let server: Server;
let base: string;
let dir: string;
let token = '';

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'shift-app-v2-'));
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

test('土台サーバー(/api/*): 常勤・非常勤並び順、日曜休所、曜日見出しが揃っていること', async () => {
  const auth = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const s1 = await (await fetch(base + '/api/staff', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: 'わたなべ', email: 'w@example.com', employmentType: 'parttime', weekdayHours: monSatHours }),
  })).json();
  const s2 = await (await fetch(base + '/api/staff', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: 'あんどう', email: 'a@example.com', employmentType: 'fulltime', weekdayHours: monSatHours, publicHolidayTarget: 4 }),
  })).json();
  assert.equal(s1.publicHolidayTarget, 0);
  assert.equal(s2.employmentType, 'fulltime');

  const list = await (await fetch(base + '/api/staff', { headers: auth })).json();
  assert.deepEqual(list.map((s: any) => s.name), ['あんどう', 'わたなべ']);

  await fetch(base + '/api/months', { method: 'POST', headers: auth, body: JSON.stringify({ month: '2027-01' }) });
  await fetch(base + '/api/months/2027-01/generate', { method: 'POST', headers: auth });
  const mDetail = await (await fetch(base + '/api/months/2027-01', { headers: auth })).json();
  assert.equal(mDetail.closeOnSundays, true);
  assert.ok(mDetail.effectiveClosedDates.includes('2027-01-03'));
  assert.deepEqual(mDetail.staffList.map((s: any) => s.name), ['あんどう', 'わたなべ']);
});

test('UI構文チェックと新機能要素（雇用区分・日曜休所・実績曜日見出し）の存在確認', () => {
  const root = new URL('..', import.meta.url).pathname;
  for (const relPath of ['docs/index.html', 'public/admin.html']) {
    const html = readFileSync(join(root, relPath), 'utf-8');
    assert.ok(html.includes('id="setCloseOnSundays"'), `${relPath} missing setCloseOnSundays`);
    assert.ok(html.includes('id="dlgStEmploymentType"'), `${relPath} missing dlgStEmploymentType`);
    assert.ok(html.includes('id="dlgStTargetWrap"'), `${relPath} missing dlgStTargetWrap`);
    assert.ok(html.includes('id="dayInfoSunNote"'), `${relPath} missing dayInfoSunNote`);
    assert.ok(html.includes('effectiveClosedDates'), `${relPath} missing effectiveClosedDates`);
    assert.ok(html.includes('${Number(d.slice(8))}（${wd}）'), `${relPath} missing weekday header`);

    const scriptMatch = html.match(/<script(?:\s+type="module")?>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, `${relPath} script tag missing`);
    const cleaned = scriptMatch[1].replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?/gm, '');
    assert.doesNotThrow(() => new vm.Script(cleaned, { filename: relPath }), `${relPath} script syntax error`);
  }
  for (const relPath of ['docs/staff.html', 'public/staff.html']) {
    const html = readFileSync(join(root, relPath), 'utf-8');
    assert.ok(html.includes("closedSet.has(c.date) ? '休所' : '休み'"), `${relPath} missing closed/off label`);
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, `${relPath} script tag missing`);
    assert.doesNotThrow(() => new vm.Script(scriptMatch[1], { filename: relPath }), `${relPath} script syntax error`);
  }
});
