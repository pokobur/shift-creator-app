import { randomUUID } from 'node:crypto';
import { getFirestore, type DocumentReference, type Firestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import type { ActualCell, Staff } from './_shared/domain/types.ts';
import type { BillingDoc, ReminderMilestone } from './_shared/domain/billing.ts';
import {
  emptyFacilityData,
  hashLinkToken,
  type BillingMailLogEntry,
  type FacilityData,
  type FacilityMailConfig,
  type FacilityRepository,
} from './_shared/core/repository.ts';

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return value;
}

interface BatchOp {
  type: 'set' | 'delete';
  ref: DocumentReference;
  data?: Record<string, unknown>;
}

async function commitBatches(db: Firestore, ops: BatchOp[]): Promise<void> {
  const chunkSize = 400;
  for (let i = 0; i < ops.length; i += chunkSize) {
    const batch = db.batch();
    for (const op of ops.slice(i, i + chunkSize)) {
      if (op.type === 'delete') batch.delete(op.ref);
      else batch.set(op.ref, op.data ?? {});
    }
    await batch.commit();
  }
}

export class FirestoreFacilityRepo implements FacilityRepository {
  private db: Firestore;

  constructor(db: Firestore = getFirestore()) {
    this.db = db;
  }

  private facRef(uid: string) {
    return this.db.collection('facilities').doc(uid);
  }

  async loadFacility(uid: string): Promise<FacilityData> {
    const facDocRef = this.facRef(uid);
    const [facSnap, staffSnap, monthsSnap, reqSnap, actualSnap, grantSnap, usageSnap] = await Promise.all([
      facDocRef.get(),
      facDocRef.collection('staff').get(),
      facDocRef.collection('months').get(),
      facDocRef.collection('requests').get(),
      facDocRef.collection('actuals').get(),
      facDocRef.collection('leaveGrants').get(),
      facDocRef.collection('leaveUsages').get(),
    ]);

    const base = emptyFacilityData();
    const fac = facSnap.exists ? (facSnap.data() as Partial<FacilityData>) : {};
    const actuals: ActualCell[] = [];
    for (const d of actualSnap.docs) {
      const docData = d.data() as { cells?: ActualCell[] };
      if (Array.isArray(docData.cells)) actuals.push(...docData.cells);
    }

    return {
      facilityName: fac.facilityName ?? base.facilityName,
      settings: { ...base.settings, ...(fac.settings ?? {}) },
      shiftTypes: Array.isArray(fac.shiftTypes) ? fac.shiftTypes : base.shiftTypes,
      contractStatus: fac.contractStatus ?? base.contractStatus,
      staff: staffSnap.docs.map((d) => d.data() as Staff),
      months: monthsSnap.docs.map((d) => d.data() as FacilityData['months'][number]),
      requests: reqSnap.docs.map((d) => d.data() as FacilityData['requests'][number]),
      actuals,
      leaveGrants: grantSnap.docs.map((d) => d.data() as FacilityData['leaveGrants'][number]),
      leaveUsages: usageSnap.docs.map((d) => d.data() as FacilityData['leaveUsages'][number]),
    };
  }

  async saveFacility(uid: string, data: FacilityData): Promise<void> {
    const facDocRef = this.facRef(uid);
    const ops: BatchOp[] = [];

    ops.push({
      type: 'set',
      ref: facDocRef,
      data: stripUndefined({
        facilityName: data.facilityName,
        settings: data.settings,
        shiftTypes: data.shiftTypes,
        contractStatus: data.contractStatus ?? 'trial',
        updatedAt: new Date().toISOString(),
      }),
    });

    const syncCollection = async <T>(
      colName: string,
      items: T[],
      idOf: (item: T) => string,
    ): Promise<void> => {
      const col = facDocRef.collection(colName);
      const existing = await col.get();
      const nextIds = new Set<string>();
      for (const item of items) {
        const id = idOf(item);
        nextIds.add(id);
        ops.push({ type: 'set', ref: col.doc(id), data: stripUndefined(item) as Record<string, unknown> });
      }
      for (const doc of existing.docs) {
        if (!nextIds.has(doc.id)) ops.push({ type: 'delete', ref: doc.ref });
      }
    };

    const actualsByMonth = new Map<string, ActualCell[]>();
    for (const a of data.actuals) {
      const month = a.date.slice(0, 7);
      const list = actualsByMonth.get(month) ?? [];
      list.push(a);
      actualsByMonth.set(month, list);
    }
    const actualDocs = [...actualsByMonth.entries()].map(([month, cells]) => ({ month, cells }));

    await Promise.all([
      syncCollection('staff', data.staff, (s) => s.id),
      syncCollection('months', data.months, (m) => m.month),
      syncCollection('requests', data.requests, (r) => `${r.month}_${r.staffId}`),
      syncCollection('actuals', actualDocs, (d) => d.month),
      syncCollection('leaveGrants', data.leaveGrants, (g) => g.id),
      syncCollection('leaveUsages', data.leaveUsages, (u) => u.id),
    ]);

    await commitBatches(this.db, ops);
  }

  async getMailConfig(uid: string): Promise<FacilityMailConfig | null> {
    const snap = await this.facRef(uid).collection('private').doc('mailConfig').get();
    return snap.exists ? (snap.data() as FacilityMailConfig) : null;
  }

  async saveMailConfig(uid: string, cfg: FacilityMailConfig): Promise<void> {
    await this.facRef(uid).collection('private').doc('mailConfig').set(stripUndefined(cfg));
  }

  async resolveLinkToken(token: string): Promise<{ uid: string; staffId: string } | null> {
    if (!token) return null;
    const snap = await this.db.collection('linkTokens').doc(hashLinkToken(token)).get();
    if (!snap.exists) return null;
    const d = snap.data() as { uid?: string; staffId?: string; enabled?: boolean };
    if (!d.enabled || !d.uid || !d.staffId) return null;
    return { uid: d.uid, staffId: d.staffId };
  }

  async syncLinkTokens(uid: string, staff: Staff[]): Promise<void> {
    const col = this.db.collection('linkTokens');
    const existing = await col.where('uid', '==', uid).get();
    const ops: BatchOp[] = [];
    const nextHashes = new Set<string>();
    const now = new Date().toISOString();

    for (const s of staff) {
      if (!s.linkToken) continue;
      const hash = hashLinkToken(s.linkToken);
      nextHashes.add(hash);
      ops.push({
        type: 'set',
        ref: col.doc(hash),
        data: { uid, staffId: s.id, enabled: s.linkEnabled, updatedAt: now },
      });
    }
    for (const doc of existing.docs) {
      if (!nextHashes.has(doc.id)) ops.push({ type: 'delete', ref: doc.ref });
    }
    await commitBatches(this.db, ops);
  }

  async saveExportArtifact(
    uid: string,
    month: string,
    fileName: string,
    contentType: string,
    buf: Buffer,
  ): Promise<string | null> {
    const storagePath = `facilities/${uid}/exports/${month}/${fileName}`;
    try {
      const bucket = getStorage().bucket();
      if (bucket && bucket.name) {
        await bucket.file(storagePath).save(buf, { contentType });
      }
    } catch {
      // バケット未初期化環境ではメタ記録のみ試みる
    }
    const id = randomUUID();
    await this.facRef(uid).collection('exports').doc(id).set({
      id,
      month,
      kind: fileName,
      storagePath,
      createdAt: new Date().toISOString(),
    });
    return storagePath;
  }

  async getBillingDoc(uid: string): Promise<BillingDoc | null> {
    const snap = await this.facRef(uid).collection('billing').doc('status').get();
    return snap.exists ? (snap.data() as BillingDoc) : null;
  }

  async saveBillingDoc(uid: string, doc: BillingDoc): Promise<void> {
    await this.facRef(uid).collection('billing').doc('status').set(stripUndefined(doc));
  }

  async getExemptUids(): Promise<Set<string>> {
    const snap = await this.db.collection('config').doc('billing').get();
    if (!snap.exists) return new Set<string>();
    const raw = snap.data() as { exemptUids?: unknown } | undefined;
    const out = new Set<string>();
    if (Array.isArray(raw?.exemptUids)) {
      for (const item of raw.exemptUids) {
        if (typeof item === 'string' && item.trim()) out.add(item.trim());
      }
    }
    return out;
  }

  async findUidByStripeCustomerId(customerId: string): Promise<string | null> {
    if (!customerId) return null;
    const snap = await this.db
      .collectionGroup('billing')
      .where('stripeCustomerId', '==', customerId)
      .limit(1)
      .get();
    if (snap.empty) return null;
    return snap.docs[0]!.ref.parent.parent?.id ?? null;
  }

  async listTrialingBillingDocs(): Promise<BillingDoc[]> {
    const snap = await this.db.collectionGroup('billing').where('status', '==', 'trialing').get();
    return snap.docs.map((d) => d.data() as BillingDoc);
  }

  async recordBillingMailLog(
    uid: string,
    milestone: ReminderMilestone,
    entry: BillingMailLogEntry,
  ): Promise<void> {
    await this.db
      .collection('billing_mail_logs')
      .doc(`${uid}_${milestone}`)
      .set(stripUndefined(entry));
  }

  async claimWebhookEvent(eventId: string, type: string): Promise<'process' | 'duplicate'> {
    const ref = this.db.collection('stripe_webhook_events').doc(eventId);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const st = snap.exists ? snap.data()?.status : null;
      if (st === 'processed' || st === 'ignored') {
        return 'duplicate' as const;
      }
      tx.set(ref, { id: eventId, type, status: 'processing', startedAt: Date.now() });
      return 'process' as const;
    });
  }

  async finishWebhookEvent(
    eventId: string,
    type: string,
    status: 'processed' | 'ignored' | 'error',
    detail?: string,
  ): Promise<void> {
    await this.db
      .collection('stripe_webhook_events')
      .doc(eventId)
      .set(stripUndefined({ id: eventId, type, status, detail, finishedAt: Date.now() }));
  }
}
