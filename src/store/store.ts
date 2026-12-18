// 土台用のデータ保持。1施設分の状態をJSONファイルに保存する。
// 本番構成（Firestore等）への引き継ぎ時に置き換える前提の、最小の永続化層。
// 状態の形はドメイン型（src/domain/types.ts）に一致させ、移行しやすく保つ。

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID, randomBytes } from 'node:crypto';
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

export interface AppState {
  facilityName: string;
  // 土台段階の簡易認証パスワード（平文で持たないよう注意: ここは開発用デフォルトのみ。
  // 本番移行時に Firebase Auth 等へ置き換える。UD-02）
  adminPassword: string;
  settings: FacilitySettings;
  shiftTypes: ShiftType[];
  staff: Staff[];
  months: MonthSchedule[];
  requests: StaffRequest[];
  actuals: ActualCell[];
  leaveGrants: LeaveGrant[];
  leaveUsages: LeaveUsage[];
  // メール送信スタブの記録（UD-03: 送信方式は未決定。実際に送らず「送ったことになる内容」を記録する）
  mailLog: { to: string; subject: string; body: string; at: string }[];
}

export function defaultSettings(): FacilitySettings {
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

export function emptyState(): AppState {
  return {
    facilityName: '',
    adminPassword: 'admin',
    settings: defaultSettings(),
    shiftTypes: [],
    staff: [],
    months: [],
    requests: [],
    actuals: [],
    leaveGrants: [],
    leaveUsages: [],
    mailLog: [],
  };
}

export class Store {
  state: AppState;
  private filePath: string;
  constructor(filePath: string) {
    this.filePath = filePath;
    if (existsSync(filePath)) {
      this.state = { ...emptyState(), ...JSON.parse(readFileSync(filePath, 'utf-8')) };
    } else {
      this.state = emptyState();
      this.save();
    }
  }
  save(): void {
    writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), 'utf-8');
  }
  newId(): string {
    return randomUUID();
  }
  newToken(): string {
    return randomBytes(24).toString('base64url');
  }
  month(month: string): MonthSchedule | undefined {
    return this.state.months.find((m) => m.month === month);
  }
  ensureMonth(month: string): MonthSchedule {
    let m = this.month(month);
    if (!m) {
      m = { month, status: 'collecting', requestStartDate: null, requestDeadline: null, cells: [], confirmedAt: null };
      this.state.months.push(m);
    }
    return m;
  }
  staffById(id: string): Staff | undefined {
    return this.state.staff.find((s) => s.id === id);
  }
  staffByToken(token: string): Staff | undefined {
    return this.state.staff.find((s) => s.linkToken === token && s.linkEnabled);
  }
  logMail(to: string, subject: string, body: string): void {
    this.state.mailLog.push({ to, subject, body, at: new Date().toISOString() });
  }
}
