// 実績ベースの月次集計（FR-06-2 / FR-07-2）
// 定義:
// - 出勤日数 = 勤務した日数 + 有給(1日単位)取得日。半日有給の日は勤務日に含め二重に数えない
// - 公休回数 = 公休となった日数
// - 日ごとの出勤人数 = その日に実績で勤務した職員の数

import type { ActualCell, DateStr, FacilitySettings, ScheduleCell, Staff, TimeStr } from './types.ts';
import { actualWorkMinutes, breakMinutesFor } from './breaks.ts';
import { monthDates, toMinutes } from './dates.ts';

export interface StaffDailyDetail {
  date: DateStr;
  kind: ActualCell['kind'];
  start: TimeStr | null;
  end: TimeStr | null;
  breakMinutes: number;
  actualMinutes: number;
  breakOverridden: boolean;
  leaveUnit?: 'full' | 'half' | 'hours';
  leaveHours?: number;
}

export interface StaffMonthlySummary {
  staffId: string;
  workDays: number;
  attendanceDays: number; // 出勤日数
  publicHolidays: number;
  offDays: number; // 休み日数（公休以外の休み・休所等）
  leaveFullDays: number;
  leaveHalfDays: number;
  leaveHoursTotal: number;
  absentDays: number;
  totalActualMinutes: number;
  details: StaffDailyDetail[];
}

export function summarizeStaff(
  actuals: ActualCell[],
  staff: Staff,
  month: string,
  settings: FacilitySettings,
): StaffMonthlySummary {
  const cells = actuals
    .filter((c) => c.staffId === staff.id && c.date.startsWith(month))
    .sort((a, b) => a.date.localeCompare(b.date));
  const s: StaffMonthlySummary = {
    staffId: staff.id,
    workDays: 0,
    attendanceDays: 0,
    publicHolidays: 0,
    offDays: 0,
    leaveFullDays: 0,
    leaveHalfDays: 0,
    leaveHoursTotal: 0,
    absentDays: 0,
    totalActualMinutes: 0,
    details: [],
  };
  for (const c of cells) {
    let breakMinutes = 0;
    let actualMinutes = 0;
    const breakOverridden = c.breakOverrideMinutes !== null && c.breakOverrideMinutes !== undefined;
    if (c.kind === 'work') {
      s.workDays += 1;
      if (c.start && c.end) {
        const gross = toMinutes(c.end) - toMinutes(c.start);
        breakMinutes = breakOverridden ? c.breakOverrideMinutes! : breakMinutesFor(gross, settings);
        actualMinutes = actualWorkMinutes(c.start, c.end, settings, c.breakOverrideMinutes);
        s.totalActualMinutes += actualMinutes;
      }
      // 半日有給を伴う勤務日は勤務日として数え、有給側は半日分だけ記録する
      if (c.leaveUnit === 'half') s.leaveHalfDays += 1;
      if (c.leaveUnit === 'hours') s.leaveHoursTotal += c.leaveHours ?? 0;
    } else if (c.kind === 'leave') {
      if (c.leaveUnit === 'half') s.leaveHalfDays += 1;
      else if (c.leaveUnit === 'hours') s.leaveHoursTotal += c.leaveHours ?? 0;
      else s.leaveFullDays += 1;
    } else if (c.kind === 'publicHoliday') {
      s.publicHolidays += 1;
    } else if (c.kind === 'off') {
      s.offDays += 1;
    } else if (c.kind === 'absent') {
      s.absentDays += 1;
    }
    s.details.push({
      date: c.date,
      kind: c.kind,
      start: c.start,
      end: c.end,
      breakMinutes,
      actualMinutes,
      breakOverridden,
      ...(c.leaveUnit ? { leaveUnit: c.leaveUnit } : {}),
      ...(c.leaveHours !== undefined ? { leaveHours: c.leaveHours } : {}),
    });
  }
  s.attendanceDays = s.workDays + s.leaveFullDays;
  return s;
}

/** 下書きセルからの集計プレビュー（FR-04-1） */
export function summarizeDraft(
  cells: ScheduleCell[],
  staff: Staff,
  month: string,
  settings: FacilitySettings,
): StaffMonthlySummary {
  const asActuals: ActualCell[] = cells
    .filter((c) => c.staffId === staff.id && c.date.startsWith(month))
    .map((c) => ({
      staffId: c.staffId,
      date: c.date,
      kind: c.kind,
      start: c.start,
      end: c.end,
      breakOverrideMinutes: null,
      ...(c.leaveUnit ? { leaveUnit: c.leaveUnit } : {}),
      ...(c.leaveHours !== undefined ? { leaveHours: c.leaveHours } : {}),
    }));
  return summarizeStaff(asActuals, staff, month, settings);
}

/** 日ごとの出勤人数（対象月の全日分）。予定(ScheduleCell)と実績(ActualCell)の両方に対応 */
export function dailyHeadcount(actuals: Pick<ActualCell, 'date' | 'kind'>[], month: string): Record<string, number> {
  const result: Record<string, number> = {};
  for (const date of monthDates(month)) result[date] = 0;
  for (const c of actuals) {
    if (c.date.startsWith(month) && c.kind === 'work') result[c.date] += 1;
  }
  return result;
}
