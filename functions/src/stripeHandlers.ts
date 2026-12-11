import { getAuth } from 'firebase-admin/auth';
import { logger } from 'firebase-functions/v2';
import { defineSecret } from 'firebase-functions/params';
import type { Request } from 'firebase-functions/v2/https';
import type { Response } from 'express';
import Stripe from 'stripe';
import { APP_IDENTIFIER, APP_PUBLIC_URL } from './_shared/domain/billing.ts';
import type { FacilityRepository } from './_shared/core/repository.ts';
import { HttpError, type AppService } from './_shared/core/service.ts';

export const STRIPE_SECRET_KEY = defineSecret('STRIPE_SECRET_KEY');
export const STRIPE_WEBHOOK_SECRET = defineSecret('STRIPE_WEBHOOK_SECRET');
export const STRIPE_PRICE_MONTHLY = defineSecret('STRIPE_PRICE_MONTHLY');
export const STRIPE_PRICE_YEARLY = defineSecret('STRIPE_PRICE_YEARLY');

const ALLOWED_RETURN_ORIGINS = new Set([
  'https://shift-creator-app.plyo.blog',
  'https://pokobur.github.io',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
]);

function resolveReturnBaseUrl(rawUrl?: string): string {
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (ALLOWED_RETURN_ORIGINS.has(u.origin)) {
        const cleanPath = u.pathname.replace(/\/(index\.html)?$/, '').replace(/\/$/, '');
        return `${u.origin}${cleanPath}`;
      }
    } catch {
      // fallback below
    }
  }
  return APP_PUBLIC_URL;
}

function createStripeClient(): Stripe {
  const key = STRIPE_SECRET_KEY.value().trim();
  if (!key) {
    throw new HttpError(503, 'Stripe の設定がまだ完了していません。');
  }
  return new Stripe(key);
}

async function resolveUserEmail(uid: string, emailHint?: string): Promise<string> {
  if (emailHint && emailHint.trim()) return emailHint.trim();
  try {
    const rec = await getAuth().getUser(uid);
    return rec.email?.trim() ?? '';
  } catch {
    return '';
  }
}

export async function createCheckoutSessionForUid(args: {
  service: AppService;
  repo: FacilityRepository;
  uid: string;
  emailHint?: string;
  plan: 'monthly' | 'yearly';
  returnUrl?: string;
}): Promise<{ url: string }> {
  const { service, repo, uid, emailHint, plan, returnUrl } = args;
  const monthlyPriceId = STRIPE_PRICE_MONTHLY.value().trim();
  const yearlyPriceId = STRIPE_PRICE_YEARLY.value().trim();
  const priceId = plan === 'yearly' ? yearlyPriceId : monthlyPriceId;
  if (!priceId) {
    throw new HttpError(503, 'Stripe の料金プラン設定がまだ完了していません。');
  }

  const { doc } = await service.billing.ensureBilling(uid, emailHint);
  const email = doc.email || (await resolveUserEmail(uid, emailHint));
  const stripe = createStripeClient();

  let customerId = doc.stripeCustomerId;
  if (!customerId) {
    const customer = await stripe.customers.create({
      ...(email ? { email } : {}),
      metadata: { firebaseUid: uid, app: APP_IDENTIFIER },
    });
    customerId = customer.id;
    doc.stripeCustomerId = customerId;
    if (email) doc.email = email;
    doc.updatedAt = Date.now();
    await repo.saveBillingDoc(uid, doc);
  }

  const base = resolveReturnBaseUrl(returnUrl);
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer: customerId,
    line_items: [{ price: priceId, quantity: 1 }],
    client_reference_id: uid,
    locale: 'ja',
    allow_promotion_codes: false,
    metadata: {
      firebaseUid: uid,
      app: APP_IDENTIFIER,
      plan,
    },
    subscription_data: {
      metadata: {
        firebaseUid: uid,
        app: APP_IDENTIFIER,
        plan,
      },
    },
    success_url: `${base}/?billing=success`,
    cancel_url: `${base}/?billing=cancel`,
  });

  if (!session.url) {
    throw new HttpError(500, '決済ページのURLを生成できませんでした。');
  }
  return { url: session.url };
}

export async function createPortalSessionForUid(args: {
  service: AppService;
  uid: string;
  emailHint?: string;
  returnUrl?: string;
}): Promise<{ url: string }> {
  const { service, uid, emailHint, returnUrl } = args;
  const { doc } = await service.billing.ensureBilling(uid, emailHint);
  if (!doc.stripeCustomerId) {
    throw new HttpError(400, 'ご契約中の Stripe 顧客情報が見つかりませんでした。');
  }
  const stripe = createStripeClient();
  const base = resolveReturnBaseUrl(returnUrl);
  const portal = await stripe.billingPortal.sessions.create({
    customer: doc.stripeCustomerId,
    return_url: `${base}/?billing=portal_return`,
    locale: 'ja',
  });
  return { url: portal.url };
}

function extractCurrentPeriodEndMs(sub: Stripe.Subscription): number | null {
  const itemEnd = sub.items?.data?.[0]?.current_period_end;
  if (typeof itemEnd === 'number' && Number.isFinite(itemEnd)) {
    return itemEnd * 1000;
  }
  const legacyEnd = (sub as unknown as { current_period_end?: unknown }).current_period_end;
  if (typeof legacyEnd === 'number' && Number.isFinite(legacyEnd)) {
    return legacyEnd * 1000;
  }
  return null;
}

function extractSubscriptionIdFromInvoice(invoice: Stripe.Invoice): string | null {
  const parentSub = invoice.parent?.subscription_details?.subscription;
  if (typeof parentSub === 'string' && parentSub) return parentSub;
  if (parentSub && typeof parentSub === 'object' && 'id' in parentSub) {
    return String(parentSub.id);
  }
  const legacySub = (invoice as unknown as { subscription?: string | { id?: string } | null }).subscription;
  if (typeof legacySub === 'string' && legacySub) return legacySub;
  if (legacySub && typeof legacySub === 'object' && legacySub.id) {
    return String(legacySub.id);
  }
  return null;
}

async function resolveSubscriptionOwner(args: {
  stripe: Stripe;
  repo: FacilityRepository;
  customerId: string;
  sub: Stripe.Subscription;
  explicitUid?: string | null;
  sessionMetaApp?: string | null;
}): Promise<{ uid: string | null; metadataApp: string | null }> {
  const { stripe, repo, customerId, sub, explicitUid, sessionMetaApp } = args;
  let metadataApp = sub.metadata?.app ?? sessionMetaApp ?? null;

  if (explicitUid?.trim()) {
    return { uid: explicitUid.trim(), metadataApp };
  }
  if (sub.metadata?.firebaseUid?.trim()) {
    return { uid: sub.metadata.firebaseUid.trim(), metadataApp };
  }
  if (customerId) {
    const foundUid = await repo.findUidByStripeCustomerId(customerId);
    if (foundUid) {
      return { uid: foundUid, metadataApp };
    }
    try {
      const cust = await stripe.customers.retrieve(customerId);
      if (!cust.deleted) {
        if (!metadataApp && cust.metadata?.app) metadataApp = cust.metadata.app;
        if (cust.metadata?.firebaseUid?.trim()) {
          return { uid: cust.metadata.firebaseUid.trim(), metadataApp };
        }
      }
    } catch (err) {
      logger.warn('stripe customer retrieve failed', { customerId, error: String(err) });
    }
  }
  return { uid: null, metadataApp };
}

export async function handleStripeWebhook(args: {
  service: AppService;
  repo: FacilityRepository;
  req: Request;
  res: Response;
}): Promise<void> {
  const { service, repo, req, res } = args;
  if (req.method !== 'POST') {
    res.status(405).send('Method Not Allowed');
    return;
  }

  const sig = req.headers['stripe-signature'];
  if (typeof sig !== 'string' || !sig) {
    res.status(400).send('Missing stripe-signature');
    return;
  }

  const stripe = createStripeClient();
  const webhookSecret = STRIPE_WEBHOOK_SECRET.value().trim();
  if (!webhookSecret) {
    res.status(500).send('Missing webhook secret');
    return;
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.rawBody, sig, webhookSecret);
  } catch (err) {
    logger.warn('stripeWebhook signature verification failed', { error: String(err) });
    res.status(400).send('Webhook signature verification failed');
    return;
  }

  const claim = await repo.claimWebhookEvent(event.id, event.type);
  if (claim === 'duplicate') {
    res.status(200).json({ received: true, duplicate: true });
    return;
  }

  const monthlyPriceId = STRIPE_PRICE_MONTHLY.value().trim();
  const yearlyPriceId = STRIPE_PRICE_YEARLY.value().trim();

  const applySubscription = async (
    sub: Stripe.Subscription,
    explicitUid?: string | null,
    sessionMetaApp?: string | null,
  ): Promise<'processed' | 'ignored'> => {
    const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
    const { uid, metadataApp } = await resolveSubscriptionOwner({
      stripe,
      repo,
      customerId,
      sub,
      explicitUid,
      sessionMetaApp,
    });
    const priceId = sub.items?.data?.[0]?.price?.id ?? null;

    if (!uid) {
      logger.info('stripeWebhook ignored: unresolved uid (likely another app)', {
        eventId: event.id,
        subscriptionId: sub.id,
        metadataApp,
      });
      return 'ignored';
    }

    const email = await resolveUserEmail(uid);
    const synced = await service.billing.syncSubscription({
      uid,
      customerId: customerId || null,
      subscriptionId: sub.id,
      priceId,
      stripeStatus: sub.status,
      currentPeriodEndMs: extractCurrentPeriodEndMs(sub),
      cancelAtPeriodEnd: Boolean(sub.cancel_at_period_end || sub.cancel_at),
      metadataApp,
      metadataPlan: sub.metadata?.plan ?? null,
      monthlyPriceId,
      yearlyPriceId,
      email,
    });
    return synced.applied ? 'processed' : 'ignored';
  };

  try {
    let outcome: 'processed' | 'ignored' = 'processed';

    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object as Stripe.Checkout.Session;
        const explicitUid = session.client_reference_id || session.metadata?.firebaseUid || null;
        const subId =
          typeof session.subscription === 'string'
            ? session.subscription
            : session.subscription?.id ?? null;
        if (subId) {
          const sub = await stripe.subscriptions.retrieve(subId);
          outcome = await applySubscription(sub, explicitUid, session.metadata?.app ?? null);
        } else {
          outcome = 'ignored';
        }
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const sub = event.data.object as Stripe.Subscription;
        outcome = await applySubscription(sub);
        break;
      }
      case 'invoice.paid':
      case 'invoice.payment_failed': {
        const invoice = event.data.object as Stripe.Invoice;
        const subId = extractSubscriptionIdFromInvoice(invoice);
        if (subId) {
          const sub = await stripe.subscriptions.retrieve(subId);
          outcome = await applySubscription(sub);
        } else {
          outcome = 'ignored';
        }
        break;
      }
      default:
        outcome = 'ignored';
        break;
    }

    await repo.finishWebhookEvent(event.id, event.type, outcome);
    res.status(200).json({ received: true, ...(outcome === 'ignored' ? { ignored: true } : {}) });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('stripeWebhook processing error', { eventId: event.id, type: event.type, error: msg });
    await repo.finishWebhookEvent(event.id, event.type, 'error', msg);
    res.status(500).send('Webhook processing failed');
  }
}
