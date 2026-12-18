import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { generateDraft } from '../src/domain/generate.ts';
import type { FacilitySettings, Staff } from '../src/domain/types.ts';
import { MemoryMultiFacilityRepo } from '../src/core/repository.ts';
import { ResendMailer, type FetchLike } from '../src/core/mailer.ts';
import { AppService, HttpError } from '../src/core/service.ts';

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

const allWeekHours = {
  0: { start: '09:00', end: '18:00' },
  1: { start: '09:00', end: '18:00' },
  2: { start: '09:00', end: '18:00' },
  3: { start: '09:00', end: '18:00' },
  4: { start: '09:00', end: '18:00' },
  5: { start: '09:00', end: '18:00' },
  6: { start: '09:00', end: '18:00' },
};

const baseSettings: FacilitySettings = {
  patternMode: 'weekdayHours',
  maxConsecutiveWorkDays: 5,
  breakTiers: [
    { overMinutes: 360, breakMinutes: 45 },
    { overMinutes: 480, breakMinutes: 60 },
  ],
  timeSlots: [
    { label: '午前', start: '09:00', end: '13:00' },
    { label: '午後', start: '13:00', end: '18:30' },
  ],
  requiredStaffing: {
    0: { 午前: 0, 午後: 0 },
    1: { 午前: 1, 午後: 1 },
    2: { 午前: 1, 午後: 1 },
    3: { 午前: 1, 午後: 1 },
    4: { 午前: 1, 午後: 1 },
    5: { 午前: 1, 午後: 1 },
    6: { 午前: 0, 午後: 0 },
  },
  useGroups: false,
  groups: [],
  groupRequiredStaffing: {},
};

test('1. 休所日: 全員休みになり必要人数判定の未達から除外されること', () => {
  const st: Staff = {
    id: 'st-1',
    name: '常勤A',
    email: 'a@example.com',
    active: true,
    weekdayHours: monFriHours,
    defaultShiftTypeId: null,
    publicHolidayTarget: 8,
    prescribedHoursPerDay: 8,
    linkToken: 't1',
    linkEnabled: true,
  };
  const closedDates = ['2027-01-01', '2027-01-11']; // 金・月（通常は要配置日）
  const { cells, unmet } = generateDraft({
    month: '2027-01',
    staff: [st],
    requests: [
      {
        staffId: st.id,
        month: '2027-01',
        // 休所日に出勤希望があっても休所が優先される
        days: { 1: { kind: 'available', start: '09:00', end: '18:00' } },
        note: '',
        submittedAt: '2026-12-10T00:00:00Z',
      },
    ],
    settings: baseSettings,
    shiftTypes: [],
    closedDates,
  });

  for (const cd of closedDates) {
    const cell = cells.find((c) => c.staffId === st.id && c.date === cd);
    assert.equal(cell?.kind, 'off', `${cd} は休所のため off になるべき`);
    assert.ok(!unmet.some((u) => u.kind === 'staffing' && u.date === cd), `${cd} は人数不足の未達に出ないこと`);
  }
});

test('3. 週あたり勤務日数の目安: 週1日希望のパート職員が月20日にならず週1日程度へ収まること', () => {
  const fullStaff: Staff = {
    id: 'full-1',
    name: '常勤',
    email: 'f@example.com',
    active: true,
    weekdayHours: monFriHours,
    defaultShiftTypeId: null,
    publicHolidayTarget: 8,
    prescribedHoursPerDay: 8,
    linkToken: 'tf',
    linkEnabled: true,
  };
  const partStaff: Staff = {
    id: 'part-1',
    name: 'パート週1',
    email: 'p@example.com',
    active: true,
    weekdayHours: {
      0: null,
      1: { start: '14:00', end: '18:30' },
      2: { start: '14:00', end: '18:30' },
      3: { start: '14:00', end: '18:30' },
      4: { start: '14:00', end: '18:30' },
      5: { start: '14:00', end: '18:30' },
      6: null,
    },
    defaultShiftTypeId: null,
    publicHolidayTarget: 0,
    weeklyWorkDaysTarget: 1,
    prescribedHoursPerDay: 4.5,
    linkToken: 'tp',
    linkEnabled: true,
  };

  const { cells } = generateDraft({
    month: '2027-01',
    staff: [fullStaff, partStaff],
    requests: [],
    settings: baseSettings,
    shiftTypes: [],
    closedDates: ['2027-01-01'],
  });

  const partWorkDays = cells.filter((c) => c.staffId === partStaff.id && c.kind === 'work');
  // 2027-01 は5週（1月1日〜3日は休所・土日含むため実稼働は実質4週＋α）→ 週1日ペースで 4〜5 日程度
  assert.ok(partWorkDays.length >= 3 && partWorkDays.length <= 5, `パート週1の勤務日数が ${partWorkDays.length} 日（想定3〜5日）`);
});

test('4. 公休の分散: 公休が月の前半に偏らず月内に分散して配置されること', () => {
  const st: Staff = {
    id: 'st-spread',
    name: '常勤毎日枠',
    email: 's@example.com',
    active: true,
    weekdayHours: allWeekHours,
    defaultShiftTypeId: null,
    publicHolidayTarget: 10,
    prescribedHoursPerDay: 8,
    linkToken: 'ts',
    linkEnabled: true,
  };
  const zeroNeedSettings: FacilitySettings = {
    ...baseSettings,
    requiredStaffing: {},
  };

  const { cells } = generateDraft({
    month: '2027-01',
    staff: [st],
    requests: [],
    settings: zeroNeedSettings,
    shiftTypes: [],
  });

  const pubDates = cells
    .filter((c) => c.staffId === st.id && c.kind === 'publicHoliday')
    .map((c) => c.date)
    .sort();
  assert.equal(pubDates.length, 10);
  // 後半（16日以降）にもしっかり公休が配置されること（前半10日間に固まらない）
  const secondHalfCount = pubDates.filter((d) => Number(d.slice(8)) >= 16).length;
  assert.ok(secondHalfCount >= 4, `後半の公休数 ${secondHalfCount} 日（偏りなく分散すべき）`);
  // 末尾の1週間（25〜31日）にも少なくとも1日公休があること
  assert.ok(pubDates.some((d) => Number(d.slice(8)) >= 25), '月末週にも公休があること');
});

test('2/5/6. 日ごとの備考・Excel/PDF/印刷・メールなし希望収集復帰・管理者希望編集・日別例外・ヘルプ追加', async () => {
  const mailCalls: unknown[] = [];
  const mockFetch: FetchLike = async (_url, init) => {
    mailCalls.push(JSON.parse(String(init?.body ?? '{}')));
    return { ok: true, status: 200, async json() { return { id: `m-${mailCalls.length}` }; } };
  };

  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer(mockFetch));
  const uid = 'uid-impr-test';
  await service.putMailConfig(uid, {
    resendApiKey: 're_dummy_secret_key_0002',
    fromEmail: 'noreply@mail.example.test',
    appPublicUrl: 'https://shift-creator-app.plyo.blog',
  });
  await service.putSettings(uid, { facilityName: 'KIRACCO美原', settings: baseSettings, shiftTypes: [] });

  const st1 = await service.createStaff(uid, {
    name: '職員A',
    email: 'a@example.com',
    weekdayHours: monFriHours,
    publicHolidayTarget: 8,
    weeklyWorkDaysTarget: 5,
    prescribedHoursPerDay: 8,
  });
  assert.equal(st1.weeklyWorkDaysTarget, 5);

  await service.createMonth(uid, { month: '2027-01', startDate: '2026-12-12', deadline: '2099-12-20' });
  await service.updateMonthMeta(uid, '2027-01', {
    dayDate: '2027-01-01',
    isClosed: true,
    note: '元日',
  });
  const meta2 = await service.updateMonthMeta(uid, '2027-01', {
    dayDate: '2027-01-08',
    note: '始業式',
  });
  assert.deepEqual(meta2.closedDates, ['2027-01-01']);
  assert.equal(meta2.dayNotes['2027-01-08'], '始業式');

  // 職員向けリンクデータにも休所日と日ごとの備考が含まれること
  const staffMonthView = await service.getLinkMonth(st1.linkToken, '2027-01');
  assert.deepEqual(staffMonthView.closedDates, ['2027-01-01']);
  assert.equal(staffMonthView.dayNotes['2027-01-08'], '始業式');

  // 生成後、メールを送らず希望収集中へ戻し、管理画面から希望を編集して再生成できること
  await service.generateMonth(uid, '2027-01');
  const sentBeforeReopen = mailCalls.length;
  const reopenRes = await service.reopenMonth(uid, '2027-01');
  assert.equal(reopenRes.status, 'collecting');
  assert.equal(mailCalls.length, sentBeforeReopen, 'reopenMonth ではメールを送信しないこと');

  await service.updateStaffRequestByAdmin(uid, '2027-01', st1.id, {
    days: { 12: { kind: 'off' } },
    note: '管理者代理入力',
  });
  const regen = await service.generateMonth(uid, '2027-01');
  assert.equal(regen.cells.find((c) => c.staffId === st1.id && c.date === '2027-01-12')?.kind, 'publicHoliday');

  // 日別例外（研修・振休）とヘルプ職員追加→セル直接追加
  const upd1 = await service.updateCell(uid, '2027-01', st1.id, '2027-01-13', {
    kind: 'work',
    start: '09:00',
    end: '17:00',
    note: '研修',
  });
  assert.equal(upd1.cell.note, '研修');

  const helpStaff = await service.createStaff(uid, {
    name: '応援職員',
    email: '',
    weekdayHours: { 0: null, 1: null, 2: null, 3: null, 4: null, 5: null, 6: null },
    publicHolidayTarget: 0,
    weeklyWorkDaysTarget: null,
    prescribedHoursPerDay: 4,
  });
  const helpUpsert = await service.updateCell(uid, '2027-01', helpStaff.id, '2027-01-14', {
    kind: 'work',
    start: '14:00',
    end: '18:30',
    note: 'ヘルプ',
  });
  assert.equal(helpUpsert.cell.note, 'ヘルプ');

  // 確定後は実績へ note が引き継がれ、reopenMonth は 409 で拒否されること
  await service.confirmMonth(uid, '2027-01');
  const actuals = await service.getActuals(uid, '2027-01');
  assert.equal(actuals.find((a) => a.staffId === st1.id && a.date === '2027-01-13')?.note, '研修');
  assert.equal(actuals.find((a) => a.staffId === helpStaff.id && a.date === '2027-01-14')?.note, 'ヘルプ');
  await assert.rejects(
    () => service.reopenMonth(uid, '2027-01'),
    (e: any) => e instanceof HttpError && e.status === 409,
  );

  // Excel・PDF・印刷用HTML に備考行・休所日・例外メモが出力されること
  const xlsxOut = await service.exportFile(uid, '2027-01', 'schedule.xlsx');
  const sheetXml = readZipEntry(xlsxOut.buffer, 'xl/worksheets/sheet1.xml').toString('utf-8');
  assert.ok(sheetXml.includes('備考'), 'schedule.xlsx に備考行が含まれること');
  assert.ok(sheetXml.includes('始業式'), 'schedule.xlsx に日別備考が含まれること');
  assert.ok(sheetXml.includes('休所'), 'schedule.xlsx に休所が含まれること');
  assert.ok(sheetXml.includes('研修'), 'schedule.xlsx にセル例外メモが含まれること');

  const pdfOut = await service.exportFile(uid, '2027-01', 'schedule.pdf');
  assert.equal(pdfOut.buffer.subarray(0, 5).toString('latin1'), '%PDF-');

  const printOut = await service.exportFile(uid, '2027-01', 'print.html');
  const printHtml = printOut.buffer.toString('utf-8');
  assert.ok(printHtml.includes('<th>備考</th>'));
  assert.ok(printHtml.includes('始業式'));
  assert.ok(printHtml.includes('ヘルプ'));
});

test('7. 管理UI・職員UIに全7件の改善要素が組み込まれていること', () => {
  const root = new URL('..', import.meta.url).pathname;
  for (const relPath of ['docs/index.html', 'public/admin.html']) {
    const html = readFileSync(join(root, relPath), 'utf-8');
    assert.ok(html.includes('id="dayInfoDialog"'), `${relPath} missing dayInfoDialog`);
    assert.ok(html.includes('id="adminRequestDialog"'), `${relPath} missing adminRequestDialog`);
    assert.ok(html.includes('id="helpStaffDialog"'), `${relPath} missing helpStaffDialog`);
    assert.ok(html.includes('id="reopenBtn"'), `${relPath} missing reopenBtn`);
    assert.ok(html.includes('id="dlgStWeeklyDays"'), `${relPath} missing dlgStWeeklyDays`);
    assert.ok(html.includes('id="cellNote"'), `${relPath} missing cellNote`);
    assert.ok(html.includes('14:00'), `${relPath} missing 14:00-18:30 preset`);
    assert.ok(html.includes('id="whApplyWeekdaysBtn"'), `${relPath} missing weekday bulk apply button`);
  }
  for (const relPath of ['docs/staff.html', 'public/staff.html']) {
    const html = readFileSync(join(root, relPath), 'utf-8');
    assert.ok(html.includes('data.closedDates'), `${relPath} missing closedDates handling`);
    assert.ok(html.includes('data.dayNotes'), `${relPath} missing dayNotes display`);
  }
});
