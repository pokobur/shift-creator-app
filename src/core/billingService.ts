// 課金・無料トライアル管理の共通サービス（Firestore / テスト用インメモリ両対応）

import {
  APP_PUBLIC_URL,
  buildReminderEmailContent,
  createInitialTrialDoc,
  evaluateBillingAccess,
  isShiftCreatorEvent,
  mapStripeSubscriptionStatus,
  selectReminderMilestone,
  type BillingDoc,
  type BillingPlan,
  type BillingSummary,
} from '../domain/billing.ts';
import type { Mailer } from './mailer.ts';
import type { FacilityRepository } from './repository.ts';
import { HttpError } from './errors.ts';

export class BillingService {
  private repo: FacilityRepository;
  private mailer: Mailer;

  constructor(repo: FacilityRepository, mailer: Mailer) {
    this.repo = repo;
    this.mailer = mailer;
  }

  async ensureBilling(
    uid: string,
    emailHint?: string,
    nowMs: number = Date.now(),
  ): Promise<{ doc: BillingDoc; isExempt: boolean; summary: BillingSummary }> {
    const exemptSet = await this.repo.getExemptUids();
    const isExempt = exemptSet.has(uid);
    const trimmedEmail = emailHint?.trim() ?? '';

    let doc = await this.repo.getBillingDoc(uid);
    let dirty = false;

    if (!doc) {
      doc = createInitialTrialDoc({
        uid,
        email: trimmedEmail,
        nowMs,
      });
      dirty = true;
    } else {
      if (trimmedEmail && doc.email !== trimmedEmail) {
        doc.email = trimmedEmail;
        dirty = true;
      }
      if (doc.status === 'trialing' && nowMs > doc.trialEndsAt) {
        doc.status = 'expired';
        doc.updatedAt = nowMs;
        dirty = true;
      }
    }

    if (dirty) {
      await this.repo.saveBillingDoc(uid, doc);
    }

    const summary = evaluateBillingAccess(doc, isExempt, nowMs);
    return { doc, isExempt, summary };
  }

  async requireActiveBilling(
    uid: string,
    emailHint?: string,
    nowMs: number = Date.now(),
  ): Promise<BillingSummary> {
    const { summary } = await this.ensureBilling(uid, emailHint, nowMs);
    if (!summary.accessAllowed) {
      throw new HttpError(
        402,
        '無料トライアルまたは有料プランの有効期限が切れています。有料プランへお申し込みください。',
        'BILLING_SUSPENDED',
        summary,
      );
    }
    return summary;
  }

  async syncSubscription(args: {
    uid: string;
    customerId: string | null;
    subscriptionId: string;
    priceId: string | null;
    stripeStatus: string;
    currentPeriodEndMs: number | null;
    cancelAtPeriodEnd: boolean;
    metadataApp?: string | null;
    metadataPlan?: string | null;
    monthlyPriceId?: string | null;
    yearlyPriceId?: string | null;
    email?: string;
    nowMs?: number;
  }): Promise<{ applied: boolean; reason?: string }> {
    const matchesApp = isShiftCreatorEvent({
      metadataApp: args.metadataApp,
      priceId: args.priceId,
      monthlyPriceId: args.monthlyPriceId,
      yearlyPriceId: args.yearlyPriceId,
    });
    if (!matchesApp) {
      return { applied: false, reason: 'other_app' };
    }

    const now = args.nowMs ?? Date.now();
    let plan: BillingPlan | null = null;
    if (args.priceId && args.yearlyPriceId && args.priceId === args.yearlyPriceId) {
      plan = 'yearly';
    } else if (args.priceId && args.monthlyPriceId && args.priceId === args.monthlyPriceId) {
      plan = 'monthly';
    } else if (args.metadataPlan === 'yearly') {
      plan = 'yearly';
    } else if (args.metadataPlan === 'monthly') {
      plan = 'monthly';
    }

    const nextStatus = mapStripeSubscriptionStatus(args.stripeStatus);
    let doc = await this.repo.getBillingDoc(args.uid);
    if (!doc) {
      doc = createInitialTrialDoc({
        uid: args.uid,
        email: args.email?.trim() ?? '',
        nowMs: now,
      });
    }

    doc.status = nextStatus;
    doc.plan = plan;
    doc.currentPeriodEnd = args.currentPeriodEndMs;
    doc.cancelAtPeriodEnd = args.cancelAtPeriodEnd;
    doc.stripeCustomerId = args.customerId || doc.stripeCustomerId;
    doc.stripeSubscriptionId = args.subscriptionId;
    doc.stripePriceId = args.priceId;
    if (args.email?.trim()) doc.email = args.email.trim();
    doc.updatedAt = now;

    await this.repo.saveBillingDoc(args.uid, doc);

    // 施設ルートの contractStatus も同期しておく
    const facility = await this.repo.loadFacility(args.uid);
    const nextContract =
      nextStatus === 'active' || nextStatus === 'past_due'
        ? 'active'
        : nextStatus === 'canceled' || nextStatus === 'unpaid' || nextStatus === 'expired'
          ? 'cancelled'
          : 'trial';
    if (facility.contractStatus !== nextContract) {
      facility.contractStatus = nextContract;
      await this.repo.saveFacility(args.uid, facility);
    }

    return { applied: true };
  }

  async runDailyTrialReminderSweep(nowMs: number = Date.now()): Promise<{
    checked: number;
    expiredMarked: number;
    sent: number;
    skippedExempt: number;
    skippedNoMailConfig: number;
    failed: number;
  }> {
    const exemptSet = await this.repo.getExemptUids();
    const trialingDocs = await this.repo.listTrialingBillingDocs();

    let checked = 0;
    let expiredMarked = 0;
    let sent = 0;
    let skippedExempt = 0;
    let skippedNoMailConfig = 0;
    let failed = 0;

    for (const row of trialingDocs) {
      checked += 1;
      const uid = row.uid;

      if (exemptSet.has(uid)) {
        skippedExempt += 1;
        continue;
      }

      if (nowMs > row.trialEndsAt) {
        row.status = 'expired';
        row.updatedAt = nowMs;
        await this.repo.saveBillingDoc(uid, row);
        expiredMarked += 1;
        continue;
      }

      const milestone = selectReminderMilestone(row, false, nowMs);
      if (!milestone) continue;

      const email = row.email?.trim() ?? '';
      if (!email || !email.includes('@')) continue;

      const mailCfg = await this.repo.getMailConfig(uid);
      const appUrl = mailCfg?.appPublicUrl?.trim() || APP_PUBLIC_URL;
      const mail = buildReminderEmailContent(milestone, row.trialEndsAt, appUrl);

      // 施設の Resend 設定が未設定の場合はスキップして記録する（決定事項）
      if (!mailCfg || !mailCfg.resendApiKey?.trim() || !mailCfg.fromEmail?.trim()) {
        row.reminderSent = { ...(row.reminderSent ?? {}), [milestone]: nowMs };
        row.updatedAt = nowMs;
        await this.repo.saveBillingDoc(uid, row);
        await this.repo.recordBillingMailLog(uid, milestone, {
          uid,
          email,
          milestone,
          status: 'skipped',
          reason: 'mail_config_not_set',
          subject: mail.subject,
          trialEndsAt: row.trialEndsAt,
          at: nowMs,
        });
        skippedNoMailConfig += 1;
        continue;
      }

      const outcome = await this.mailer.send({
        apiKey: mailCfg.resendApiKey.trim(),
        from: mailCfg.fromEmail.trim(),
        to: email,
        subject: mail.subject,
        text: mail.text,
      });

      if (outcome.ok) {
        row.reminderSent = { ...(row.reminderSent ?? {}), [milestone]: nowMs };
        row.updatedAt = nowMs;
        await this.repo.saveBillingDoc(uid, row);
        await this.repo.recordBillingMailLog(uid, milestone, {
          uid,
          email,
          milestone,
          status: 'sent',
          subject: mail.subject,
          trialEndsAt: row.trialEndsAt,
          at: nowMs,
        });
        sent += 1;
      } else {
        await this.repo.recordBillingMailLog(uid, milestone, {
          uid,
          email,
          milestone,
          status: 'failed',
          errorMessage: outcome.error,
          subject: mail.subject,
          trialEndsAt: row.trialEndsAt,
          at: nowMs,
        });
        failed += 1;
      }
    }

    return { checked, expiredMarked, sent, skippedExempt, skippedNoMailConfig, failed };
  }
}
