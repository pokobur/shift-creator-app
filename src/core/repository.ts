// 永続化層を抽象化するリポジトリ定義（本番 Firestore / テスト用インメモリで共通利用）

import { createHash } from 'node:crypto';
import type {
  ActualCell,
  FacilitySettings,
  LeaveGrant,
  LeaveUsage,
  MonthSchedule,
  ShiftType,
  Staff,
  StaffRequest,
} from '../domain/types.ts';
import type { BillingDoc, ReminderMilestone } from '../domain/billing.ts';

export interface BillingMailLogEntry {
  uid: string;
  email: string;
  milestone: ReminderMilestone;
  status: 'sent' | 'skipped' | 'failed';
  reason?: string;
  errorMessage?: string;
  subject: string;
  trialEndsAt: number;
  at: number;
}

export interface FacilityMailConfig {
  resendApiKey: string;
  fromEmail: string;
  appPublicUrl: string;
  updatedAt: string;
}

export interface FacilityData {
  facilityName: string;
  settings: FacilitySettings;
  shiftTypes: ShiftType[];
  staff: Staff[];
  months: MonthSchedule[];
  requests: StaffRequest[];
  actuals: ActualCell[];
  leaveGrants: LeaveGrant[];
  leaveUsages: LeaveUsage[];
  contractStatus?: 'trial' | 'active' | 'cancelled';
}

export interface FacilityRepository {
  loadFacility(uid: string): Promise<FacilityData>;
  saveFacility(uid: string, data: FacilityData): Promise<void>;
  getMailConfig(uid: string): Promise<FacilityMailConfig | null>;
  saveMailConfig(uid: string, cfg: FacilityMailConfig): Promise<void>;
  resolveLinkToken(token: string): Promise<{ uid: string; staffId: string } | null>;
  syncLinkTokens(uid: string, staff: Staff[]): Promise<void>;
  saveExportArtifact?(
    uid: string,
    month: string,
    fileName: string,
    contentType: string,
    buf: Buffer,
  ): Promise<string | null>;
  getBillingDoc(uid: string): Promise<BillingDoc | null>;
  saveBillingDoc(uid: string, doc: BillingDoc): Promise<void>;
  getExemptUids(): Promise<Set<string>>;
  findUidByStripeCustomerId(customerId: string): Promise<string | null>;
  listTrialingBillingDocs(): Promise<BillingDoc[]>;
  recordBillingMailLog(
    uid: string,
    milestone: ReminderMilestone,
    entry: BillingMailLogEntry,
  ): Promise<void>;
  claimWebhookEvent(eventId: string, type: string): Promise<'process' | 'duplicate'>;
  finishWebhookEvent(
    eventId: string,
    type: string,
    status: 'processed' | 'ignored' | 'error',
    detail?: string,
  ): Promise<void>;
}

export function defaultFacilitySettings(): FacilitySettings {
  return {
    patternMode: 'weekdayHours',
    maxConsecutiveWorkDays: 5,
    breakTiers: [
      { overMinutes: 360, breakMinutes: 45 },
      { overMinutes: 480, breakMinutes: 60 },
    ],
    requiredStaffing: {},
    timeSlots: [{ label: '午前', start: '09:00', end: '12:00' }],
    useGroups: false,
    groups: [],
    groupRequiredStaffing: {},
    closeOnSundays: true,
  };
}

export function emptyFacilityData(): FacilityData {
  return {
    facilityName: '',
    settings: defaultFacilitySettings(),
    shiftTypes: [],
    staff: [],
    months: [],
    requests: [],
    actuals: [],
    leaveGrants: [],
    leaveUsages: [],
    contractStatus: 'trial',
  };
}

export function hashLinkToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** テスト・検証用の多施設対応インメモリリポジトリ */
export class MemoryMultiFacilityRepo implements FacilityRepository {
  private facilities = new Map<string, FacilityData>();
  private mailConfigs = new Map<string, FacilityMailConfig>();
  private tokenIndex = new Map<string, { uid: string; staffId: string; enabled: boolean }>();
  private billingDocs = new Map<string, BillingDoc>();
  exemptUids = new Set<string>();
  billingMailLogs = new Map<string, BillingMailLogEntry>();
  webhookEvents = new Map<string, { id: string; type: string; status: string; detail?: string }>();
  artifacts = new Map<string, { contentType: string; buf: Buffer }>();

  async loadFacility(uid: string): Promise<FacilityData> {
    const existing = this.facilities.get(uid);
    if (existing) return structuredClone(existing);
    const fresh = emptyFacilityData();
    this.facilities.set(uid, structuredClone(fresh));
    return fresh;
  }

  async saveFacility(uid: string, data: FacilityData): Promise<void> {
    this.facilities.set(uid, structuredClone(data));
  }

  async getMailConfig(uid: string): Promise<FacilityMailConfig | null> {
    const cfg = this.mailConfigs.get(uid);
    return cfg ? structuredClone(cfg) : null;
  }

  async saveMailConfig(uid: string, cfg: FacilityMailConfig): Promise<void> {
    this.mailConfigs.set(uid, structuredClone(cfg));
  }

  async resolveLinkToken(token: string): Promise<{ uid: string; staffId: string } | null> {
    if (!token) return null;
    const hit = this.tokenIndex.get(hashLinkToken(token));
    if (!hit || !hit.enabled) return null;
    return { uid: hit.uid, staffId: hit.staffId };
  }

  async syncLinkTokens(uid: string, staff: Staff[]): Promise<void> {
    for (const [k, v] of this.tokenIndex.entries()) {
      if (v.uid === uid) this.tokenIndex.delete(k);
    }
    for (const s of staff) {
      if (s.linkToken) {
        this.tokenIndex.set(hashLinkToken(s.linkToken), {
          uid,
          staffId: s.id,
          enabled: s.linkEnabled,
        });
      }
    }
  }

  async saveExportArtifact(
    uid: string,
    month: string,
    fileName: string,
    contentType: string,
    buf: Buffer,
  ): Promise<string | null> {
    const path = `facilities/${uid}/exports/${month}/${fileName}`;
    this.artifacts.set(path, { contentType, buf });
    return path;
  }

  async getBillingDoc(uid: string): Promise<BillingDoc | null> {
    const doc = this.billingDocs.get(uid);
    return doc ? structuredClone(doc) : null;
  }

  async saveBillingDoc(uid: string, doc: BillingDoc): Promise<void> {
    this.billingDocs.set(uid, structuredClone(doc));
  }

  async getExemptUids(): Promise<Set<string>> {
    return new Set(this.exemptUids);
  }

  async findUidByStripeCustomerId(customerId: string): Promise<string | null> {
    for (const [uid, doc] of this.billingDocs.entries()) {
      if (doc.stripeCustomerId === customerId) return uid;
    }
    return null;
  }

  async listTrialingBillingDocs(): Promise<BillingDoc[]> {
    const out: BillingDoc[] = [];
    for (const doc of this.billingDocs.values()) {
      if (doc.status === 'trialing') out.push(structuredClone(doc));
    }
    return out;
  }

  async recordBillingMailLog(
    uid: string,
    milestone: ReminderMilestone,
    entry: BillingMailLogEntry,
  ): Promise<void> {
    this.billingMailLogs.set(`${uid}_${milestone}`, structuredClone(entry));
  }

  async claimWebhookEvent(eventId: string, type: string): Promise<'process' | 'duplicate'> {
    const existing = this.webhookEvents.get(eventId);
    if (existing && (existing.status === 'processed' || existing.status === 'ignored')) {
      return 'duplicate';
    }
    this.webhookEvents.set(eventId, { id: eventId, type, status: 'processing' });
    return 'process';
  }

  async finishWebhookEvent(
    eventId: string,
    type: string,
    status: 'processed' | 'ignored' | 'error',
    detail?: string,
  ): Promise<void> {
    this.webhookEvents.set(eventId, { id: eventId, type, status, ...(detail ? { detail } : {}) });
  }
}
