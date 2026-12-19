// ストレージ非依存の共通業務サービス（Firebase Cloud Functions / テスト共通利用）
// 土台サーバー（src/server/server.ts）と同一の業務ロジック・計算ルールを uid スコープで提供する。

import { randomBytes, randomUUID } from 'node:crypto';
import type {
  ActualCell,
  EmploymentType,
  FacilitySettings,
  MailSendResult,
  MonthSchedule,
  ScheduleCell,
  ShiftType,
  Staff,
  StaffRequest,
} from '../domain/types.ts';
import {
  dayWithWeekday,
  effectiveClosedDates,
  filterRequestDaysForClosed,
  formatStaffDisplayName,
  monthDates,
  normalizeDateInput,
  sortStaffForDisplay,
  todayJst,
  toMinutes,
} from '../domain/dates.ts';
import { generateDraft, checkUnmet } from '../domain/generate.ts';
import { makeGrant, grantBalances, remainingDays, formatRemainingLeave } from '../domain/leave.ts';
import { summarizeStaff, summarizeDraft, dailyHeadcount } from '../domain/aggregate.ts';
import { makeXlsx, type CellValue } from '../server/xlsx.ts';
import { makeSchedulePdf, makeSummaryPdf } from '../server/pdf.ts';
import type { FacilityData, FacilityRepository } from './repository.ts';
import type { Mailer } from './mailer.ts';
import { HttpError } from './errors.ts';
import { BillingService } from './billingService.ts';

export { HttpError };

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class AppService {
  private repo: FacilityRepository;
  private mailer: Mailer;
  billing: BillingService;

  constructor(repo: FacilityRepository, mailer: Mailer) {
    this.repo = repo;
    this.mailer = mailer;
    this.billing = new BillingService(repo, mailer);
  }

  // ---- 課金・バックアップ（停止中も利用可能） ----
  async getBillingStatus(uid: string, emailHint?: string) {
    const { summary } = await this.billing.ensureBilling(uid, emailHint);
    return summary;
  }

  async exportBackup(uid: string) {
    await this.billing.ensureBilling(uid);
    const data = await this.repo.loadFacility(uid);
    return {
      app: 'shift-creator-app',
      exportedAt: new Date().toISOString(),
      facilityName: data.facilityName,
      settings: data.settings,
      shiftTypes: data.shiftTypes,
      staff: data.staff,
      months: data.months,
      requests: data.requests,
      actuals: data.actuals,
      leaveGrants: data.leaveGrants,
      leaveUsages: data.leaveUsages,
    };
  }

  private ensureMonth(data: FacilityData, month: string): MonthSchedule {
    let m = data.months.find((x) => x.month === month);
    if (!m) {
      m = {
        month,
        status: 'collecting',
        requestStartDate: null,
        requestDeadline: null,
        cells: [],
        confirmedAt: null,
      };
      data.months.push(m);
    }
    return m;
  }

  private closeOnSundaysFor(data: FacilityData, m: MonthSchedule | undefined): boolean {
    if (m && (m.status === 'confirmed' || m.status === 'aggregated') && m.settingsSnapshot?.closeOnSundays !== undefined) {
      return Boolean(m.settingsSnapshot.closeOnSundays);
    }
    return Boolean(data.settings.closeOnSundays);
  }

  private effectiveClosedFor(data: FacilityData, month: string): string[] {
    const m = data.months.find((x) => x.month === month);
    return effectiveClosedDates(month, m?.closedDates, this.closeOnSundaysFor(data, m));
  }

  private genInput(data: FacilityData, month: string) {
    const m = data.months.find((x) => x.month === month);
    const closeOnSundays = this.closeOnSundaysFor(data, m);
    return {
      month,
      staff: data.staff,
      requests: data.requests.filter((r) => r.month === month),
      settings: data.settings.closeOnSundays === closeOnSundays ? data.settings : { ...data.settings, closeOnSundays },
      shiftTypes: data.shiftTypes,
      closedDates: m?.closedDates ?? [],
    };
  }

  private summarySettingsFor(data: FacilityData, m: MonthSchedule | undefined): FacilitySettings {
    if (m && m.status === 'aggregated' && m.settingsSnapshot) {
      return {
        ...data.settings,
        patternMode: m.settingsSnapshot.patternMode,
        breakTiers: m.settingsSnapshot.breakTiers,
      };
    }
    return data.settings;
  }

  private shiftTypesFor(data: FacilityData, m: MonthSchedule | undefined): ShiftType[] {
    return m?.settingsSnapshot?.shiftTypes ?? data.shiftTypes;
  }

  private staffForMonth(data: FacilityData, month: string): Staff[] {
    const m = data.months.find((x) => x.month === month);
    const monthActuals = data.actuals.filter((a) => a.date.startsWith(month));
    const idSet = new Set<string>();
    if (m) for (const c of m.cells) idSet.add(c.staffId);
    for (const a of monthActuals) idSet.add(a.staffId);
    const existingMap = new Map(data.staff.map((s) => [s.id, s]));
    if (m && (m.status === 'confirmed' || m.status === 'aggregated') && idSet.size > 0) {
      const result: Staff[] = [];
      for (const s of data.staff) {
        if (idSet.has(s.id)) result.push(s);
      }
      for (const id of idSet) {
        if (!existingMap.has(id)) {
          result.push({
            id,
            name: m.staffNameMap?.[id] ?? '削除済み職員',
            email: '',
            active: false,
            employmentType: m.staffEmploymentTypeMap?.[id] ?? 'fulltime',
            isHelp: m.staffIsHelpMap?.[id] ?? false,
            displayOrder: m.staffDisplayOrderMap?.[id] ?? null,
            weekdayHours: {},
            defaultShiftTypeId: null,
            publicHolidayTarget: 0,
            prescribedHoursPerDay: 8,
            linkToken: '',
            linkEnabled: false,
          });
        }
      }
      return sortStaffForDisplay(result);
    }
    return sortStaffForDisplay(data.staff.filter((s) => s.active || idSet.has(s.id)));
  }

  private editedActualsFor(data: FacilityData, month: string) {
    const staffMap = new Map(data.staff.map((s) => [s.id, s.name]));
    return data.actuals
      .filter((a) => a.date.startsWith(month) && a.manuallyEdited)
      .sort((a, b) => a.date.localeCompare(b.date) || a.staffId.localeCompare(b.staffId))
      .map((a) => ({ staffId: a.staffId, staffName: staffMap.get(a.staffId) ?? a.staffId, date: a.date }));
  }

  private syncScheduleLeaveUsages(data: FacilityData, month: string) {
    const m = data.months.find((x) => x.month === month);
    if (!m) return;
    const editedKeys = new Set(
      data.actuals.filter((a) => a.date.startsWith(month) && a.manuallyEdited).map((a) => `${a.staffId}|${a.date}`),
    );
    for (const cell of m.cells) {
      if (editedKeys.has(`${cell.staffId}|${cell.date}`)) continue;
      const isLeave =
        cell.kind === 'leave' || (cell.kind === 'work' && (cell.leaveUnit === 'half' || cell.leaveUnit === 'hours'));
      const id = `schedule:${month}:${cell.staffId}:${cell.date}`;
      const existing = data.leaveUsages.find((u) => u.id === id);
      if (isLeave) {
        const unit = cell.leaveUnit ?? 'full';
        const hours = unit === 'hours' ? (cell.leaveHours ?? null) : null;
        for (const u of data.leaveUsages) {
          if (u.staffId === cell.staffId && u.date === cell.date && u.source === 'actual' && !u.cancelled) {
            u.cancelled = true;
          }
        }
        if (existing) {
          existing.unit = unit;
          existing.hours = hours;
          existing.cancelled = false;
        } else {
          data.leaveUsages.push({
            id,
            staffId: cell.staffId,
            date: cell.date,
            unit,
            hours,
            source: 'schedule',
            cancelled: false,
          });
        }
      } else {
        for (const u of data.leaveUsages) {
          if (u.staffId === cell.staffId && u.date === cell.date && u.source !== 'manual' && !u.cancelled) {
            u.cancelled = true;
          }
        }
      }
    }
  }

  private syncActualLeaveUsage(data: FacilityData, a: ActualCell) {
    const isLeave = a.kind === 'leave' || (a.kind === 'work' && (a.leaveUnit === 'half' || a.leaveUnit === 'hours'));
    const unit = a.leaveUnit ?? 'full';
    const hours = unit === 'hours' ? (a.leaveHours ?? null) : null;
    const activeAuto = data.leaveUsages.filter(
      (u) => u.staffId === a.staffId && u.date === a.date && !u.cancelled && u.source !== 'manual',
    );
    if (isLeave && activeAuto.length === 1 && activeAuto[0].unit === unit && (activeAuto[0].hours ?? null) === hours) {
      return;
    }
    for (const u of activeAuto) u.cancelled = true;
    if (isLeave) {
      data.leaveUsages.push({
        id: `actual:${a.staffId}:${a.date}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
        staffId: a.staffId,
        date: a.date,
        unit,
        hours,
        source: 'actual',
        cancelled: false,
      });
    }
  }

  private async sendMonthMails(
    uid: string,
    data: FacilityData,
    m: MonthSchedule,
    kind: 'open' | 'confirm',
    apiBaseUrl?: string,
  ): Promise<{ recipients: string[]; failed: MailSendResult[]; results: MailSendResult[] }> {
    const cfg = await this.repo.getMailConfig(uid);
    const targets = data.staff.filter((x) => x.active && x.linkEnabled);
    const results: MailSendResult[] = [];
    const recipients: string[] = [];
    const failed: MailSendResult[] = [];

    if (!cfg || !cfg.resendApiKey || !cfg.fromEmail) {
      for (const s of targets) {
        const item: MailSendResult = {
          staffId: s.id,
          name: s.name,
          email: s.email ?? '',
          ok: false,
          error: 'メール送信設定（Resend APIキー・送信元アドレス）が未登録です。設定画面から登録してください。',
        };
        results.push(item);
        failed.push(item);
      }
      m.mailResults = [...(m.mailResults ?? []), { kind, at: new Date().toISOString(), results }];
      return { recipients, failed, results };
    }

    const basePublic = (cfg.appPublicUrl || '').replace(/\/$/, '');
    const apiQuery = apiBaseUrl ? `&api=${encodeURIComponent(apiBaseUrl.replace(/\/$/, ''))}` : '';

    for (const s of targets) {
      const email = (s.email ?? '').trim();
      if (!email || !email.includes('@')) {
        const item: MailSendResult = {
          staffId: s.id,
          name: s.name,
          email,
          ok: false,
          error: 'メールアドレスが未設定または形式が不正です',
        };
        results.push(item);
        failed.push(item);
        continue;
      }
      const linkUrl = `${basePublic}/staff.html?t=${s.linkToken}${apiQuery}`;
      const subject = kind === 'open' ? `${m.month}のシフト希望のお願い` : `${m.month}の体制表が確定しました`;
      const periodLine = m.requestStartDate
        ? `募集開始: ${m.requestStartDate}\n締切: ${m.requestDeadline ?? '未設定'}`
        : `締切: ${m.requestDeadline ?? '未設定'}`;
      const text =
        kind === 'open'
          ? `${s.name}さん\n希望の入力はこちら: ${linkUrl}\n${periodLine}`
          : `${s.name}さん\n確定シフトの確認はこちら: ${linkUrl}`;

      const outcome = await this.mailer.send({
        apiKey: cfg.resendApiKey,
        from: cfg.fromEmail,
        to: email,
        subject,
        text,
      });
      if (outcome.ok) {
        const item: MailSendResult = { staffId: s.id, name: s.name, email, ok: true };
        results.push(item);
        recipients.push(email);
      } else {
        const item: MailSendResult = { staffId: s.id, name: s.name, email, ok: false, error: outcome.error };
        results.push(item);
        failed.push(item);
      }
    }

    m.mailResults = [...(m.mailResults ?? []), { kind, at: new Date().toISOString(), results }];
    return { recipients, failed, results };
  }

  // ---- 設定・メール設定 ----
  async getSettings(uid: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    return { facilityName: data.facilityName, settings: data.settings, shiftTypes: data.shiftTypes };
  }

  async putSettings(uid: string, body: any) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    if (body.facilityName !== undefined) data.facilityName = body.facilityName;
    if (body.settings) data.settings = body.settings;
    if (body.shiftTypes) data.shiftTypes = body.shiftTypes;
    await this.repo.saveFacility(uid, data);
    return { ok: true };
  }

  async getMailConfig(uid: string) {
    await this.billing.requireActiveBilling(uid);
    const cfg = await this.repo.getMailConfig(uid);
    return {
      configured: Boolean(cfg?.resendApiKey && cfg?.fromEmail),
      keyHint: cfg?.resendApiKey ? `****${cfg.resendApiKey.slice(-4)}` : '',
      fromEmail: cfg?.fromEmail ?? '',
      appPublicUrl: cfg?.appPublicUrl ?? '',
    };
  }

  async putMailConfig(uid: string, body: { resendApiKey?: string; fromEmail?: string; appPublicUrl?: string }) {
    await this.billing.requireActiveBilling(uid);
    const existing = await this.repo.getMailConfig(uid);
    const resendApiKey = body.resendApiKey !== undefined && body.resendApiKey !== '' ? body.resendApiKey.trim() : existing?.resendApiKey ?? '';
    const fromEmail = body.fromEmail !== undefined ? body.fromEmail.trim() : existing?.fromEmail ?? '';
    const appPublicUrl = body.appPublicUrl !== undefined ? body.appPublicUrl.trim().replace(/\/$/, '') : existing?.appPublicUrl ?? '';
    await this.repo.saveMailConfig(uid, {
      resendApiKey,
      fromEmail,
      appPublicUrl,
      updatedAt: new Date().toISOString(),
    });
    return this.getMailConfig(uid);
  }

  // ---- 職員管理 ----
  async listStaff(uid: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    return sortStaffForDisplay(data.staff);
  }

  private parseEmploymentType(raw: unknown, defaultValue?: EmploymentType): EmploymentType | undefined {
    if (raw === undefined || raw === null || raw === '') return defaultValue;
    if (raw === 'fulltime' || raw === 'parttime') return raw;
    throw new HttpError(400, '雇用区分は fulltime（常勤）または parttime（非常勤）を指定してください');
  }

  private parseWeeklyWorkDaysTarget(raw: unknown): number | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null || raw === '') return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 7) {
      throw new HttpError(400, '週あたり勤務日数の目安は 1〜7 の整数で入力してください');
    }
    return n;
  }

  private parseDisplayOrder(raw: unknown): number | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null || raw === '') return null;
    const n = Number(raw);
    if (!Number.isFinite(n)) {
      throw new HttpError(400, '表示順は数値で入力してください');
    }
    return n;
  }

  async createStaff(uid: string, body: any) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const employmentType = this.parseEmploymentType(body.employmentType, 'fulltime')!;
    const isHelp = Boolean(body.isHelp);
    const displayOrder = this.parseDisplayOrder(body.displayOrder);
    const weeklyTarget = this.parseWeeklyWorkDaysTarget(body.weeklyWorkDaysTarget);
    const staff: Staff = {
      id: randomUUID(),
      name: body.name,
      email: body.email,
      active: true,
      employmentType,
      isHelp,
      ...(displayOrder !== undefined ? { displayOrder } : {}),
      weekdayHours: body.weekdayHours ?? {},
      defaultShiftTypeId: body.defaultShiftTypeId ?? null,
      ...(body.weekdayShiftTypeIds !== undefined ? { weekdayShiftTypeIds: body.weekdayShiftTypeIds } : {}),
      ...(body.groupId !== undefined ? { groupId: body.groupId } : {}),
      publicHolidayTarget: employmentType === 'parttime' || isHelp ? 0 : (body.publicHolidayTarget ?? 0),
      ...(weeklyTarget !== undefined ? { weeklyWorkDaysTarget: weeklyTarget } : {}),
      prescribedHoursPerDay: body.prescribedHoursPerDay ?? 8,
      linkToken: randomBytes(24).toString('base64url'),
      linkEnabled: true,
      linkIssuedAt: new Date().toISOString(),
      linkDisabledAt: null,
    };
    data.staff.push(staff);
    await this.repo.saveFacility(uid, data);
    await this.repo.syncLinkTokens(uid, data.staff);
    return staff;
  }

  async updateStaff(uid: string, staffId: string, body: any) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const staff = data.staff.find((s) => s.id === staffId);
    if (!staff) throw new HttpError(404, '職員が見つかりません');
    const employmentType = this.parseEmploymentType(body.employmentType);
    const displayOrder = this.parseDisplayOrder(body.displayOrder);
    const weeklyTarget = this.parseWeeklyWorkDaysTarget(body.weeklyWorkDaysTarget);
    const patch = { ...body };
    if (weeklyTarget !== undefined) patch.weeklyWorkDaysTarget = weeklyTarget;
    if (employmentType !== undefined) patch.employmentType = employmentType;
    if (displayOrder !== undefined) patch.displayOrder = displayOrder;
    if (body.isHelp !== undefined) patch.isHelp = Boolean(body.isHelp);
    const nextEmployment = patch.employmentType ?? staff.employmentType ?? 'fulltime';
    const nextIsHelp = patch.isHelp ?? Boolean(staff.isHelp);
    if (nextEmployment === 'parttime' || nextIsHelp) patch.publicHolidayTarget = 0;
    Object.assign(staff, patch, { id: staff.id, linkToken: staff.linkToken });
    await this.repo.saveFacility(uid, data);
    await this.repo.syncLinkTokens(uid, data.staff);
    return staff;
  }

  async reorderStaff(uid: string, body: any) {
    await this.billing.requireActiveBilling(uid);
    if (!Array.isArray(body?.orderedIds) || !body.orderedIds.every((id: unknown) => typeof id === 'string')) {
      throw new HttpError(400, 'orderedIds は職員IDの配列で指定してください');
    }
    const data = await this.repo.loadFacility(uid);
    const byId = new Map(data.staff.map((s) => [s.id, s]));
    body.orderedIds.forEach((id: string, idx: number) => {
      const st = byId.get(id);
      if (st) st.displayOrder = idx + 1;
    });
    await this.repo.saveFacility(uid, data);
    return sortStaffForDisplay(data.staff);
  }

  async deleteStaffPreview(uid: string, staffId: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const staff = data.staff.find((s) => s.id === staffId);
    if (!staff) throw new HttpError(404, '職員が見つかりません');
    const confirmedMonths = data.months
      .filter(
        (m) =>
          (m.status === 'confirmed' || m.status === 'aggregated') &&
          (m.cells.some((c) => c.staffId === staff.id) ||
            data.actuals.some((a) => a.date.startsWith(m.month) && a.staffId === staff.id)),
      )
      .map((m) => m.month)
      .sort();
    return { staffId: staff.id, name: staff.name, confirmedMonths };
  }

  async deleteStaff(uid: string, staffId: string, pastNames: 'keep' | 'anonymize' = 'anonymize') {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const staff = data.staff.find((s) => s.id === staffId);
    if (!staff) throw new HttpError(404, '職員が見つかりません');
    for (const m of data.months) {
      if (m.status === 'confirmed' || m.status === 'aggregated') {
        const inMonth =
          m.cells.some((c) => c.staffId === staff.id) ||
          data.actuals.some((a) => a.date.startsWith(m.month) && a.staffId === staff.id);
        if (inMonth) {
          m.staffNameMap = {
            ...(m.staffNameMap ?? {}),
            [staff.id]: pastNames === 'keep' ? staff.name : '削除済み職員',
          };
          m.staffEmploymentTypeMap = {
            ...(m.staffEmploymentTypeMap ?? {}),
            [staff.id]: staff.employmentType ?? 'fulltime',
          };
          m.staffIsHelpMap = {
            ...(m.staffIsHelpMap ?? {}),
            [staff.id]: Boolean(staff.isHelp),
          };
          m.staffDisplayOrderMap = {
            ...(m.staffDisplayOrderMap ?? {}),
            [staff.id]: staff.displayOrder ?? null,
          };
        }
      } else {
        m.cells = m.cells.filter((c) => c.staffId !== staff.id);
        data.actuals = data.actuals.filter((a) => !(a.staffId === staff.id && a.date.startsWith(m.month)));
      }
    }
    data.requests = data.requests.filter((r) => r.staffId !== staff.id);
    data.leaveGrants = data.leaveGrants.filter((g) => g.staffId !== staff.id);
    data.leaveUsages = data.leaveUsages.filter((u) => u.staffId !== staff.id);
    data.staff = data.staff.filter((s) => s.id !== staff.id);
    await this.repo.saveFacility(uid, data);
    await this.repo.syncLinkTokens(uid, data.staff);
    return { ok: true, pastNames };
  }

  async disableLink(uid: string, staffId: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const staff = data.staff.find((s) => s.id === staffId);
    if (!staff) throw new HttpError(404, '職員が見つかりません');
    staff.linkEnabled = false;
    staff.linkDisabledAt = new Date().toISOString();
    await this.repo.saveFacility(uid, data);
    await this.repo.syncLinkTokens(uid, data.staff);
    return staff;
  }

  async reissueLink(uid: string, staffId: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const staff = data.staff.find((s) => s.id === staffId);
    if (!staff) throw new HttpError(404, '職員が見つかりません');
    staff.linkToken = randomBytes(24).toString('base64url');
    staff.linkEnabled = true;
    staff.linkIssuedAt = new Date().toISOString();
    staff.linkDisabledAt = null;
    await this.repo.saveFacility(uid, data);
    await this.repo.syncLinkTokens(uid, data.staff);
    return staff;
  }

  // ---- 有給 ----
  async getStaffLeave(uid: string, staffId: string, asOf?: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const staff = data.staff.find((s) => s.id === staffId);
    if (!staff) throw new HttpError(404, '職員が見つかりません');
    const date = asOf ?? todayJst();
    const rem = remainingDays(data.leaveGrants, data.leaveUsages, staff, date);
    const fmt = formatRemainingLeave(rem, staff.prescribedHoursPerDay);
    return {
      remainingDays: rem,
      remainingText: fmt.text,
      prescribedHoursPerDay: staff.prescribedHoursPerDay,
      balances: grantBalances(data.leaveGrants, data.leaveUsages, staff, date),
      usages: data.leaveUsages.filter((u) => u.staffId === staff.id),
    };
  }

  async addLeaveGrant(uid: string, body: { staffId: string; grantedOn: string; days: number }) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const grant = makeGrant(randomUUID(), body.staffId, body.grantedOn, body.days);
    data.leaveGrants.push(grant);
    await this.repo.saveFacility(uid, data);
    return grant;
  }

  async addLeaveUsage(uid: string, body: { staffId: string; date: string; unit?: 'full' | 'half' | 'hours'; hours?: number | null }) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const usage = {
      id: randomUUID(),
      staffId: body.staffId,
      date: body.date,
      unit: body.unit ?? ('full' as const),
      hours: body.hours ?? null,
      source: 'manual' as const,
      cancelled: false,
    };
    data.leaveUsages.push(usage);
    await this.repo.saveFacility(uid, data);
    return usage;
  }

  // ---- 月・シフト ----
  async listMonths(uid: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    return [...data.months].sort((a, b) => a.month.localeCompare(b.month));
  }

  private parseOptionalDate(raw: unknown, label: string): string | null | undefined {
    if (raw === undefined) return undefined;
    if (raw === null) return null;
    if (typeof raw !== 'string') {
      throw new HttpError(400, `${label}は YYYY-MM-DD 形式で入力してください`);
    }
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const normalized = normalizeDateInput(trimmed);
    if (!normalized) {
      throw new HttpError(400, `${label}は YYYY-MM-DD 形式で入力してください`);
    }
    return normalized;
  }

  private applyRequestDates(m: MonthSchedule, body: Record<string, unknown>) {
    const rawStart = body.startDate !== undefined ? body.startDate : body.requestStartDate;
    const rawDeadline = body.deadline !== undefined ? body.deadline : body.requestDeadline;
    const parsedStart = this.parseOptionalDate(rawStart, '募集開始日');
    const parsedDeadline = this.parseOptionalDate(rawDeadline, '募集締切日');
    if (parsedStart && parsedDeadline && parsedStart > parsedDeadline) {
      throw new HttpError(400, '募集締切日は募集開始日以降の日付を指定してください');
    }
    if (parsedStart !== undefined) m.requestStartDate = parsedStart;
    if (parsedDeadline !== undefined) m.requestDeadline = parsedDeadline;
  }

  async createMonth(
    uid: string,
    body: {
      month: string;
      startDate?: string | null;
      deadline?: string | null;
      requestStartDate?: string | null;
      requestDeadline?: string | null;
    },
  ) {
    await this.billing.requireActiveBilling(uid);
    if (typeof body.month !== 'string' || !/^\d{4}-\d{2}$/.test(body.month)) {
      throw new HttpError(400, '対象月は YYYY-MM 形式で入力してください');
    }
    const data = await this.repo.loadFacility(uid);
    const m = this.ensureMonth(data, body.month);
    this.applyRequestDates(m, body as unknown as Record<string, unknown>);
    await this.repo.saveFacility(uid, data);
    return m;
  }

  async getMonth(uid: string, month: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    const monthStaff = this.staffForMonth(data, month);
    const monthSettings = this.summarySettingsFor(data, m);
    return {
      ...m,
      effectiveClosedDates: this.effectiveClosedFor(data, month),
      closeOnSundays: this.closeOnSundaysFor(data, m),
      unmet: m.cells.length ? checkUnmet(m.cells, this.genInput(data, month)) : [],
      staffIds: monthStaff.map((s) => s.id),
      staffList: monthStaff.map((s) => ({
        id: s.id,
        name: s.name,
        active: s.active,
        employmentType: s.employmentType ?? 'fulltime',
        isHelp: Boolean(s.isHelp),
        displayOrder: s.displayOrder ?? null,
        groupId: s.groupId ?? null,
      })),
      draftSummary: m.cells.length ? monthStaff.map((s) => summarizeDraft(m.cells, s, month, monthSettings)) : [],
      patternMode: m.settingsSnapshot?.patternMode ?? data.settings.patternMode,
      shiftTypes: this.shiftTypesFor(data, m),
      editedActuals: this.editedActualsFor(data, month),
    };
  }

  async openMonth(
    uid: string,
    month: string,
    body: {
      startDate?: string | null;
      deadline?: string | null;
      requestStartDate?: string | null;
      requestDeadline?: string | null;
    },
    apiBaseUrl?: string,
  ) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status === 'confirmed' || m.status === 'aggregated') {
      throw new HttpError(409, '確定済みまたは集計済みの月は募集開始できません');
    }
    this.applyRequestDates(m, (body ?? {}) as unknown as Record<string, unknown>);
    m.status = 'collecting';
    const mail = await this.sendMonthMails(uid, data, m, 'open', apiBaseUrl);
    await this.repo.saveFacility(uid, data);
    return { ok: true, ...mail };
  }

  async reopenMonth(
    uid: string,
    month: string,
    body?: {
      startDate?: string | null;
      deadline?: string | null;
      requestStartDate?: string | null;
      requestDeadline?: string | null;
    },
  ) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status === 'confirmed' || m.status === 'aggregated') {
      throw new HttpError(409, '確定済みまたは集計済みの月は希望収集へ戻せません');
    }
    if (body) this.applyRequestDates(m, body as unknown as Record<string, unknown>);
    m.status = 'collecting';
    await this.repo.saveFacility(uid, data);
    return {
      ok: true,
      status: m.status,
      requestStartDate: m.requestStartDate ?? null,
      requestDeadline: m.requestDeadline,
    };
  }

  async updateMonthMeta(
    uid: string,
    month: string,
    body: {
      closedDates?: unknown;
      dayNotes?: unknown;
      dayDate?: unknown;
      note?: unknown;
      isClosed?: unknown;
    },
  ) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status === 'aggregated') {
      throw new HttpError(409, '集計済みの月は設定を変更できません');
    }
    const validSet = new Set(monthDates(month));

    if (body.dayDate !== undefined) {
      const dateStr = typeof body.dayDate === 'string' ? normalizeDateInput(body.dayDate) : null;
      if (!dateStr || !validSet.has(dateStr)) {
        throw new HttpError(400, '対象月の有効な日付（YYYY-MM-DD）を指定してください');
      }
      if (body.isClosed !== undefined) {
        if (m.status === 'confirmed') {
          throw new HttpError(409, '確定済みの月は休所日を変更できません。確定を取り消してから操作してください');
        }
        const nextClosed = new Set(m.closedDates ?? []);
        if (body.isClosed) nextClosed.add(dateStr);
        else nextClosed.delete(dateStr);
        m.closedDates = [...nextClosed].sort();
      }
      if (body.note !== undefined) {
        const nextNotes: Record<string, string> = { ...(m.dayNotes ?? {}) };
        const trimmed = typeof body.note === 'string' ? body.note.trim().slice(0, 120) : '';
        if (trimmed) nextNotes[dateStr] = trimmed;
        else delete nextNotes[dateStr];
        m.dayNotes = nextNotes;
      }
    }

    if (body.closedDates !== undefined) {
      if (m.status === 'confirmed') {
        throw new HttpError(409, '確定済みの月は休所日を変更できません。確定を取り消してから操作してください');
      }
      if (!Array.isArray(body.closedDates)) {
        throw new HttpError(400, 'closedDates は日付の配列で指定してください');
      }
      const nextClosed = new Set<string>();
      for (const raw of body.closedDates) {
        if (typeof raw !== 'string') throw new HttpError(400, '休所日の形式が不正です');
        const d = normalizeDateInput(raw);
        if (!d || !validSet.has(d)) throw new HttpError(400, `休所日 ${raw} は対象月の日付ではありません`);
        nextClosed.add(d);
      }
      m.closedDates = [...nextClosed].sort();
    }

    if (body.dayNotes !== undefined) {
      if (!body.dayNotes || typeof body.dayNotes !== 'object' || Array.isArray(body.dayNotes)) {
        throw new HttpError(400, 'dayNotes は日付ごとのオブジェクトで指定してください');
      }
      const nextNotes: Record<string, string> = {};
      for (const [k, v] of Object.entries(body.dayNotes as Record<string, unknown>)) {
        const d = normalizeDateInput(k);
        if (!d || !validSet.has(d)) continue;
        if (typeof v === 'string') {
          const trimmed = v.trim().slice(0, 120);
          if (trimmed) nextNotes[d] = trimmed;
        }
      }
      m.dayNotes = nextNotes;
    }

    await this.repo.saveFacility(uid, data);
    return {
      closedDates: m.closedDates ?? [],
      effectiveClosedDates: this.effectiveClosedFor(data, month),
      dayNotes: m.dayNotes ?? {},
      unmet: m.cells.length ? checkUnmet(m.cells, this.genInput(data, month)) : [],
    };
  }

  async updateStaffRequestByAdmin(uid: string, month: string, staffId: string, body: any) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status === 'confirmed' || m.status === 'aggregated') {
      throw new HttpError(409, '確定済みまたは集計済みの月の希望は編集できません');
    }
    const staff = data.staff.find((s) => s.id === staffId);
    if (!staff) throw new HttpError(404, '職員が見つかりません');
    const closedDates = this.effectiveClosedFor(data, month);
    const filteredDays = filterRequestDaysForClosed(
      month,
      (body?.days && typeof body.days === 'object' ? body.days : {}) as StaffRequest['days'],
      closedDates,
    );
    const existing = data.requests.find((r) => r.staffId === staffId && r.month === month);
    const record: StaffRequest = {
      staffId,
      month,
      days: filteredDays,
      note: typeof body?.note === 'string' ? body.note : '',
      submittedAt: new Date().toISOString(),
    };
    if (existing) Object.assign(existing, record);
    else data.requests.push(record);
    await this.repo.saveFacility(uid, data);
    return existing ?? record;
  }

  async getMonthRequests(uid: string, month: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    const closedDates = this.effectiveClosedFor(data, month);
    return sortStaffForDisplay(data.staff.filter((s) => s.active)).map((s) => {
      const r = data.requests.find((x) => x.staffId === s.id && x.month === month);
      const filteredReq = r ? { ...r, days: filterRequestDaysForClosed(month, r.days, closedDates) } : null;
      return {
        staffId: s.id,
        name: s.name,
        employmentType: s.employmentType ?? 'fulltime',
        isHelp: Boolean(s.isHelp),
        submitted: Boolean(r?.submittedAt),
        submittedAt: r?.submittedAt ?? null,
        request: filteredReq,
      };
    });
  }

  async generateMonth(uid: string, month: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status === 'confirmed' || m.status === 'aggregated') {
      throw new HttpError(409, '確定済みまたは集計済みの月は再生成できません。確定を取り消してから操作してください');
    }
    const { cells, unmet } = generateDraft(this.genInput(data, month));
    m.cells = cells;
    m.status = 'editing';
    await this.repo.saveFacility(uid, data);
    return { cells, unmet };
  }

  async updateCell(uid: string, month: string, staffId: string, date: string, body: any) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status === 'confirmed' || m.status === 'aggregated') {
      throw new HttpError(409, '確定済みまたは集計済みの予定は編集できません。確定を取り消してから操作してください');
    }
    let cell = m.cells.find((c) => c.staffId === staffId && c.date === date);
    if (!cell) {
      const staff = data.staff.find((s) => s.id === staffId);
      if (!staff || !date.startsWith(`${month}-`)) throw new HttpError(404, 'セルがありません');
      cell = { staffId, date, kind: 'off', start: null, end: null, shiftTypeId: null };
      m.cells.push(cell);
    }
    Object.assign(cell, body, { staffId: cell.staffId, date: cell.date });
    if (cell.kind !== 'work') {
      cell.start = null;
      cell.end = null;
      cell.shiftTypeId = null;
    }
    if (body.note !== undefined) {
      const trimmed = typeof body.note === 'string' ? body.note.trim().slice(0, 40) : '';
      if (trimmed) cell.note = trimmed;
      else delete cell.note;
    }
    if (
      (cell.kind !== 'leave' && cell.kind !== 'work') ||
      body.leaveUnit === null ||
      body.leaveUnit === '' ||
      (cell.kind === 'work' && body.leaveUnit === undefined && !cell.leaveUnit)
    ) {
      delete cell.leaveUnit;
      delete cell.leaveHours;
    } else if (cell.kind === 'work' && body.leaveUnit === undefined && body.kind !== undefined) {
      delete cell.leaveUnit;
      delete cell.leaveHours;
    }
    if (body.leaveHours === null || body.leaveHours === '' || cell.leaveUnit !== 'hours') {
      delete cell.leaveHours;
    }
    if (cell.kind === 'leave' && !cell.leaveUnit) cell.leaveUnit = 'full';
    await this.repo.saveFacility(uid, data);
    const monthStaff = this.staffForMonth(data, month);
    return {
      cell,
      unmet: checkUnmet(m.cells, this.genInput(data, month)),
      draftSummary: monthStaff.map((s) => summarizeDraft(m.cells, s, month, data.settings)),
    };
  }

  async bulkUpdateDayWork(
    uid: string,
    month: string,
    date: string,
    body: { start?: unknown; end?: unknown; shiftTypeId?: unknown; target?: unknown },
  ) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status === 'confirmed' || m.status === 'aggregated') {
      throw new HttpError(409, '確定済みまたは集計済みの予定は編集できません。確定を取り消してから操作してください');
    }
    const validDates = new Set(monthDates(month));
    if (!validDates.has(date)) {
      throw new HttpError(400, '対象月の有効な日付（YYYY-MM-DD）を指定してください');
    }
    const isTime = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim());
    if (!isTime(body?.start) || !isTime(body?.end) || toMinutes(body.start.trim()) >= toMinutes(body.end.trim())) {
      throw new HttpError(400, '開始時刻・終了時刻は HH:MM 形式で、開始 < 終了 を指定してください');
    }
    const start = body.start.trim();
    const end = body.end.trim();
    const target = body?.target ?? 'all';
    if (target !== 'all' && target !== 'fulltime' && target !== 'parttime') {
      throw new HttpError(400, '対象は all / fulltime / parttime のいずれかを指定してください');
    }
    const shiftTypeId = typeof body?.shiftTypeId === 'string' && body.shiftTypeId ? body.shiftTypeId : null;
    const staffMap = new Map(data.staff.map((s) => [s.id, s]));
    let updatedCount = 0;
    for (const cell of m.cells) {
      if (cell.date !== date || cell.kind !== 'work') continue;
      const st = staffMap.get(cell.staffId);
      if (!st) continue;
      if (target === 'fulltime' && (st.isHelp || (st.employmentType ?? 'fulltime') !== 'fulltime')) continue;
      if (target === 'parttime' && st.employmentType !== 'parttime') continue;
      cell.start = start;
      cell.end = end;
      cell.shiftTypeId = shiftTypeId;
      updatedCount += 1;
    }
    await this.repo.saveFacility(uid, data);
    const monthStaff = this.staffForMonth(data, month);
    return {
      updatedCount,
      cells: m.cells,
      unmet: checkUnmet(m.cells, this.genInput(data, month)),
      draftSummary: monthStaff.map((s) => summarizeDraft(m.cells, s, month, data.settings)),
    };
  }

  async confirmMonth(uid: string, month: string, apiBaseUrl?: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status === 'aggregated') {
      throw new HttpError(409, '集計済みの月は再確定できません');
    }
    m.status = 'confirmed';
    m.confirmedAt = new Date().toISOString();
    m.settingsSnapshot = {
      patternMode: data.settings.patternMode,
      breakTiers: structuredClone(data.settings.breakTiers),
      shiftTypes: structuredClone(data.shiftTypes),
      closeOnSundays: Boolean(data.settings.closeOnSundays),
    };
    const nameMap: Record<string, string> = { ...(m.staffNameMap ?? {}) };
    const empMap: Record<string, EmploymentType> = { ...(m.staffEmploymentTypeMap ?? {}) };
    const helpMap: Record<string, boolean> = { ...(m.staffIsHelpMap ?? {}) };
    const orderMap: Record<string, number | null> = { ...(m.staffDisplayOrderMap ?? {}) };
    for (const s of data.staff) {
      if (m.cells.some((c) => c.staffId === s.id)) {
        nameMap[s.id] = s.name;
        empMap[s.id] = s.employmentType ?? 'fulltime';
        helpMap[s.id] = Boolean(s.isHelp);
        orderMap[s.id] = s.displayOrder ?? null;
      }
    }
    m.staffNameMap = nameMap;
    m.staffEmploymentTypeMap = empMap;
    m.staffIsHelpMap = helpMap;
    m.staffDisplayOrderMap = orderMap;
    for (const cell of m.cells) {
      const existingActual = data.actuals.find((a) => a.staffId === cell.staffId && a.date === cell.date);
      if (!existingActual) {
        data.actuals.push({
          staffId: cell.staffId,
          date: cell.date,
          kind: cell.kind,
          start: cell.start,
          end: cell.end,
          breakOverrideMinutes: null,
          ...(cell.leaveUnit ? { leaveUnit: cell.leaveUnit } : {}),
          ...(cell.leaveHours !== undefined ? { leaveHours: cell.leaveHours } : {}),
          ...(cell.note ? { note: cell.note } : {}),
          manuallyEdited: false,
        });
      } else if (!existingActual.manuallyEdited) {
        existingActual.kind = cell.kind;
        existingActual.start = cell.start;
        existingActual.end = cell.end;
        existingActual.breakOverrideMinutes = null;
        if (cell.leaveUnit) existingActual.leaveUnit = cell.leaveUnit;
        else delete existingActual.leaveUnit;
        if (cell.leaveHours !== undefined) existingActual.leaveHours = cell.leaveHours;
        else delete existingActual.leaveHours;
        if (cell.note) existingActual.note = cell.note;
        else delete existingActual.note;
        existingActual.manuallyEdited = false;
      }
    }
    this.syncScheduleLeaveUsages(data, month);
    const mail = await this.sendMonthMails(uid, data, m, 'confirm', apiBaseUrl);
    await this.repo.saveFacility(uid, data);
    return { ok: true, ...mail };
  }

  async unconfirmMonth(uid: string, month: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status !== 'confirmed') {
      throw new HttpError(409, '確定済みの月のみ確定を取り消せます');
    }
    m.status = 'editing';
    m.confirmedAt = null;
    const editedActuals = this.editedActualsFor(data, month);
    const editedKeys = new Set(editedActuals.map((e) => `${e.staffId}|${e.date}`));
    for (const u of data.leaveUsages) {
      if (u.date.startsWith(month) && u.source === 'schedule' && !editedKeys.has(`${u.staffId}|${u.date}`)) {
        u.cancelled = true;
      }
    }
    await this.repo.saveFacility(uid, data);
    return { ok: true, preservedEditedActuals: editedActuals };
  }

  async aggregateMonth(uid: string, month: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status !== 'confirmed') {
      throw new HttpError(409, '確定済みの月のみ集計済みにできます');
    }
    m.status = 'aggregated';
    m.aggregatedAt = new Date().toISOString();
    m.settingsSnapshot = {
      patternMode: data.settings.patternMode,
      breakTiers: structuredClone(data.settings.breakTiers),
      shiftTypes: structuredClone(data.shiftTypes),
      closeOnSundays: Boolean(data.settings.closeOnSundays),
    };
    await this.repo.saveFacility(uid, data);
    return { ok: true, month: m };
  }

  async getActuals(uid: string, month: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    return data.actuals.filter((a) => a.date.startsWith(month));
  }

  async updateActual(uid: string, month: string, staffId: string, date: string, body: any) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status === 'aggregated') {
      throw new HttpError(409, '集計済みの月の実績は編集できません');
    }
    let a = data.actuals.find((x) => x.staffId === staffId && x.date === date);
    if (!a) {
      a = { staffId, date, kind: 'work', start: null, end: null, breakOverrideMinutes: null };
      data.actuals.push(a);
    }
    Object.assign(a, body, { staffId: a.staffId, date: a.date, manuallyEdited: true });
    if (a.kind !== 'work') {
      a.start = null;
      a.end = null;
    }
    if (body.note !== undefined) {
      const trimmed = typeof body.note === 'string' ? body.note.trim().slice(0, 40) : '';
      if (trimmed) a.note = trimmed;
      else delete a.note;
    }
    if (body.leaveUnit === null || body.leaveUnit === '' || (a.kind !== 'leave' && a.kind !== 'work')) {
      delete a.leaveUnit;
      delete a.leaveHours;
    }
    if (body.leaveHours === null || body.leaveHours === '' || a.leaveUnit !== 'hours') {
      delete a.leaveHours;
    }
    if (a.kind === 'leave' && !a.leaveUnit) a.leaveUnit = 'full';
    this.syncActualLeaveUsage(data, a);
    await this.repo.saveFacility(uid, data);
    return a;
  }

  async getSummary(uid: string, month: string) {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    const monthActuals = data.actuals.filter((a) => a.date.startsWith(month));
    const summarySettings = this.summarySettingsFor(data, m);
    const staffList = this.staffForMonth(data, month);
    return {
      staff: staffList.map((s) => summarizeStaff(monthActuals, s, month, summarySettings)),
      dailyHeadcount: dailyHeadcount(monthActuals, month),
    };
  }

  async exportFile(
    uid: string,
    month: string,
    kind: string,
    sourceParam?: string | null,
  ): Promise<{ buffer: Buffer; contentType: string; fileName: string; disposition: 'attachment' | 'inline' }> {
    await this.billing.requireActiveBilling(uid);
    const data = await this.repo.loadFacility(uid);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    const dates = monthDates(month);
    const shiftTypes = this.shiftTypesFor(data, m);
    const shiftMap = new Map(shiftTypes.map((t) => [t.id, t]));
    const kindName = (k: string) =>
      k === 'work' ? '勤務' : k === 'publicHoliday' ? '公休' : k === 'leave' ? '有給' : k === 'absent' ? '欠勤' : '休み';
    const effectiveClosed = this.effectiveClosedFor(data, month);
    const closedSet = new Set(effectiveClosed);
    const dayNotes = m.dayNotes ?? {};
    const cellLabel = (
      k: string,
      start: string | null,
      end: string | null,
      shiftTypeId?: string | null,
      note?: string | null,
      isClosed = false,
    ) => {
      const n = note ? note.trim() : '';
      if (k === 'work') {
        const st = shiftTypeId ? shiftMap.get(shiftTypeId) : undefined;
        const timePart = `${start ?? ''}-${end ?? ''}`;
        const base = st ? `${st.name}(${timePart})` : timePart;
        return n ? `${n} ${base}` : base;
      }
      const base =
        k === 'publicHoliday' ? '公休' : k === 'leave' ? '有給' : k === 'absent' ? '欠勤' : isClosed ? '休所' : '休み';
      return n ? (k === 'off' ? n : `${base}(${n})`) : base;
    };
    const staffList = this.staffForMonth(data, month);
    const summarySettings = this.summarySettingsFor(data, m);
    const monthActuals = data.actuals.filter((a) => a.date.startsWith(month));

    const saveIfPossible = async (fileName: string, contentType: string, buf: Buffer) => {
      if (this.repo.saveExportArtifact) {
        try {
          await this.repo.saveExportArtifact(uid, month, fileName, contentType, buf);
        } catch {
          // Storage保存に失敗してもファイルダウンロード自体は継続する
        }
      }
    };

    if (kind === 'schedule.xlsx' || kind === 'actuals.xlsx') {
      const useActuals = kind === 'actuals.xlsx';
      const source: Record<
        string,
        { kind: string; start: string | null; end: string | null; shiftTypeId?: string | null; note?: string | null }
      > = {};
      if (useActuals) {
        for (const a of monthActuals) source[`${a.staffId}|${a.date}`] = a;
      } else {
        for (const c of m.cells) source[`${c.staffId}|${c.date}`] = c;
      }
      const hc = dailyHeadcount(useActuals ? monthActuals : m.cells, month);
      const rows: CellValue[][] = [
        ['職員', ...dates.map((d) => dayWithWeekday(d))],
        [
          '備考',
          ...dates.map((d) => [closedSet.has(d) ? '休所' : '', dayNotes[d] ?? ''].filter(Boolean).join(' / ')),
        ],
        ...staffList.map((s) => [
          formatStaffDisplayName(s),
          ...dates.map((d) => {
            const c = source[`${s.id}|${d}`];
            const isClosed = closedSet.has(d);
            return c ? cellLabel(c.kind, c.start, c.end, c.shiftTypeId, c.note, isClosed) : isClosed ? '休所' : '';
          }),
        ]),
        ['出勤人数', ...dates.map((d) => (closedSet.has(d) ? '-' : (hc[d] ?? 0)))],
      ];
      const buffer = makeXlsx(useActuals ? '実績' : '体制表', rows);
      const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      await saveIfPossible(kind, contentType, buffer);
      return { buffer, contentType, fileName: kind, disposition: 'attachment' };
    }

    if (kind === 'summary.xlsx') {
      const summaries = staffList.map((s) => ({ staff: s, sum: summarizeStaff(monthActuals, s, month, summarySettings) }));
      const rows: CellValue[][] = [['氏名', '実働時間(分)', '出勤日数', '勤務日数', '公休回数', '休み日数', '有給(全日)', '有給(半日)', '有給(時間)', '欠勤日数']];
      for (const { staff: s, sum } of summaries) {
        rows.push([
          formatStaffDisplayName(s),
          sum.totalActualMinutes,
          sum.attendanceDays,
          sum.workDays,
          sum.publicHolidays,
          sum.offDays,
          sum.leaveFullDays,
          sum.leaveHalfDays,
          sum.leaveHoursTotal,
          sum.absentDays,
        ]);
      }
      rows.push([]);
      rows.push(['日ごとの出勤人数', ...dates.map((d) => dayWithWeekday(d))]);
      const hc = dailyHeadcount(monthActuals, month);
      rows.push(['出勤人数', ...dates.map((d) => (closedSet.has(d) ? '-' : (hc[d] ?? 0)))]);
      rows.push([]);
      rows.push(['勤務日ごとの明細']);
      rows.push(['氏名', '日付', '区分', '開始', '終了', '休憩(分)', '実働(分)', '有給']);
      for (const { staff: s, sum } of summaries) {
        const sName = formatStaffDisplayName(s);
        for (const d of sum.details) {
          const leaveLabel =
            d.leaveUnit === 'full' ? '全日' : d.leaveUnit === 'half' ? '半日' : d.leaveUnit === 'hours' ? `${d.leaveHours ?? 0}時間` : '';
          rows.push([sName, d.date, kindName(d.kind), d.start ?? '', d.end ?? '', d.breakMinutes, d.actualMinutes, leaveLabel]);
        }
      }
      const buffer = makeXlsx('集計', rows);
      const contentType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      await saveIfPossible('summary.xlsx', contentType, buffer);
      return { buffer, contentType, fileName: 'summary.xlsx', disposition: 'attachment' };
    }

    if (kind === 'schedule.pdf' || kind === 'actuals.pdf') {
      const useActuals = kind === 'actuals.pdf';
      const hc = dailyHeadcount(useActuals ? monthActuals : m.cells, month);
      const buffer = await makeSchedulePdf({
        facilityName: data.facilityName,
        month,
        useActuals,
        staffList,
        cells: m.cells,
        actuals: monthActuals,
        dailyHeadcount: hc,
        shiftTypes,
        closedDates: effectiveClosed,
        dayNotes,
      });
      await saveIfPossible(kind, 'application/pdf', buffer);
      return { buffer, contentType: 'application/pdf', fileName: kind, disposition: 'attachment' };
    }

    if (kind === 'summary.pdf') {
      const summaries = staffList.map((s) => summarizeStaff(monthActuals, s, month, summarySettings));
      const hc = dailyHeadcount(monthActuals, month);
      const buffer = await makeSummaryPdf({
        facilityName: data.facilityName,
        month,
        staffList,
        summaries,
        dailyHeadcount: hc,
        closedDates: effectiveClosed,
      });
      await saveIfPossible('summary.pdf', 'application/pdf', buffer);
      return { buffer, contentType: 'application/pdf', fileName: 'summary.pdf', disposition: 'attachment' };
    }

    if (kind === 'print.html') {
      const useActuals = sourceParam === 'actuals';
      const hc = dailyHeadcount(useActuals ? monthActuals : m.cells, month);
      const head = dates.map((d) => `<th>${dayWithWeekday(d)}${closedSet.has(d) ? '<br>休所' : ''}</th>`).join('');
      const notesRow = `<tr><th>備考</th>${dates
        .map((d) => `<td>${escHtml([closedSet.has(d) ? '休所' : '', dayNotes[d] ?? ''].filter(Boolean).join(' / '))}</td>`)
        .join('')}</tr>`;
      const gridMap = useActuals
        ? new Map(monthActuals.map((a) => [`${a.staffId}|${a.date}`, a]))
        : new Map(m.cells.map((c) => [`${c.staffId}|${c.date}`, c]));
      const rowsHtml = staffList
        .map(
          (s) =>
            `<tr><th>${escHtml(formatStaffDisplayName(s))}</th>${dates
              .map((d) => {
                const c = gridMap.get(`${s.id}|${d}`);
                const isClosed = closedSet.has(d);
                return `<td>${c ? escHtml(cellLabel(c.kind, c.start, c.end, (c as ScheduleCell).shiftTypeId, c.note, isClosed)) : isClosed ? '休所' : ''}</td>`;
              })
              .join('')}</tr>`,
        )
        .join('');
      const summaries = staffList.map((s) => ({ staff: s, sum: summarizeStaff(monthActuals, s, month, summarySettings) }));
      const sumRows = summaries
        .map(
          ({ staff: s, sum }) =>
            `<tr><th>${escHtml(formatStaffDisplayName(s))}</th><td>${Math.floor(sum.totalActualMinutes / 60)}時間${sum.totalActualMinutes % 60}分</td><td>${sum.attendanceDays}</td><td>${sum.publicHolidays}</td><td>${sum.offDays}</td><td>${sum.leaveFullDays + sum.leaveHalfDays * 0.5}日</td><td>${sum.leaveHoursTotal}時間</td><td>${sum.absentDays}</td></tr>`,
        )
        .join('');
      const detailRows = summaries
        .flatMap(({ staff: s, sum }) => {
          const dispName = formatStaffDisplayName(s);
          return sum.details.map((d) => {
            const leaveLabel =
              d.leaveUnit === 'full' ? '全日' : d.leaveUnit === 'half' ? '半日' : d.leaveUnit === 'hours' ? `${d.leaveHours ?? 0}時間` : '';
            return `<tr><td>${escHtml(dispName)}</td><td>${escHtml(d.date)}</td><td>${escHtml(kindName(d.kind))}</td><td>${escHtml(d.start ?? '')}</td><td>${escHtml(d.end ?? '')}</td><td>${d.breakMinutes}分${d.breakOverridden ? '（上書き）' : ''}</td><td>${Math.floor(d.actualMinutes / 60)}時間${d.actualMinutes % 60}分</td><td>${escHtml(leaveLabel)}</td></tr>`;
          });
        })
        .join('');
      const actualHc = dailyHeadcount(monthActuals, month);
      const hcHeadRow = `<tr><th>日付</th>${dates.map((d) => `<th>${dayWithWeekday(d)}</th>`).join('')}</tr>`;
      const hcCountRow = `<tr><th>出勤人数</th>${dates.map((d) => `<td>${closedSet.has(d) ? '-' : (actualHc[d] ?? 0)}</td>`).join('')}</tr>`;
      const titleLabel = useActuals ? '実績表' : '体制表（予定）';
      const html = `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>${escHtml(month)} ${titleLabel}・集計（印刷用）</title><style>body{font-family:sans-serif}table{border-collapse:collapse;font-size:11px;margin-bottom:12px}th,td{border:1px solid #999;padding:2px 4px;text-align:center}h1{font-size:16px}h2{font-size:13px}</style></head><body><h1>${escHtml(month)} ${titleLabel}</h1><table><tr><th>職員</th>${head}</tr>${notesRow}${rowsHtml}<tr><th>出勤人数</th>${dates.map((d) => `<td>${closedSet.has(d) ? '-' : (hc[d] ?? 0)}</td>`).join('')}</tr></table><h2>職員別集計（実績ベース）</h2><table><tr><th>氏名</th><th>実働時間</th><th>出勤日数</th><th>公休回数</th><th>休み日数</th><th>有給取得（日）</th><th>有給（時間）</th><th>欠勤日数</th></tr>${sumRows}</table><h2>日ごとの出勤人数（実績）</h2><table>${hcHeadRow}${hcCountRow}</table><h2>勤務日ごとの明細</h2><table><tr><th>氏名</th><th>日付</th><th>区分</th><th>開始</th><th>終了</th><th>休憩</th><th>実働</th><th>有給</th></tr>${detailRows}</table></body></html>`;
      return { buffer: Buffer.from(html, 'utf-8'), contentType: 'text/html; charset=utf-8', fileName: 'print.html', disposition: 'inline' };
    }

    throw new HttpError(404, 'unknown export');
  }

  // ---- 職員側（専用リンク・ログインなし） ----
  private async resolveStaffByToken(token: string): Promise<{ uid: string; data: FacilityData; staff: Staff }> {
    const hit = await this.repo.resolveLinkToken(token);
    if (!hit) throw new HttpError(404, 'リンクが無効です');
    const { summary } = await this.billing.ensureBilling(hit.uid);
    if (!summary.accessAllowed) {
      throw new HttpError(403, '現在この施設のご利用が停止されています。施設の管理者へお問い合わせください。', 'BILLING_SUSPENDED');
    }
    const data = await this.repo.loadFacility(hit.uid);
    const staff = data.staff.find((s) => s.id === hit.staffId && s.linkToken === token && s.linkEnabled);
    if (!staff) throw new HttpError(404, 'リンクが無効です');
    return { uid: hit.uid, data, staff };
  }

  async getLinkOverview(token: string) {
    const { data, staff } = await this.resolveStaffByToken(token);
    return {
      staff: { id: staff.id, name: staff.name, prescribedHoursPerDay: staff.prescribedHoursPerDay },
      months: [...data.months]
        .sort((a, b) => a.month.localeCompare(b.month))
        .map((m) => ({
          month: m.month,
          status: m.status,
          startDate: m.requestStartDate ?? null,
          deadline: m.requestDeadline,
        })),
    };
  }

  async getLinkLeave(token: string, asOf?: string) {
    const { data, staff } = await this.resolveStaffByToken(token);
    const date = asOf ?? todayJst();
    const rem = remainingDays(data.leaveGrants, data.leaveUsages, staff, date);
    const fmt = formatRemainingLeave(rem, staff.prescribedHoursPerDay);
    return {
      remainingDays: rem,
      remainingText: fmt.text,
      prescribedHoursPerDay: staff.prescribedHoursPerDay,
      balances: grantBalances(data.leaveGrants, data.leaveUsages, staff, date).filter((b) => !b.expired),
      usages: data.leaveUsages.filter((u) => u.staffId === staff.id && !u.cancelled),
    };
  }

  async getLinkMonth(token: string, month: string, now?: Date) {
    const { data, staff } = await this.resolveStaffByToken(token);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    const closedDates = this.effectiveClosedFor(data, month);
    const rawReq = data.requests.find((r) => r.staffId === staff.id && r.month === month) ?? null;
    const request = rawReq ? { ...rawReq, days: filterRequestDaysForClosed(month, rawReq.days, closedDates) } : null;
    const myCells = m.status === 'confirmed' || m.status === 'aggregated' ? m.cells.filter((c) => c.staffId === staff.id) : [];
    const isClosed = m.status !== 'collecting' || Boolean(m.requestDeadline && todayJst(now) > m.requestDeadline);
    return {
      month: m.month,
      status: m.status,
      requestStartDate: m.requestStartDate ?? null,
      deadline: m.requestDeadline,
      closedDates,
      dayNotes: m.dayNotes ?? {},
      isClosed,
      patternMode: m.settingsSnapshot?.patternMode ?? data.settings.patternMode,
      shiftTypes: this.shiftTypesFor(data, m),
      request,
      mySchedule: myCells,
    };
  }

  async submitLinkRequest(token: string, month: string, body: any, now?: Date) {
    const { uid, data, staff } = await this.resolveStaffByToken(token);
    const m = data.months.find((x) => x.month === month);
    if (!m) throw new HttpError(404, '対象月がありません');
    if (m.status !== 'collecting') throw new HttpError(409, '希望の収集中ではありません');
    if (m.requestDeadline && todayJst(now) > m.requestDeadline) throw new HttpError(409, '締切を過ぎています');
    const closedDates = this.effectiveClosedFor(data, month);
    const filteredDays = filterRequestDaysForClosed(month, (body?.days ?? {}) as StaffRequest['days'], closedDates);
    const existing = data.requests.find((r) => r.staffId === staff.id && r.month === month);
    const record: StaffRequest = {
      staffId: staff.id,
      month,
      days: filteredDays,
      note: body.note ?? '',
      submittedAt: new Date().toISOString(),
    };
    if (existing) Object.assign(existing, record);
    else data.requests.push(record);
    await this.repo.saveFacility(uid, data);
    return { ok: true };
  }
}
