import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  buildReminderEmailContent,
  createInitialTrialDoc,
  evaluateBillingAccess,
  isShiftCreatorEvent,
  redactSensitiveText,
  selectReminderMilestone,
  toSafeBillingClientError,
  validateStripePriceId,
  validateStripeSecretKey,
  validateStripeWebhookSecret,
} from '../src/domain/billing.ts';
import { MemoryMultiFacilityRepo } from '../src/core/repository.ts';
import { ResendMailer, type FetchLike } from '../src/core/mailer.ts';
import { AppService, HttpError } from '../src/core/service.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

test('無料トライアル6か月計算・JST境界・d30/d7/d0バナーと期限切れ停止', () => {
  // 2026-06-15 10:00 JST (= 01:00 UTC) に開始 → 2026-12-15 23:59:59.999 JST に終了
  const startMs = Date.UTC(2026, 5, 15, 1, 0, 0);
  const doc = createInitialTrialDoc({ uid: 'u1', email: 'u1@example.com', nowMs: startMs });
  assert.equal(doc.status, 'trialing');
  assert.equal(doc.trialEndsAt, Date.UTC(2026, 11, 15, 14, 59, 59, 999));

  // 31日前: バナーなし
  const s31 = evaluateBillingAccess(doc, false, doc.trialEndsAt - 31 * DAY_MS);
  assert.equal(s31.accessAllowed, true);
  assert.equal(s31.bannerLevel, null);
  assert.equal(selectReminderMilestone(doc, false, doc.trialEndsAt - 31 * DAY_MS), null);

  // 30日前: trial_30d + d30
  const s30 = evaluateBillingAccess(doc, false, doc.trialEndsAt - 30 * DAY_MS);
  assert.equal(s30.bannerLevel, 'trial_30d');
  assert.equal(selectReminderMilestone(doc, false, doc.trialEndsAt - 30 * DAY_MS), 'd30');

  // 7日前: trial_7d + d7
  const s7 = evaluateBillingAccess(doc, false, doc.trialEndsAt - 7 * DAY_MS);
  assert.equal(s7.bannerLevel, 'trial_7d');
  assert.equal(selectReminderMilestone(doc, false, doc.trialEndsAt - 7 * DAY_MS), 'd7');

  // 当日: trial_today + d0
  const s0 = evaluateBillingAccess(doc, false, doc.trialEndsAt - 1000);
  assert.equal(s0.bannerLevel, 'trial_today');
  assert.equal(selectReminderMilestone(doc, false, doc.trialEndsAt - 1000), 'd0');

  // 期限超過: expired & 停止
  const sAfter = evaluateBillingAccess(doc, false, doc.trialEndsAt + 1);
  assert.equal(sAfter.effectiveStatus, 'expired');
  assert.equal(sAfter.accessAllowed, false);
  assert.equal(sAfter.suspendReason, 'trial_expired');

  const mail = buildReminderEmailContent('d7', doc.trialEndsAt);
  assert.ok(mail.subject.includes('シフトクリエイター'));
  assert.ok(mail.text.includes('1,400円'));
  assert.ok(mail.text.includes('11,000円'));
});

test('支払い失敗(past_due→unpaid)・解約予約(cancelAtPeriodEnd)・開発者免除', () => {
  const now = Date.UTC(2026, 6, 1, 0, 0, 0);
  const base = createInitialTrialDoc({ uid: 'u2', email: 'u2@example.com', nowMs: now });

  // past_due: リトライ期間中は利用継続
  const pastDue = evaluateBillingAccess({ ...base, status: 'past_due', currentPeriodEnd: now + 5 * DAY_MS }, false, now);
  assert.equal(pastDue.accessAllowed, true);
  assert.equal(pastDue.bannerLevel, 'past_due');

  // unpaid: 最終失敗で停止
  const unpaid = evaluateBillingAccess({ ...base, status: 'unpaid' }, false, now);
  assert.equal(unpaid.accessAllowed, false);
  assert.equal(unpaid.suspendReason, 'unpaid');

  // 解約予約: 期間終了までは利用継続（バナー表示）、満了日超過で停止
  const periodEnd = now + 10 * DAY_MS;
  const cancelPending = evaluateBillingAccess(
    { ...base, status: 'active', plan: 'monthly', cancelAtPeriodEnd: true, currentPeriodEnd: periodEnd },
    false,
    now,
  );
  assert.equal(cancelPending.accessAllowed, true);
  assert.equal(cancelPending.bannerLevel, 'cancel_scheduled');

  const cancelExpired = evaluateBillingAccess(
    { ...base, status: 'active', plan: 'monthly', cancelAtPeriodEnd: true, currentPeriodEnd: periodEnd },
    false,
    periodEnd + 1,
  );
  assert.equal(cancelExpired.accessAllowed, false);
  assert.equal(cancelExpired.effectiveStatus, 'canceled');
  assert.equal(cancelExpired.suspendReason, 'canceled');

  // 開発者免除: 期限切れ・解約・未払いでも常に利用可能・バナーなし・リマインダ対象外
  const exempt = evaluateBillingAccess({ ...base, status: 'expired', trialEndsAt: now - 1000 }, true, now);
  assert.equal(exempt.accessAllowed, true);
  assert.equal(exempt.isExempt, true);
  assert.equal(exempt.showBanner, false);
  assert.equal(selectReminderMilestone(base, true, base.trialEndsAt - 1000), null);
});

test('共用Stripeアカウントのイベント判別: 他アプリ(おたより)を無視し、シフトクリエイターのみ適用', () => {
  assert.equal(
    isShiftCreatorEvent({
      metadataApp: 'otayori-creator-app',
      priceId: 'price_shift_m',
      monthlyPriceId: 'price_shift_m',
      yearlyPriceId: 'price_shift_y',
    }),
    false,
  );
  assert.equal(
    isShiftCreatorEvent({
      metadataApp: 'shift-creator-app',
      priceId: 'price_other',
      monthlyPriceId: 'price_shift_m',
      yearlyPriceId: 'price_shift_y',
    }),
    true,
  );
  assert.equal(
    isShiftCreatorEvent({
      metadataApp: null,
      priceId: 'price_shift_y',
      monthlyPriceId: 'price_shift_m',
      yearlyPriceId: 'price_shift_y',
    }),
    true,
  );
  assert.equal(
    isShiftCreatorEvent({
      metadataApp: null,
      priceId: 'price_otayori_m',
      monthlyPriceId: 'price_shift_m',
      yearlyPriceId: 'price_shift_y',
    }),
    false,
  );
});

test('サーバー側利用制御・停止中バックアップ・職員リンク停止・Webhook復旧', async () => {
  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer());
  const uid = 'fac-1';

  // トライアル中に職員登録・Resend設定保存
  await service.putMailConfig(uid, {
    resendApiKey: 're_secret_1234',
    fromEmail: 'noreply@mail.plyo.blog',
    appPublicUrl: 'https://shift-creator-app.plyo.blog',
  });
  const staff = await service.createStaff(uid, {
    name: 'テスト保育士',
    email: 'hoiku@example.com',
    weekdayHours: {},
    publicHolidayTarget: 8,
    prescribedHoursPerDay: 8,
  });

  // 体験期限切れに更新
  const doc = (await repo.getBillingDoc(uid))!;
  doc.trialEndsAt = Date.now() - 1000;
  await repo.saveBillingDoc(uid, doc);

  // サーバー側で通常管理APIが 402 BILLING_SUSPENDED で拒否される
  await assert.rejects(
    () => service.listStaff(uid),
    (e: any) => e instanceof HttpError && e.status === 402 && e.code === 'BILLING_SUSPENDED',
  );
  // 職員専用リンクも 403 BILLING_SUSPENDED で拒否される
  await assert.rejects(
    () => service.getLinkOverview(staff.linkToken),
    (e: any) => e instanceof HttpError && e.status === 403 && e.code === 'BILLING_SUSPENDED',
  );

  // 停止中でもステータス取得とバックアップ書き出しは許可され、バックアップにResendキーは含まれない
  const status = await service.getBillingStatus(uid);
  assert.equal(status.accessAllowed, false);
  const backup = await service.exportBackup(uid);
  assert.equal(backup.staff.length, 1);
  assert.ok(!JSON.stringify(backup).includes('re_secret_1234'));

  // 他アプリ(otayori)のWebhookイベントは無視される
  const ignored = await service.billing.syncSubscription({
    uid,
    customerId: 'cus_1',
    subscriptionId: 'sub_other',
    priceId: 'price_otayori',
    stripeStatus: 'active',
    currentPeriodEndMs: Date.now() + 30 * DAY_MS,
    cancelAtPeriodEnd: false,
    metadataApp: 'otayori-creator-app',
    monthlyPriceId: 'price_shift_m',
    yearlyPriceId: 'price_shift_y',
  });
  assert.equal(ignored.applied, false);
  assert.equal((await service.getBillingStatus(uid)).accessAllowed, false);

  // 本アプリのサブスク確定Webhookで即座に復旧する
  const applied = await service.billing.syncSubscription({
    uid,
    customerId: 'cus_1',
    subscriptionId: 'sub_shift',
    priceId: 'price_shift_m',
    stripeStatus: 'active',
    currentPeriodEndMs: Date.now() + 30 * DAY_MS,
    cancelAtPeriodEnd: false,
    metadataApp: 'shift-creator-app',
    monthlyPriceId: 'price_shift_m',
    yearlyPriceId: 'price_shift_y',
  });
  assert.equal(applied.applied, true);
  assert.equal((await service.listStaff(uid)).length, 1);
  assert.equal((await service.getLinkOverview(staff.linkToken)).staff.id, staff.id);
});

test('体験終了通知スイープ: Resend送信・未設定時スキップ記録・二重送信防止・免除スキップ', async () => {
  const sentTo: string[] = [];
  const mockFetch: FetchLike = async (_url, init) => {
    const body = JSON.parse(init.body);
    sentTo.push(body.to[0]);
    return { ok: true, status: 200, json: async () => ({ id: 'mail-1' }), text: async () => '' };
  };
  const repo = new MemoryMultiFacilityRepo();
  const service = new AppService(repo, new ResendMailer(mockFetch));
  const now = Date.UTC(2026, 11, 1, 0, 0, 0); // 2026-12-01 09:00 JST

  // 1) Resend設定済み（残り7日）
  await service.putMailConfig('uid-sent', {
    resendApiKey: 're_ok_1234',
    fromEmail: 'noreply@mail.plyo.blog',
    appPublicUrl: 'https://shift-creator-app.plyo.blog',
  });
  const dSent = createInitialTrialDoc({ uid: 'uid-sent', email: 'sent@example.com', nowMs: now });
  dSent.trialEndsAt = now + 7 * DAY_MS;
  await repo.saveBillingDoc('uid-sent', dSent);

  // 2) Resend未設定（残り30日）→ スキップ記録
  const dNoMail = createInitialTrialDoc({ uid: 'uid-nomail', email: 'nomail@example.com', nowMs: now });
  dNoMail.trialEndsAt = now + 30 * DAY_MS;
  await repo.saveBillingDoc('uid-nomail', dNoMail);

  // 3) 免除UID（残り0日）→ 対象外
  repo.exemptUids.add('uid-exempt');
  const dExempt = createInitialTrialDoc({ uid: 'uid-exempt', email: 'exempt@example.com', nowMs: now });
  dExempt.trialEndsAt = now + 1000;
  await repo.saveBillingDoc('uid-exempt', dExempt);

  const sweep1 = await service.billing.runDailyTrialReminderSweep(now);
  assert.equal(sweep1.sent, 1);
  assert.equal(sweep1.skippedNoMailConfig, 1);
  assert.equal(sweep1.skippedExempt, 1);
  assert.deepEqual(sentTo, ['sent@example.com']);
  assert.equal(repo.billingMailLogs.get('uid-sent_d7')?.status, 'sent');
  assert.equal(repo.billingMailLogs.get('uid-nomail_d30')?.status, 'skipped');
  assert.equal(repo.billingMailLogs.get('uid-nomail_d30')?.reason, 'mail_config_not_set');
  assert.equal(repo.billingMailLogs.get('uid-exempt_d0'), undefined);

  // 同日再実行しても二重送信されない
  const sweep2 = await service.billing.runDailyTrialReminderSweep(now + 1000);
  assert.equal(sweep2.sent, 0);
  assert.equal(sweep2.skippedNoMailConfig, 0);
});

test('シークレット形式検証とエラー文の伏せ字化・汎用メッセージ化', () => {
  // STRIPE_SECRET_KEY: sk_ で始まること。失敗オブジェクトに元の値を含まない
  assert.deepEqual(validateStripeSecretKey(' sk_test_abc123 '), { ok: true, value: 'sk_test_abc123' });
  assert.deepEqual(validateStripeSecretKey('sk_live_xyz999'), { ok: true, value: 'sk_live_xyz999' });
  const badSecretVal = 'pk_test_SHOULD_NOT_LEAK_123';
  const badSec = validateStripeSecretKey(badSecretVal);
  assert.deepEqual(badSec, { ok: false, secretName: 'STRIPE_SECRET_KEY', reason: 'invalid_format' });
  assert.ok(!JSON.stringify(badSec).includes(badSecretVal));
  assert.deepEqual(validateStripeSecretKey(''), { ok: false, secretName: 'STRIPE_SECRET_KEY', reason: 'missing' });

  // STRIPE_PRICE_MONTHLY / STRIPE_PRICE_YEARLY: price_ で始まること
  assert.deepEqual(validateStripePriceId('price_month_001', 'STRIPE_PRICE_MONTHLY'), {
    ok: true,
    value: 'price_month_001',
  });
  const wrongPriceVal = 'sk_test_LEAKED_IN_PRICE_999';
  const badPrice = validateStripePriceId(wrongPriceVal, 'STRIPE_PRICE_MONTHLY');
  assert.deepEqual(badPrice, { ok: false, secretName: 'STRIPE_PRICE_MONTHLY', reason: 'invalid_format' });
  assert.ok(!JSON.stringify(badPrice).includes(wrongPriceVal));
  assert.deepEqual(validateStripePriceId('', 'STRIPE_PRICE_YEARLY'), {
    ok: false,
    secretName: 'STRIPE_PRICE_YEARLY',
    reason: 'missing',
  });

  // STRIPE_WEBHOOK_SECRET: whsec_ で始まること
  assert.deepEqual(validateStripeWebhookSecret('whsec_secret123'), { ok: true, value: 'whsec_secret123' });
  const badWhVal = 'wh_wrong_123';
  const badWh = validateStripeWebhookSecret(badWhVal);
  assert.deepEqual(badWh, { ok: false, secretName: 'STRIPE_WEBHOOK_SECRET', reason: 'invalid_format' });
  assert.ok(!JSON.stringify(badWh).includes(badWhVal));

  // エラー文中のシークレット値・価格ID伏せ字化
  const rawErr = "[req_123] No such price: 'sk_test_51ABCsecretKEY999' / price_12345 / whsec_99999 / re_secret_abc";
  const redacted = redactSensitiveText(rawErr);
  assert.ok(!redacted.includes('sk_test_'));
  assert.ok(!redacted.includes('price_12345'));
  assert.ok(!redacted.includes('whsec_99999'));
  assert.ok(!redacted.includes('re_secret_abc'));
  assert.ok(redacted.includes('[REDACTED]'));

  // クライアント向け汎用文言に機密値や req_ が含まれないこと
  for (const act of ['checkout', 'portal', 'status', 'webhook'] as const) {
    const msg = toSafeBillingClientError(act);
    assert.ok(msg.length > 0);
    assert.ok(!msg.includes('sk_'));
    assert.ok(!msg.includes('price_'));
    assert.ok(!msg.includes('req_'));
  }

  // フロント側 startCheckout / openPortal が生エラー文を alert に連結していないこと
  const root = new URL('..', import.meta.url).pathname;
  const indexHtml = readFileSync(join(root, 'docs/index.html'), 'utf-8');
  assert.ok(!indexHtml.includes("alert('決済画面を開けませんでした: '"));
  assert.ok(!indexHtml.includes("alert('契約管理画面を開けませんでした: '"));

  // logStripeApiError が firebase-functions logger の message 予約キーと衝突せず stripeMessage / stripeParam を記録すること
  const stripeHandlersTs = readFileSync(join(root, 'functions/src/stripeHandlers.ts'), 'utf-8');
  const logFnMatch = stripeHandlersTs.match(/function logStripeApiError[\s\S]*?\n\}/);
  assert.ok(logFnMatch, 'logStripeApiError function not found');
  assert.ok(logFnMatch[0].includes('stripeMessage: redactSensitiveText('));
  assert.ok(logFnMatch[0].includes('stripeParam:'));
  assert.ok(!/\bmessage:\s*redactSensitiveText/.test(logFnMatch[0]));
});

test('ソースコード内にStripeシークレット類がハードコードされていないこと', () => {
  const root = new URL('..', import.meta.url).pathname;
  const files = [
    join(root, 'docs/index.html'),
    join(root, 'docs/staff.html'),
    join(root, 'src/domain/billing.ts'),
    join(root, 'src/core/billingService.ts'),
    join(root, 'functions/src/index.ts'),
    join(root, 'functions/src/stripeHandlers.ts'),
  ];
  for (const f of files) {
    const content = readFileSync(f, 'utf-8');
    assert.ok(!/sk_(test|live)_[0-9A-Za-z]{12,}/.test(content), `Stripe secret key found in ${f}`);
    assert.ok(!/whsec_[0-9A-Za-z]{12,}/.test(content), `Stripe webhook secret found in ${f}`);
  }
});

test('Checkout作成で Managed Payments を明示的に無効化していること', () => {
  const root = new URL('..', import.meta.url).pathname;
  const stripeHandlersTs = readFileSync(join(root, 'functions/src/stripeHandlers.ts'), 'utf-8');
  const checkoutFnMatch = stripeHandlersTs.match(
    /export async function createCheckoutSessionForUid[\s\S]*?export async function createPortalSessionForUid/,
  );
  assert.ok(checkoutFnMatch, 'createCheckoutSessionForUid function not found');
  assert.ok(checkoutFnMatch[0].includes('managed_payments: { enabled: false }'));
});

test('利用規約・プライバシーポリシーへのリンクが3箇所に新規タブ指定で配置されていること', () => {
  const root = new URL('..', import.meta.url).pathname;
  const indexHtml = readFileSync(join(root, 'docs/index.html'), 'utf-8');
  const termsUrl = 'https://www.plyo.blog/shift-terms/';
  const privacyUrl = 'https://www.plyo.blog/shift-privacy-policy/';
  assert.ok(indexHtml.includes(termsUrl));
  assert.ok(indexHtml.includes(privacyUrl));

  // 1. ログイン・初回作成画面
  const loginSection = indexHtml.match(/<section id="loginView"[\s\S]*?<\/section>/);
  assert.ok(loginSection, '#loginView not found');
  assert.ok(loginSection[0].includes(`href="${termsUrl}" target="_blank" rel="noopener noreferrer"`));
  assert.ok(loginSection[0].includes(`href="${privacyUrl}" target="_blank" rel="noopener noreferrer"`));

  // legalLinksHtml helper が両URLを target="_blank" で描画すること
  const helperMatch = indexHtml.match(/function legalLinksHtml[\s\S]*?\n\}/);
  assert.ok(helperMatch, 'legalLinksHtml not found');
  assert.ok(helperMatch[0].includes('target="_blank" rel="noopener noreferrer"'));
  assert.ok(helperMatch[0].includes('${TERMS_URL}'));
  assert.ok(helperMatch[0].includes('${PRIVACY_URL}'));

  // 2. 施設設定「ご利用プラン・お支払い」付近 & 3. 停止画面
  const suspendedMatch = indexHtml.match(/function renderBillingSuspended[\s\S]*?\n\}/);
  assert.ok(suspendedMatch && suspendedMatch[0].includes('legalLinksHtml('), 'renderBillingSuspended missing legalLinksHtml');
  const settingsMatch = indexHtml.match(/function renderBillingSettings[\s\S]*?\n\}/);
  assert.ok(settingsMatch && settingsMatch[0].includes('legalLinksHtml('), 'renderBillingSettings missing legalLinksHtml');
});
