import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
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
    'docs/index.html',
    'docs/staff.html',
    'functions/src/index.ts',
    'functions/src/firestoreRepo.ts',
  ];
  for (const rel of files) {
    const content = readFileSync(join(root, rel), 'utf-8');
    // 秘密鍵・サービスアカウント・APIシークレットは全ファイルで厳禁
    assert.ok(!/\bre_[0-9A-Za-z_]{12,}/.test(content), `Resend API key found in ${rel}`);
    assert.ok(!/sk_(test|live)_[0-9A-Za-z]{12,}/.test(content), `Stripe secret key found in ${rel}`);
    assert.ok(!/whsec_[0-9A-Za-z]{12,}/.test(content), `Stripe webhook secret found in ${rel}`);
    assert.ok(!/BEGIN\s+(RSA\s+)?PRIVATE\s+KEY/.test(content), `Private key found in ${rel}`);
    assert.ok(!/"private_key"\s*:/.test(content), `Service account private_key found in ${rel}`);
    // docs/index.html には公開Web識別子としての firebaseConfig を組み込むため、それ以外のファイルでのみ AIza を禁止
    if (rel !== 'docs/index.html') {
      assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(content), `Firebase API key found in ${rel}`);
    }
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

test('組み込みFirebase接続設定と通常導線からの接続設定画面除外', () => {
  const root = new URL('..', import.meta.url).pathname;
  const indexHtml = readFileSync(join(root, 'docs/index.html'), 'utf-8');
  const staffHtml = readFileSync(join(root, 'docs/staff.html'), 'utf-8');

  // 1. docs/index.html に公開識別子としての firebaseConfig と API URL が組み込まれていること
  assert.ok(indexHtml.includes("projectId: 'shift-creator-app-42969'"));
  assert.ok(indexHtml.includes("authDomain: 'shift-creator-app-42969.firebaseapp.com'"));
  assert.ok(indexHtml.includes("storageBucket: 'shift-creator-app-42969.firebasestorage.app'"));
  assert.ok(indexHtml.includes("apiBaseUrl: 'https://asia-northeast1-shift-creator-app-42969.cloudfunctions.net/api'"));
  assert.ok(/apiKey:\s*'AIza[0-9A-Za-z_-]{20,}'/.test(indexHtml));

  // 2. 通常の画面導線（ナビ・ログイン画面・停止画面）に接続設定ボタンが存在しないこと
  assert.ok(!indexHtml.includes('id="openConnBtn"'));
  assert.ok(!indexHtml.includes('id="editConnFromLoginBtn"'));
  assert.ok(!indexHtml.includes('id="suspConnBtn"'));

  // 3. docs/index.html と docs/staff.html のスクリプトが構文エラーなくパースできること
  const indexScriptMatch = indexHtml.match(/<script type="module">([\s\S]*?)<\/script>/);
  assert.ok(indexScriptMatch, 'index.html module script not found');
  const indexScriptWithoutImports = indexScriptMatch[1].replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];\s*$/gm, '');
  new vm.Script(indexScriptWithoutImports);

  const staffScriptMatch = staffHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(staffScriptMatch, 'staff.html script not found');
  new vm.Script(staffScriptMatch[1]);

  // 4. 通常時は古い localStorage 接続設定があっても組み込み設定で上書きされること
  const connBlockMatch = indexScriptMatch[1].match(
    /const CFG_KEY = 'shift_prod_config_v1';[\s\S]*?function loadConnConfig\(\) \{[\s\S]*?\n\}/,
  );
  assert.ok(connBlockMatch, 'loadConnConfig block not found');

  const createStorage = (initial: Record<string, string>) => {
    const map = new Map(Object.entries(initial));
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
    };
  };

  const normalStorage = createStorage({
    shift_prod_config_v1: JSON.stringify({
      apiKey: 'stale-key',
      projectId: 'old-proj',
      apiBaseUrl: 'https://old.example.com',
    }),
  });
  const normalResult = vm.runInNewContext(
    `${connBlockMatch[0]}\nloadConnConfig();`,
    { location: { search: '' }, localStorage: normalStorage, URLSearchParams },
  );
  assert.equal(normalResult.projectId, 'shift-creator-app-42969');
  assert.equal(normalResult.apiBaseUrl, 'https://asia-northeast1-shift-creator-app-42969.cloudfunctions.net/api');
  const overwritten = JSON.parse(normalStorage.getItem('shift_prod_config_v1') || '{}');
  assert.equal(overwritten.projectId, 'shift-creator-app-42969');
  assert.equal(overwritten.apiBaseUrl, 'https://asia-northeast1-shift-creator-app-42969.cloudfunctions.net/api');

  // ?dev_conn=1 指定時のみ開発者上書きが有効になること
  const devStorage = createStorage({
    shift_prod_config_v1: JSON.stringify({
      apiKey: 'dev-key',
      projectId: 'dev-proj',
      apiBaseUrl: 'http://127.0.0.1:5001/dev-proj/asia-northeast1/api',
    }),
  });
  const devResult = vm.runInNewContext(
    `${connBlockMatch[0]}\nloadConnConfig();`,
    { location: { search: '?dev_conn=1' }, localStorage: devStorage, URLSearchParams },
  );
  assert.equal(devResult.projectId, 'dev-proj');

  // 5. docs/staff.html も ?api= 未指定かつ古い localStorage がある場合に組み込み API URL で上書きすること
  const staffApiBlockMatch = staffScriptMatch[1].match(
    /function isAllowedApiOrigin[\s\S]*?function resolveApiBase\(\) \{[\s\S]*?\n\}/,
  );
  assert.ok(staffApiBlockMatch, 'staff resolveApiBase block not found');
  const staffStorage = createStorage({
    shift_staff_api_base: 'https://old-proj.cloudfunctions.net/api',
  });
  const staffApiDefault = vm.runInNewContext(
    `${staffApiBlockMatch[0]}\nresolveApiBase();`,
    { location: { search: '' }, localStorage: staffStorage, URL, URLSearchParams },
  );
  assert.equal(staffApiDefault, 'https://asia-northeast1-shift-creator-app-42969.cloudfunctions.net/api');
  assert.equal(
    staffStorage.getItem('shift_staff_api_base'),
    'https://asia-northeast1-shift-creator-app-42969.cloudfunctions.net/api',
  );
  const staffApiFromQuery = vm.runInNewContext(
    `${staffApiBlockMatch[0]}\nresolveApiBase();`,
    {
      location: { search: '?api=https%3A%2F%2Fasia-northeast1-shift-creator-app-42969.cloudfunctions.net%2Fapi' },
      localStorage: staffStorage,
      URL,
      URLSearchParams,
    },
  );
  assert.equal(staffApiFromQuery, 'https://asia-northeast1-shift-creator-app-42969.cloudfunctions.net/api');
});

test('ログイン画面と新規登録画面の分離・パスワード確認バリデーション・利用規約リンク表示', () => {
  const root = new URL('..', import.meta.url).pathname;
  const indexHtml = readFileSync(join(root, 'docs/index.html'), 'utf-8');
  const loginViewMatch = indexHtml.match(/<section id="loginView"[\s\S]*?<\/section>/);
  assert.ok(loginViewMatch, '#loginView not found');
  const loginView = loginViewMatch[0];

  const loginPaneMatch = loginView.match(/<div id="loginPane">([\s\S]*?)<\/div>\s*<div id="registerPane"/);
  assert.ok(loginPaneMatch, '#loginPane not found');
  const loginPane = loginPaneMatch[0];

  const registerPaneMatch = loginView.match(/<div id="registerPane"[^>]*>([\s\S]*?)<\/div>\s*<p class="muted"/);
  assert.ok(registerPaneMatch, '#registerPane not found');
  const registerPane = registerPaneMatch[0];

  // 1. 初期表示はログインペインのみ（登録ペインは display:none）
  assert.ok(!/<div id="loginPane"[^>]*display:\s*none/.test(loginView));
  assert.ok(/<div id="registerPane"[^>]*style="display:none"/.test(loginView));

  // 2. ログインペインにはメール・パスワード・ログイン・初回アカウント作成ボタンがあり、登録ボタンや確認欄はない
  assert.ok(loginPane.includes('id="loginEmail"'));
  assert.ok(loginPane.includes('id="loginPassword"'));
  assert.ok(loginPane.includes('id="loginBtn"'));
  assert.ok(loginPane.includes('id="goToRegisterBtn"'));
  assert.ok(!loginPane.includes('id="registerBtn"'));
  assert.ok(!loginPane.includes('id="registerPasswordConfirm"'));

  // 3. 新規登録ペインにはメール・パスワード・パスワード確認・アカウント作成・ログイン画面に戻る導線がある
  assert.ok(registerPane.includes('id="registerEmail"'));
  assert.ok(registerPane.includes('id="registerPassword"'));
  assert.ok(registerPane.includes('id="registerPasswordConfirm"'));
  assert.ok(registerPane.includes('id="registerBtn"'));
  assert.ok(registerPane.includes('id="backToLoginBtn"'));

  // 4. 利用規約・プライバシーポリシーリンクが loginPane / registerPane の外（両画面共通領域）に配置されていること
  const afterRegisterPane = loginView.slice(loginView.indexOf('<p class="muted" id="loginFacilityHint"'));
  assert.ok(afterRegisterPane.includes('href="https://www.plyo.blog/shift-terms/" target="_blank" rel="noopener noreferrer"'));
  assert.ok(afterRegisterPane.includes('href="https://www.plyo.blog/shift-privacy-policy/" target="_blank" rel="noopener noreferrer"'));

  // 5. validateRegisterInput がパスワード不一致等を正しくエラー判定し、登録送信時はエラーなら登録APIを呼ばないこと
  const validateFnMatch = indexHtml.match(/function validateRegisterInput[\s\S]*?\n\}/);
  assert.ok(validateFnMatch, 'validateRegisterInput not found');
  const runValidate = (email: string, pw: string, pwConfirm: string) =>
    vm.runInNewContext(`${validateFnMatch[0]}\nvalidateRegisterInput(email, pw, pwConfirm);`, { email, pw, pwConfirm });

  assert.equal(runValidate('', 'secret123', 'secret123'), 'メールアドレスを入力してください。');
  assert.equal(runValidate('a@example.com', '12345', '12345'), 'パスワードは6文字以上で入力してください。');
  assert.equal(runValidate('a@example.com', 'secret123', 'secret999'), 'パスワードとパスワード確認が一致しません。');
  assert.equal(runValidate('a@example.com', 'secret123', 'secret123'), '');

  const registerSubmitMatch = indexHtml.match(/\$\('registerForm'\)\.addEventListener\('submit'[\s\S]*?\n\}\);/);
  assert.ok(registerSubmitMatch, 'registerForm submit handler not found');
  const registerSubmitCode = registerSubmitMatch[0];
  const validateIdx = registerSubmitCode.indexOf('validateRegisterInput(');
  const returnIdx = registerSubmitCode.indexOf('return;', validateIdx);
  const createUserIdx = registerSubmitCode.indexOf('createUserWithEmailAndPassword(');
  assert.ok(validateIdx > 0 && returnIdx > validateIdx && createUserIdx > returnIdx);
});
