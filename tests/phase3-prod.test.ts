import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';

import { Store } from '../src/store/store.ts';
import { createAppServer } from '../src/server/server.ts';
import { MemoryMultiFacilityRepo } from '../src/core/repository.ts';
import { ResendMailer, type FetchLike } from '../src/core/mailer.ts';
import { AppService, HttpError } from '../src/core/service.ts';
import { normalizeDateInput } from '../src/domain/dates.ts';

const weekdayHours = {
  0: null,
  1: { start: '09:00', end: '18:00' },
  2: { start: '09:00', end: '18:00' },
  3: { start: '09:00', end: '18:00' },
  4: { start: '09:00', end: '18:00' },
  5: { start: '09:00', end: '18:00' },
  6: null,
};

let server: Server;
let base: string;
let dir: string;
let token = '';

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'shift-app-p3-'));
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
  await fetch(base + '/api/settings', {
    method: 'PUT',
    headers: auth,
    body: JSON.stringify({ facilityName: 'テスト保育園' }),
  });
  await fetch(base + '/api/staff', {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ name: '保育花子', email: 'h@example.com', weekdayHours, publicHolidayTarget: 8, prescribedHoursPerDay: 8 }),
  });
  await fetch(base + '/api/months', { method: 'POST', headers: auth, body: JSON.stringify({ month: '2027-01' }) });
  await fetch(base + '/api/months/2027-01/generate', { method: 'POST', headers: auth });
  await fetch(base + '/api/months/2027-01/confirm', { method: 'POST', headers: auth });
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

test('二進PDF生成: schedule/actualsはA4横、summaryはA4縦で%PDF-ヘッダが返る (FR-07-3 / UD-05)', async () => {
  const auth = { authorization: `Bearer ${token}` };

  for (const kind of ['schedule.pdf', 'actuals.pdf', 'summary.pdf']) {
    const res = await fetch(`${base}/api/months/2027-01/export/${kind}`, { headers: auth });
    assert.equal(res.status, 200, kind);
    assert.equal(res.headers.get('content-type'), 'application/pdf', kind);
    const buf = Buffer.from(await res.arrayBuffer());
    assert.equal(buf.subarray(0, 5).toString('latin1'), '%PDF-', kind);
    assert.ok(buf.length > 5000, `${kind} size too small: ${buf.length}`);
    const text = buf.toString('latin1');
    if (kind === 'summary.pdf') {
      assert.ok(text.includes('/MediaBox [0 0 595.28 841.89]'), 'summary.pdf must be A4 portrait');
    } else {
      assert.ok(text.includes('/MediaBox [0 0 841.89 595.28]'), `${kind} must be A4 landscape`);
    }
  }
});

test('本番共通サービス層: 多施設分離・Resend実送信・APIキー非露出・有給/集計ルール一致 (FR-08-1 / NFR-04 / UD-03)', async () => {
  const sentCalls: { url: string; auth: string; body: any }[] = [];
  const mockFetch: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body);
    sentCalls.push({ url, auth: init.headers.authorization, body });
    if (body.to[0] === 'bounce@example.com') {
      return { ok: false, status: 422, json: async () => ({}), text: async () => 'Invalid recipient' };
    }
    return { ok: true, status: 200, json: async () => ({ id: 'msg-1' }), text: async () => '' };
  };

  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer(mockFetch));
  const uidA = 'facility-uid-A';
  const uidB = 'facility-uid-B';

  // Resend設定を施設Aのみに保存。生APIキーは getMailConfig で返さない
  const savedMail = await service.putMailConfig(uidA, {
    resendApiKey: 're_dummy_secret_key_9999',
    fromEmail: 'noreply@kiracco.example.com',
    appPublicUrl: 'https://example.github.io/shift-app',
  });
  assert.equal(savedMail.configured, true);
  assert.equal(savedMail.keyHint, '****9999');
  assert.equal((savedMail as any).resendApiKey, undefined);

  // 施設A・施設Bそれぞれに職員と月を作成
  const stA1 = await service.createStaff(uidA, {
    name: 'A職員',
    email: 'a1@example.com',
    weekdayHours,
    publicHolidayTarget: 8,
    prescribedHoursPerDay: 8,
  });
  const stA2 = await service.createStaff(uidA, {
    name: 'Aエラー職員',
    email: 'bounce@example.com',
    weekdayHours,
    publicHolidayTarget: 8,
    prescribedHoursPerDay: 8,
  });
  const stB1 = await service.createStaff(uidB, {
    name: 'B職員',
    email: 'b1@example.com',
    weekdayHours,
    publicHolidayTarget: 8,
    prescribedHoursPerDay: 8,
  });

  // 施設分離確認: 施設Bから施設Aの職員・月へ到達できない
  assert.equal((await service.listStaff(uidB)).length, 1);
  await assert.rejects(() => service.updateStaff(uidB, stA1.id, { name: '乗っ取り' }), (e: any) => e instanceof HttpError && e.status === 404);

  // 有給時系列配分が AppService でも一致すること (FR-05-2)
  await service.addLeaveGrant(uidA, { staffId: stA1.id, grantedOn: '2024-04-01', days: 10 });
  await service.addLeaveGrant(uidA, { staffId: stA1.id, grantedOn: '2025-04-01', days: 10 });
  await service.addLeaveUsage(uidA, { staffId: stA1.id, date: '2024-05-10', unit: 'full' });
  const leaveA = await service.getStaffLeave(uidA, stA1.id, '2026-04-01');
  assert.equal(leaveA.remainingDays, 10);

  // 施設Aで2027-01を作成・募集開始 → Resend API が呼ばれ、bounce は failed に記録される
  await service.createMonth(uidA, { month: '2027-01', deadline: '2099-12-20' });
  const openRes = await service.openMonth(
    uidA,
    '2027-01',
    {},
    'https://asia-northeast1-demo-proj.cloudfunctions.net/api',
  );
  assert.deepEqual(openRes.recipients, ['a1@example.com']);
  assert.equal(openRes.failed.length, 1);
  assert.equal(openRes.failed[0].staffId, stA2.id);
  assert.equal(sentCalls[0].url, 'https://api.resend.com/emails');
  assert.equal(sentCalls[0].auth, 'Bearer re_dummy_secret_key_9999');
  assert.ok(sentCalls[0].body.text.includes(`/staff.html?t=${stA1.linkToken}&api=https%3A%2F%2Fasia-northeast1-demo-proj.cloudfunctions.net%2Fapi`));

  // 施設Aの専用リンクで施設Bの月（2027-02）には到達できない
  await service.createMonth(uidB, { month: '2027-02' });
  await assert.rejects(() => service.getLinkMonth(stA1.linkToken, '2027-02'), (e: any) => e instanceof HttpError && e.status === 404);

  // 施設Aで生成→確定→PDFエクスポート（Storageリポジトリへ保存も確認）
  await service.generateMonth(uidA, '2027-01');
  await service.confirmMonth(uidA, '2027-01', 'https://asia-northeast1-demo-proj.cloudfunctions.net/api');
  const pdfOut = await service.exportFile(uidA, '2027-01', 'schedule.pdf');
  assert.equal(pdfOut.buffer.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.ok(repo.artifacts.has(`facilities/${uidA}/exports/2027-01/schedule.pdf`));

  // リンク再発行後、旧トークンが404になり新トークンで開ける
  const oldToken = stB1.linkToken;
  const reissued = await service.reissueLink(uidB, stB1.id);
  await assert.rejects(() => service.getLinkOverview(oldToken), (e: any) => e instanceof HttpError && e.status === 404);
  const okOverview = await service.getLinkOverview(reissued.linkToken);
  assert.equal(okOverview.staff.id, stB1.id);
});

test('ソースコード内シークレット非混入チェック', () => {
  const root = new URL('..', import.meta.url).pathname;
  const files = [
    join(root, 'docs/index.html'),
    join(root, 'docs/staff.html'),
    join(root, 'functions/src/index.ts'),
    join(root, 'functions/src/firestoreRepo.ts'),
  ];
  for (const f of files) {
    const content = readFileSync(f, 'utf-8');
    assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(content), `Firebase API key found in ${f}`);
    assert.ok(!/\bre_[0-9A-Za-z_]{12,}/.test(content), `Resend API key found in ${f}`);
  }
});

test('募集期間(開始日・締切日)の保存・メール・職員締切閉鎖と月一覧同期', async () => {
  // normalizeDateInput の境界チェック
  assert.equal(normalizeDateInput('2026-12-12'), '2026-12-12');
  assert.equal(normalizeDateInput(' 2026/1/5 '), '2026-01-05');
  assert.equal(normalizeDateInput('2026-02-30'), null);
  assert.equal(normalizeDateInput('2026-12'), null);

  const sentBodies: string[] = [];
  const fetchMock: FetchLike = async (_url, init) => {
    const parsed = JSON.parse(String(init?.body ?? '{}'));
    sentBodies.push(String(parsed.text ?? ''));
    return {
      ok: true,
      status: 200,
      async json() {
        return { id: `email-${sentBodies.length}` };
      },
    };
  };

  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer(fetchMock));
  const uid = 'uid-period-test';
  await service.putMailConfig(uid, {
    resendApiKey: 're_dummy_secret_key_0001',
    fromEmail: 'noreply@mail.example.test',
    appPublicUrl: 'https://shift-creator-app.plyo.blog',
  });
  const st = await service.createStaff(uid, {
    name: 'テスト職員',
    email: 'staff@example.com',
    employmentType: 'fulltime',
    weeklyMaxHours: 40,
    prescribedHoursPerDay: 8,
    monthlyPublicHolidays: 9,
    weekdayHours,
  });

  // 1) createMonth で開始日・締切日が正規化されて保存され、月一覧・詳細・職員概要に反映されること
  await service.createMonth(uid, { month: '2027-01', startDate: '2026/12/12', deadline: '2026-12-20' });
  let list = await service.listMonths(uid);
  assert.equal(list[0].requestStartDate, '2026-12-12');
  assert.equal(list[0].requestDeadline, '2026-12-20');
  let detail = await service.getMonth(uid, '2027-01');
  assert.equal(detail.requestStartDate, '2026-12-12');
  assert.equal(detail.requestDeadline, '2026-12-20');
  const overview = await service.getLinkOverview(st.linkToken);
  assert.equal(overview.months[0].startDate, '2026-12-12');
  assert.equal(overview.months[0].deadline, '2026-12-20');

  // 2) 不正な日付形式・開始日>締切日の逆転は 400 エラーになること
  await assert.rejects(
    () => service.createMonth(uid, { month: '2027-02', startDate: '2026-02-30', deadline: '2026-12-20' }),
    (e: any) => e instanceof HttpError && e.status === 400,
  );
  await assert.rejects(
    () => service.openMonth(uid, '2027-01', { startDate: '2026-12-25', deadline: '2026-12-20' }),
    (e: any) => e instanceof HttpError && e.status === 400,
  );

  // 3) openMonth で募集期間を更新して送信 → メール本文・一覧・詳細・職員画面に反映されること
  await service.openMonth(uid, '2027-01', { startDate: '2026-12-10', deadline: '2026-12-20' });
  assert.equal(sentBodies.length, 1);
  assert.ok(sentBodies[0].includes('募集開始: 2026-12-10'));
  assert.ok(sentBodies[0].includes('締切: 2026-12-20'));

  list = await service.listMonths(uid);
  assert.equal(list[0].requestStartDate, '2026-12-10');
  assert.equal(list[0].requestDeadline, '2026-12-20');
  detail = await service.getMonth(uid, '2027-01');
  assert.equal(detail.requestStartDate, '2026-12-10');
  assert.equal(detail.requestDeadline, '2026-12-20');

  // 4) 締切当日 (JST 23:59:59) は提出可、翌日 (JST 00:00:00) はフォームが閉じ提出も 409 になること
  const beforeClose = new Date('2026-12-20T23:59:59+09:00');
  const linkOpen = await service.getLinkMonth(st.linkToken, '2027-01', beforeClose);
  assert.equal(linkOpen.requestStartDate, '2026-12-10');
  assert.equal(linkOpen.deadline, '2026-12-20');
  assert.equal(linkOpen.isClosed, false);
  const subRes = await service.submitLinkRequest(
    st.linkToken,
    '2027-01',
    { days: { 5: { kind: 'off' } }, note: '締切内テスト' },
    beforeClose,
  );
  assert.equal(subRes.ok, true);

  const afterClose = new Date('2026-12-21T00:00:00+09:00');
  const linkClosed = await service.getLinkMonth(st.linkToken, '2027-01', afterClose);
  assert.equal(linkClosed.requestStartDate, '2026-12-10');
  assert.equal(linkClosed.deadline, '2026-12-20');
  assert.equal(linkClosed.isClosed, true);
  await assert.rejects(
    () => service.submitLinkRequest(st.linkToken, '2027-01', { days: {} }, afterClose),
    (e: any) => e instanceof HttpError && e.status === 409,
  );

  // 5) 管理UI (docs/index.html, public/admin.html) と職員UI (docs/staff.html) の組み込み検証
  const root = new URL('..', import.meta.url).pathname;
  for (const relPath of ['docs/index.html', 'public/admin.html']) {
    const html = readFileSync(join(root, relPath), 'utf-8');
    assert.ok(html.includes('function readDateInput('), `${relPath} missing readDateInput`);
    assert.ok(html.includes('validity.badInput'), `${relPath} missing badInput check`);
    assert.ok(html.includes('async function refreshMonthView('), `${relPath} missing refreshMonthView`);
    // 募集開始・生成・確定・確定取消・集計済みの全操作後に一覧＋詳細が両方再読込されること
    const refreshCalls = html.match(/await refreshMonthView\(/g) ?? [];
    assert.ok(refreshCalls.length >= 5, `${relPath} expected >= 5 refreshMonthView calls, got ${refreshCalls.length}`);
  }
  const staffHtml = readFileSync(join(root, 'docs/staff.html'), 'utf-8');
  assert.ok(staffHtml.includes("if (data.status === 'collecting' && !data.isClosed)"));
  assert.ok(staffHtml.includes("if (data.status === 'collecting' && data.isClosed)"));
});
