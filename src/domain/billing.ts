// 課金・無料トライアル管理のドメインロジック（純粋TS・外部依存なし）
// おたより生成アプリの設計（billingCore.ts）をシフトクリエイター向けに適用。

export type BillingStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'expired';

export type BillingPlan = 'monthly' | 'yearly';

export type BannerLevel =
  | 'trial_30d'
  | 'trial_7d'
  | 'trial_today'
  | 'past_due'
  | 'cancel_scheduled'
  | null;

export type ReminderMilestone = 'd30' | 'd7' | 'd0';

export type BillingSuspendReason =
  | 'trial_expired'
  | 'canceled'
  | 'unpaid'
  | null;

export interface BillingDoc {
  uid: string;
  email: string;
  status: BillingStatus;
  trialStartedAt: number;
  trialEndsAt: number;
  plan: BillingPlan | null;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripePriceId: string | null;
  reminderSent: {
    d30?: number;
    d7?: number;
    d0?: number;
  };
  migratedExistingAccount?: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface BillingSummary {
  status: BillingStatus;
  effectiveStatus: BillingStatus;
  accessAllowed: boolean;
  isExempt: boolean;
  trialStartedAt: number;
  trialEndsAt: number;
  daysRemaining: number;
  plan: BillingPlan | null;
  currentPeriodEnd: number | null;
  cancelAtPeriodEnd: boolean;
  hasStripeCustomer: boolean;
  bannerLevel: BannerLevel;
  showBanner: boolean;
  suspendReason: BillingSuspendReason;
}

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const APP_IDENTIFIER = 'shift-creator-app';
export const APP_PUBLIC_URL = 'https://shift-creator-app.plyo.blog';
export const TRIAL_DURATION_MONTHS = 6;

export function addMonthsUtc(startMs: number, months: number): number {
  const src = new Date(startMs);
  const year = src.getUTCFullYear();
  const month = src.getUTCMonth();
  const day = src.getUTCDate();
  const hours = src.getUTCHours();
  const minutes = src.getUTCMinutes();
  const seconds = src.getUTCSeconds();
  const millis = src.getUTCMilliseconds();

  const totalMonths = year * 12 + month + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const maxDayInMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDayInMonth);

  return Date.UTC(targetYear, targetMonth, clampedDay, hours, minutes, seconds, millis);
}

function jstDayNumber(ms: number): number {
  return Math.floor((ms + JST_OFFSET_MS) / DAY_MS);
}

export function endOfJstDayMs(ms: number): number {
  const dayStartUtc = jstDayNumber(ms) * DAY_MS - JST_OFFSET_MS;
  return dayStartUtc + DAY_MS - 1;
}

export function computeJstDaysRemaining(targetMs: number, nowMs: number): number {
  return jstDayNumber(targetMs) - jstDayNumber(nowMs);
}

export function formatJstDate(ms: number): string {
  const d = new Date(ms + JST_OFFSET_MS);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  return `${year}年${month}月${day}日`;
}

export function createInitialTrialDoc(args: {
  uid: string;
  email: string;
  nowMs: number;
  migratedExistingAccount?: boolean;
}): BillingDoc {
  const { uid, email, nowMs, migratedExistingAccount } = args;
  return {
    uid,
    email,
    status: 'trialing',
    trialStartedAt: nowMs,
    trialEndsAt: endOfJstDayMs(addMonthsUtc(nowMs, TRIAL_DURATION_MONTHS)),
    plan: null,
    currentPeriodEnd: null,
    cancelAtPeriodEnd: false,
    stripeCustomerId: null,
    stripeSubscriptionId: null,
    stripePriceId: null,
    reminderSent: {},
    ...(migratedExistingAccount ? { migratedExistingAccount: true } : {}),
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

export function evaluateBillingAccess(
  doc: BillingDoc,
  isExempt: boolean,
  nowMs: number,
): BillingSummary {
  const hasStripeCustomer = Boolean(doc.stripeCustomerId);

  if (isExempt) {
    return {
      status: doc.status,
      effectiveStatus: doc.status,
      accessAllowed: true,
      isExempt: true,
      trialStartedAt: doc.trialStartedAt,
      trialEndsAt: doc.trialEndsAt,
      daysRemaining: computeJstDaysRemaining(doc.trialEndsAt, nowMs),
      plan: doc.plan,
      currentPeriodEnd: doc.currentPeriodEnd,
      cancelAtPeriodEnd: doc.cancelAtPeriodEnd,
      hasStripeCustomer,
      bannerLevel: null,
      showBanner: false,
      suspendReason: null,
    };
  }

  if (doc.status === 'active') {
    if (
      doc.cancelAtPeriodEnd &&
      doc.currentPeriodEnd !== null &&
      nowMs > doc.currentPeriodEnd
    ) {
      return {
        status: doc.status,
        effectiveStatus: 'canceled',
        accessAllowed: false,
        isExempt: false,
        trialStartedAt: doc.trialStartedAt,
        trialEndsAt: doc.trialEndsAt,
        daysRemaining: 0,
        plan: doc.plan,
        currentPeriodEnd: doc.currentPeriodEnd,
        cancelAtPeriodEnd: true,
        hasStripeCustomer,
        bannerLevel: null,
        showBanner: false,
        suspendReason: 'canceled',
      };
    }
    const periodDays =
      doc.currentPeriodEnd !== null
        ? computeJstDaysRemaining(doc.currentPeriodEnd, nowMs)
        : 0;
    return {
      status: doc.status,
      effectiveStatus: 'active',
      accessAllowed: true,
      isExempt: false,
      trialStartedAt: doc.trialStartedAt,
      trialEndsAt: doc.trialEndsAt,
      daysRemaining: Math.max(0, periodDays),
      plan: doc.plan,
      currentPeriodEnd: doc.currentPeriodEnd,
      cancelAtPeriodEnd: doc.cancelAtPeriodEnd,
      hasStripeCustomer,
      bannerLevel: doc.cancelAtPeriodEnd ? 'cancel_scheduled' : null,
      showBanner: doc.cancelAtPeriodEnd,
      suspendReason: null,
    };
  }

  if (doc.status === 'past_due') {
    const periodDays =
      doc.currentPeriodEnd !== null
        ? computeJstDaysRemaining(doc.currentPeriodEnd, nowMs)
        : 0;
    return {
      status: doc.status,
      effectiveStatus: 'past_due',
      accessAllowed: true,
      isExempt: false,
      trialStartedAt: doc.trialStartedAt,
      trialEndsAt: doc.trialEndsAt,
      daysRemaining: Math.max(0, periodDays),
      plan: doc.plan,
      currentPeriodEnd: doc.currentPeriodEnd,
      cancelAtPeriodEnd: doc.cancelAtPeriodEnd,
      hasStripeCustomer,
      bannerLevel: 'past_due',
      showBanner: true,
      suspendReason: null,
    };
  }

  if (doc.status === 'trialing') {
    const daysRemaining = computeJstDaysRemaining(doc.trialEndsAt, nowMs);
    if (nowMs <= doc.trialEndsAt && daysRemaining >= 0) {
      let bannerLevel: BannerLevel = null;
      if (daysRemaining === 0) {
        bannerLevel = 'trial_today';
      } else if (daysRemaining <= 7) {
        bannerLevel = 'trial_7d';
      } else if (daysRemaining <= 30) {
        bannerLevel = 'trial_30d';
      }
      return {
        status: doc.status,
        effectiveStatus: 'trialing',
        accessAllowed: true,
        isExempt: false,
        trialStartedAt: doc.trialStartedAt,
        trialEndsAt: doc.trialEndsAt,
        daysRemaining,
        plan: doc.plan,
        currentPeriodEnd: doc.currentPeriodEnd,
        cancelAtPeriodEnd: doc.cancelAtPeriodEnd,
        hasStripeCustomer,
        bannerLevel,
        showBanner: bannerLevel !== null,
        suspendReason: null,
      };
    }
    return {
      status: doc.status,
      effectiveStatus: 'expired',
      accessAllowed: false,
      isExempt: false,
      trialStartedAt: doc.trialStartedAt,
      trialEndsAt: doc.trialEndsAt,
      daysRemaining: 0,
      plan: doc.plan,
      currentPeriodEnd: doc.currentPeriodEnd,
      cancelAtPeriodEnd: doc.cancelAtPeriodEnd,
      hasStripeCustomer,
      bannerLevel: null,
      showBanner: false,
      suspendReason: 'trial_expired',
    };
  }

  const suspendReason: BillingSuspendReason =
    doc.status === 'unpaid'
      ? 'unpaid'
      : doc.status === 'canceled'
        ? 'canceled'
        : 'trial_expired';
  return {
    status: doc.status,
    effectiveStatus: doc.status,
    accessAllowed: false,
    isExempt: false,
    trialStartedAt: doc.trialStartedAt,
    trialEndsAt: doc.trialEndsAt,
    daysRemaining: 0,
    plan: doc.plan,
    currentPeriodEnd: doc.currentPeriodEnd,
    cancelAtPeriodEnd: doc.cancelAtPeriodEnd,
    hasStripeCustomer,
    bannerLevel: null,
    showBanner: false,
    suspendReason,
  };
}

export function selectReminderMilestone(
  doc: BillingDoc,
  isExempt: boolean,
  nowMs: number,
): ReminderMilestone | null {
  if (isExempt || doc.status !== 'trialing') return null;
  if (nowMs > doc.trialEndsAt) return null;

  const daysRemaining = computeJstDaysRemaining(doc.trialEndsAt, nowMs);
  if (daysRemaining < 0) return null;

  const sent = doc.reminderSent ?? {};
  if (daysRemaining === 0 && !sent.d0) return 'd0';
  if (daysRemaining > 0 && daysRemaining <= 7 && !sent.d7) return 'd7';
  if (daysRemaining > 7 && daysRemaining <= 30 && !sent.d30) return 'd30';
  return null;
}

export function buildReminderEmailContent(
  milestone: ReminderMilestone,
  trialEndsAt: number,
  appUrl = APP_PUBLIC_URL,
): { subject: string; text: string } {
  const endDateStr = formatJstDate(trialEndsAt);
  const lead =
    milestone === 'd0'
      ? `本日（${endDateStr}）が無料トライアル期間の最終日です。`
      : milestone === 'd7'
        ? `無料トライアル期間の終了まであと7日以内（終了日：${endDateStr}）となりました。`
        : `無料トライアル期間の終了まであと30日以内（終了日：${endDateStr}）となりました。`;

  const subject =
    milestone === 'd0'
      ? '【シフトクリエイター】本日で無料トライアル期間が終了します'
      : milestone === 'd7'
        ? '【シフトクリエイター】無料トライアル終了7日前のご案内'
        : '【シフトクリエイター】無料トライアル終了30日前のご案内';

  const text = [
    'シフトクリエイターをご利用いただきありがとうございます。',
    '',
    lead,
    '',
    'トライアル期間終了後も引き続きシフト・体制表の作成、有給管理、実績集計・Excel/PDF出力をご利用いただくには、有料プランへのお申し込みが必要です。',
    '（※登録済みの職員情報・体制表・有給履歴は自動では削除されず、停止画面からデータのバックアップ書き出しや後からのお申し込みが可能です）',
    '',
    '■ 料金プラン（1施設あたり・税込）',
    '・月額プラン：1,400円／月（税込）',
    '・年間プラン：11,000円／年（税込・月あたり約917円）',
    '',
    '■ お申し込み・利用状況の確認',
    appUrl,
    '',
    'ログイン後、「施設設定」画面の「ご利用プラン・お支払い」からそのままお申し込みいただけます。',
  ].join('\n');

  return { subject, text };
}

export function mapStripeSubscriptionStatus(raw: string): BillingStatus {
  switch (raw) {
    case 'active':
    case 'trialing':
      return 'active';
    case 'past_due':
      return 'past_due';
    case 'unpaid':
      return 'unpaid';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    default:
      return 'past_due';
  }
}

/**
 * 共有Stripeアカウント上で他アプリ（おたより生成アプリ等）のイベントを安全に除外する判定。
 * - metadata.app が存在し 'shift-creator-app' でなければ false
 * - metadata.app === 'shift-creator-app' なら true
 * - metadata.app 未設定時は priceId が本アプリの monthly/yearly Price ID と一致する場合のみ true
 */
export function isShiftCreatorEvent(args: {
  metadataApp?: string | null;
  priceId?: string | null;
  monthlyPriceId?: string | null;
  yearlyPriceId?: string | null;
}): boolean {
  const meta = args.metadataApp?.trim() ?? '';
  if (meta) {
    return meta === APP_IDENTIFIER;
  }
  const pid = args.priceId?.trim() ?? '';
  if (!pid) return false;
  return Boolean(
    (args.monthlyPriceId && pid === args.monthlyPriceId.trim()) ||
    (args.yearlyPriceId && pid === args.yearlyPriceId.trim()),
  );
}

export type StripeSecretName =
  | 'STRIPE_SECRET_KEY'
  | 'STRIPE_WEBHOOK_SECRET'
  | 'STRIPE_PRICE_MONTHLY'
  | 'STRIPE_PRICE_YEARLY';

export type SecretValidationResult =
  | { ok: true; value: string }
  | { ok: false; secretName: StripeSecretName; reason: 'missing' | 'invalid_format' };

export function validateStripeSecretKey(raw: string): SecretValidationResult {
  const value = (raw ?? '').trim();
  if (!value) return { ok: false, secretName: 'STRIPE_SECRET_KEY', reason: 'missing' };
  if (!value.startsWith('sk_')) return { ok: false, secretName: 'STRIPE_SECRET_KEY', reason: 'invalid_format' };
  return { ok: true, value };
}

export function validateStripePriceId(
  raw: string,
  secretName: 'STRIPE_PRICE_MONTHLY' | 'STRIPE_PRICE_YEARLY',
): SecretValidationResult {
  const value = (raw ?? '').trim();
  if (!value) return { ok: false, secretName, reason: 'missing' };
  if (!value.startsWith('price_')) return { ok: false, secretName, reason: 'invalid_format' };
  return { ok: true, value };
}

export function validateStripeWebhookSecret(raw: string): SecretValidationResult {
  const value = (raw ?? '').trim();
  if (!value) return { ok: false, secretName: 'STRIPE_WEBHOOK_SECRET', reason: 'missing' };
  if (!value.startsWith('whsec_')) return { ok: false, secretName: 'STRIPE_WEBHOOK_SECRET', reason: 'invalid_format' };
  return { ok: true, value };
}

export function redactSensitiveText(raw: string): string {
  return String(raw ?? '')
    .replace(/\b[spr]k_(test|live)_[0-9A-Za-z]+\b/g, '[REDACTED]')
    .replace(/\bwhsec_[0-9A-Za-z]+\b/g, '[REDACTED]')
    .replace(/\bprice_[0-9A-Za-z]+\b/g, '[REDACTED]')
    .replace(/\bre_[0-9A-Za-z_]+\b/g, '[REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{15,}\b/g, '[REDACTED]');
}

export type BillingClientAction = 'checkout' | 'portal' | 'status' | 'webhook';

export function toSafeBillingClientError(action: BillingClientAction): string {
  switch (action) {
    case 'checkout':
      return '決済画面を開けませんでした。時間をおいて再度お試しください。';
    case 'portal':
      return '契約管理画面を開けませんでした。時間をおいて再度お試しください。';
    case 'status':
      return 'ご契約状況の取得に失敗しました。時間をおいて再度お試しください。';
    case 'webhook':
      return 'Webhook processing failed';
  }
}
