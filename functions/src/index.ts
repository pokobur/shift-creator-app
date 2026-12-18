import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { logger } from 'firebase-functions/v2';
import { onRequest } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { ResendMailer } from './_shared/core/mailer.ts';
import { AppService, HttpError } from './_shared/core/service.ts';
import { redactSensitiveText, toSafeBillingClientError } from './_shared/domain/billing.ts';
import { FirestoreFacilityRepo } from './firestoreRepo.ts';
import {
  STRIPE_PRICE_MONTHLY,
  STRIPE_PRICE_YEARLY,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET,
  createCheckoutSessionForUid,
  createPortalSessionForUid,
  handleStripeWebhook,
} from './stripeHandlers.ts';

initializeApp();

const repo = new FirestoreFacilityRepo();
const mailer = new ResendMailer();
const service = new AppService(repo, mailer);

function normalizeApiPath(rawPath: string): string {
  let p = rawPath || '/';
  if (p === '/') return '/api';
  if (!p.startsWith('/api/') && p !== '/api') {
    p = '/api' + (p.startsWith('/') ? p : '/' + p);
  }
  return p;
}

function resolveApiBaseUrl(req: { headers: Record<string, unknown>; protocol?: string; baseUrl?: string }): string | undefined {
  const fromHeader = req.headers['x-api-base-url'];
  if (typeof fromHeader === 'string' && /^https?:\/\//.test(fromHeader)) {
    return fromHeader.replace(/\/$/, '');
  }
  const host = typeof req.headers['x-forwarded-host'] === 'string'
    ? req.headers['x-forwarded-host']
    : typeof req.headers.host === 'string'
      ? req.headers.host
      : '';
  if (!host) return undefined;
  const proto = typeof req.headers['x-forwarded-proto'] === 'string' ? req.headers['x-forwarded-proto'] : (req.protocol || 'https');
  const base = req.baseUrl || '';
  return `${proto}://${host}${base}`;
}

async function verifyAuth(authHeader: unknown): Promise<{ uid: string; email?: string }> {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    throw new HttpError(401, 'ログインが必要です');
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken) throw new HttpError(401, 'ログインが必要です');
  try {
    const decoded = await getAuth().verifyIdToken(idToken);
    if (!decoded.uid) throw new HttpError(401, '認証情報が不正です');
    return {
      uid: decoded.uid,
      ...(typeof decoded.email === 'string' ? { email: decoded.email } : {}),
    };
  } catch {
    throw new HttpError(401, 'セッションの有効期限が切れました。再度ログインしてください');
  }
}

export const api = onRequest(
  {
    region: 'asia-northeast1',
    cors: true,
    memory: '512MiB',
    timeoutSeconds: 60,
    secrets: [STRIPE_SECRET_KEY, STRIPE_PRICE_MONTHLY, STRIPE_PRICE_YEARLY],
  },
  async (req, res) => {
    try {
      const path = normalizeApiPath(req.path);
      const method = (req.method || 'GET').toUpperCase();
      const seg = path.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
      const body = (req.body && typeof req.body === 'object') ? req.body : {};

      if (path === '/api/health' && method === 'GET') {
        res.status(200).json({ ok: true });
        return;
      }

      // ---- 職員側（専用リンク・ログイン不要） ----
      if (seg[0] === 'api' && seg[1] === 'link') {
        const token = seg[2] ?? '';
        if (seg.length === 3 && method === 'GET') {
          res.status(200).json(await service.getLinkOverview(token));
          return;
        }
        if (seg[3] === 'leave' && method === 'GET') {
          const asOf = typeof req.query.asOf === 'string' ? req.query.asOf : undefined;
          res.status(200).json(await service.getLinkLeave(token, asOf));
          return;
        }
        if (seg[3] === 'months' && seg[4]) {
          const month = seg[4];
          if (method === 'GET') {
            res.status(200).json(await service.getLinkMonth(token, month));
            return;
          }
          if (method === 'POST') {
            res.status(200).json(await service.submitLinkRequest(token, month, body));
            return;
          }
        }
        throw new HttpError(404, 'not found');
      }

      // ---- 管理側（Firebase Auth 必須・自施設データ限定） ----
      const { uid, email } = await verifyAuth(req.headers.authorization);
      const apiBaseUrl = resolveApiBaseUrl(req as any);

      // 課金・バックアップ（停止中も利用可能）
      if (path === '/api/billing/status' && method === 'GET') {
        try {
          res.status(200).json(await service.getBillingStatus(uid, email));
        } catch (err) {
          if (err instanceof HttpError) throw err;
          logger.error('getBillingStatus failed', {
            uid,
            error: redactSensitiveText(err instanceof Error ? err.message : String(err)),
          });
          throw new HttpError(500, toSafeBillingClientError('status'));
        }
        return;
      }
      if (path === '/api/billing/checkout' && method === 'POST') {
        const plan = body.plan === 'yearly' ? 'yearly' : body.plan === 'monthly' ? 'monthly' : null;
        if (!plan) throw new HttpError(400, 'プランの指定が不正です');
        const returnUrl = typeof body.returnUrl === 'string' ? body.returnUrl : undefined;
        res.status(200).json(
          await createCheckoutSessionForUid({ service, repo, uid, emailHint: email, plan, returnUrl }),
        );
        return;
      }
      if (path === '/api/billing/portal' && method === 'POST') {
        const returnUrl = typeof body.returnUrl === 'string' ? body.returnUrl : undefined;
        res.status(200).json(
          await createPortalSessionForUid({ service, uid, emailHint: email, returnUrl }),
        );
        return;
      }
      if (path === '/api/backup' && method === 'GET') {
        res.status(200).json(await service.exportBackup(uid));
        return;
      }

      // 以下は通常業務（requireActiveBilling によりサーバー側で契約状態チェック）
      if (path === '/api/settings' && method === 'GET') {
        res.status(200).json(await service.getSettings(uid));
        return;
      }
      if (path === '/api/settings' && method === 'PUT') {
        res.status(200).json(await service.putSettings(uid, body));
        return;
      }
      if (path === '/api/mail-config' && method === 'GET') {
        res.status(200).json(await service.getMailConfig(uid));
        return;
      }
      if (path === '/api/mail-config' && method === 'PUT') {
        res.status(200).json(await service.putMailConfig(uid, body));
        return;
      }

      if (path === '/api/staff' && method === 'GET') {
        res.status(200).json(await service.listStaff(uid));
        return;
      }
      if (path === '/api/staff' && method === 'POST') {
        res.status(201).json(await service.createStaff(uid, body));
        return;
      }
      if (path === '/api/staff/order' && method === 'PUT') {
        res.status(200).json(await service.reorderStaff(uid, body));
        return;
      }
      if (seg[1] === 'staff' && seg[2]) {
        const staffId = seg[2];
        if (seg.length === 3 && method === 'PUT') {
          res.status(200).json(await service.updateStaff(uid, staffId, body));
          return;
        }
        if (seg[3] === 'delete-preview' && method === 'GET') {
          res.status(200).json(await service.deleteStaffPreview(uid, staffId));
          return;
        }
        if (seg.length === 3 && method === 'DELETE') {
          const q = typeof req.query.pastNames === 'string' ? req.query.pastNames : undefined;
          const pastNames = (q ?? body.pastNames ?? 'anonymize') === 'keep' ? 'keep' : 'anonymize';
          res.status(200).json(await service.deleteStaff(uid, staffId, pastNames));
          return;
        }
        if (seg[3] === 'link' && seg[4] === 'disable' && method === 'POST') {
          res.status(200).json(await service.disableLink(uid, staffId));
          return;
        }
        if (seg[3] === 'link' && seg[4] === 'reissue' && method === 'POST') {
          res.status(200).json(await service.reissueLink(uid, staffId));
          return;
        }
        if (seg[3] === 'leave' && method === 'GET') {
          const asOf = typeof req.query.asOf === 'string' ? req.query.asOf : undefined;
          res.status(200).json(await service.getStaffLeave(uid, staffId, asOf));
          return;
        }
      }

      if (path === '/api/leave/grants' && method === 'POST') {
        res.status(201).json(await service.addLeaveGrant(uid, body));
        return;
      }
      if (path === '/api/leave/usages' && method === 'POST') {
        res.status(201).json(await service.addLeaveUsage(uid, body));
        return;
      }

      if (path === '/api/months' && method === 'GET') {
        res.status(200).json(await service.listMonths(uid));
        return;
      }
      if (path === '/api/months' && method === 'POST') {
        res.status(201).json(await service.createMonth(uid, body));
        return;
      }
      if (seg[1] === 'months' && seg[2]) {
        const month = seg[2];
        const action = seg[3];
        if (!action && method === 'GET') {
          res.status(200).json(await service.getMonth(uid, month));
          return;
        }
        if (action === 'open' && method === 'POST') {
          res.status(200).json(await service.openMonth(uid, month, body, apiBaseUrl));
          return;
        }
        if (action === 'reopen' && method === 'POST') {
          res.status(200).json(await service.reopenMonth(uid, month, body));
          return;
        }
        if (action === 'meta' && method === 'PUT') {
          res.status(200).json(await service.updateMonthMeta(uid, month, body));
          return;
        }
        if (action === 'requests' && !seg[4] && method === 'GET') {
          res.status(200).json(await service.getMonthRequests(uid, month));
          return;
        }
        if (action === 'requests' && seg[4] && method === 'PUT') {
          res.status(200).json(await service.updateStaffRequestByAdmin(uid, month, seg[4], body));
          return;
        }
        if (action === 'generate' && method === 'POST') {
          res.status(200).json(await service.generateMonth(uid, month));
          return;
        }
        if (action === 'cells' && seg[4] && seg[5] && method === 'PUT') {
          res.status(200).json(await service.updateCell(uid, month, seg[4], seg[5], body));
          return;
        }
        if (action === 'days' && seg[4] && seg[5] === 'bulk-work' && method === 'PUT') {
          res.status(200).json(await service.bulkUpdateDayWork(uid, month, seg[4], body));
          return;
        }
        if (action === 'confirm' && method === 'POST') {
          res.status(200).json(await service.confirmMonth(uid, month, apiBaseUrl));
          return;
        }
        if (action === 'unconfirm' && method === 'POST') {
          res.status(200).json(await service.unconfirmMonth(uid, month));
          return;
        }
        if (action === 'aggregate' && method === 'POST') {
          res.status(200).json(await service.aggregateMonth(uid, month));
          return;
        }
        if (action === 'actuals' && !seg[4] && method === 'GET') {
          res.status(200).json(await service.getActuals(uid, month));
          return;
        }
        if (action === 'actuals' && seg[4] && seg[5] && method === 'PUT') {
          res.status(200).json(await service.updateActual(uid, month, seg[4], seg[5], body));
          return;
        }
        if (action === 'summary' && method === 'GET') {
          res.status(200).json(await service.getSummary(uid, month));
          return;
        }
        if (action === 'export' && seg[4] && method === 'GET') {
          const sourceParam = typeof req.query.source === 'string' ? req.query.source : null;
          const out = await service.exportFile(uid, month, seg[4], sourceParam);
          res.setHeader('content-type', out.contentType);
          if (out.disposition === 'attachment') {
            res.setHeader('content-disposition', `attachment; filename="${out.fileName}"`);
          }
          res.status(200).send(out.buffer);
          return;
        }
      }

      throw new HttpError(404, 'not found');
    } catch (e) {
      if (e instanceof HttpError) {
        res.status(e.status).json({
          error: redactSensitiveText(e.message),
          ...(e.code ? { code: e.code } : {}),
          ...(e.details !== undefined ? { details: e.details } : {}),
        });
        return;
      }
      logger.error('api unhandled error', {
        path: req.path,
        method: req.method,
        error: redactSensitiveText(e instanceof Error ? e.message : String(e)),
      });
      res.status(500).json({ error: '処理中にエラーが発生しました。時間をおいて再度お試しください。' });
    }
  },
);

export const stripeWebhook = onRequest(
  {
    region: 'asia-northeast1',
    secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_MONTHLY, STRIPE_PRICE_YEARLY],
  },
  async (req, res) => {
    await handleStripeWebhook({ service, repo, req, res });
  },
);

export const sendTrialReminderEmails = onSchedule(
  {
    region: 'asia-northeast1',
    schedule: '0 9 * * *',
    timeZone: 'Asia/Tokyo',
  },
  async () => {
    const stats = await service.billing.runDailyTrialReminderSweep(Date.now());
    logger.info('Daily trial reminder sweep finished', stats);
  },
);
