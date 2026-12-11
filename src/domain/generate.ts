// 体制表の叩き台生成と未達チェック（FR-03）
// 土台段階の単純なヒューリスティック:
// 1. 希望（休み希望 / 有給希望）を先に置く。有給希望は有給、休み希望は公休として扱う
// 2. 公休が目標に届かない職員は、必要人数への影響が小さい日（日曜→土曜→平日の順）から公休を追加する
// 3. 連勤が上限を超える職員は、超過日を公休に変える（必要人数が割れる場合は未達に残る）
// 4. 残りは勤務パターンの基準で勤務にする
// 生成は叩き台まで。未達（必要人数 / 公休 / 連勤）は一覧で返す（FR-03-6）

import type {
  FacilitySettings,
  ScheduleCell,
  ShiftType,
  Staff,
  StaffRequest,
  UnmetItem,
} from './types.ts';
import { monthDates, toMinutes, weekdayOf } from './dates.ts';

export interface GenerateInput {
  month: string;
  staff: Staff[];
  requests: StaffRequest[];
  settings: FacilitySettings;
  shiftTypes: ShiftType[];
}

/** 勤務時間帯がスロットと一部でも重なれば true（境界接触のみは false） */
function overlapsSlot(start: string, end: string, slot: { start: string; end: string }): boolean {
  return toMinutes(start) < toMinutes(slot.end) && toMinutes(end) > toMinutes(slot.start);
}

export function generateDraft(input: GenerateInput): { cells: ScheduleCell[]; unmet: UnmetItem[] } {
  const dates = monthDates(input.month);
  const active = input.staff.filter((s) => s.active);
  const reqByStaff = new Map(input.requests.map((r) => [r.staffId, r]));
  const cells = new Map<string, ScheduleCell>();
  const key = (staffId: string, date: string) => `${staffId}|${date}`;

  const baseCell = (st: Staff, date: string): ScheduleCell => {
    const wd = weekdayOf(date);
    if (input.settings.patternMode === 'shiftTypes') {
      const sid = st.weekdayShiftTypeIds ? st.weekdayShiftTypeIds[wd] : st.defaultShiftTypeId;
      const t = sid ? input.shiftTypes.find((x) => x.id === sid) : undefined;
      if (!t) return { staffId: st.id, date, kind: 'publicHoliday', start: null, end: null, shiftTypeId: null };
      return { staffId: st.id, date, kind: 'work', start: t.start, end: t.end, shiftTypeId: t.id };
    }
    const h = st.weekdayHours[wd];
    // 勤務パターンで勤務なしの曜日は公休として数える（公休目標は週休を含む前提。土台段階の定義）
    if (!h) return { staffId: st.id, date, kind: 'publicHoliday', start: null, end: null, shiftTypeId: null };
    return { staffId: st.id, date, kind: 'work', start: h.start, end: h.end, shiftTypeId: null };
  };

  // 1) 土台: 勤務パターンの基準で全日を埋める
  for (const st of active) for (const date of dates) cells.set(key(st.id, date), baseCell(st, date));

  // 2) 希望の反映
  for (const st of active) {
    const req = reqByStaff.get(st.id);
    if (!req) continue;
    for (const [dayStr, d] of Object.entries(req.days)) {
      const date = `${input.month}-${dayStr.padStart(2, '0')}`;
      const cell = cells.get(key(st.id, date));
      if (!cell) continue;
      if (d.kind === 'leave') {
        cell.kind = 'leave';
        cell.start = null; cell.end = null; cell.shiftTypeId = null; cell.leaveUnit = 'full';
      } else if (d.kind === 'off') {
        cell.kind = 'publicHoliday';
        cell.start = null; cell.end = null; cell.shiftTypeId = null;
      } else if (d.kind === 'available' && d.start && d.end) {
        // 勤務なし曜日であっても出勤可能時間帯の希望があれば勤務候補にする（Q4-d）
        cell.kind = 'work';
        cell.start = d.start;
        cell.end = d.end;
        cell.shiftTypeId = null;
      }
    }
  }

  const publicCount = (staffId: string) =>
    dates.filter((d) => cells.get(key(staffId, d))?.kind === 'publicHoliday').length;

  const useGroups = Boolean(input.settings.useGroups && input.settings.groups && input.settings.groups.length > 0);
  const staffById = new Map(active.map((s) => [s.id, s]));

  /** 指定日に指定職員を勤務から外すと必要人数を割るか（すでに未達ならそれ以上減らさないよう true） */
  const wouldBreakStaffing = (date: string, staffId: string): boolean => {
    const targetCell = cells.get(key(staffId, date));
    if (!targetCell || targetCell.kind !== 'work' || !targetCell.start || !targetCell.end) return false;
    const wd = weekdayOf(date);
    if (useGroups) {
      const gid = staffById.get(staffId)?.groupId;
      if (!gid) return false;
      const required = input.settings.groupRequiredStaffing?.[gid]?.[wd] ?? {};
      const groupMembers = active.filter((o) => o.groupId === gid);
      return input.settings.timeSlots.some((slot) => {
        const need = required[slot.label];
        if (!need) return false;
        if (!overlapsSlot(targetCell.start!, targetCell.end!, slot)) return false;
        const count = groupMembers.filter((o) => {
          const c = cells.get(key(o.id, date));
          if (!c || c.kind !== 'work' || !c.start || !c.end) return false;
          return overlapsSlot(c.start, c.end, slot);
        }).length;
        return count - 1 < need;
      });
    }
    const required = input.settings.requiredStaffing[wd] ?? {};
    return input.settings.timeSlots.some((slot) => {
      const need = required[slot.label];
      if (!need) return false;
      if (!overlapsSlot(targetCell.start!, targetCell.end!, slot)) return false;
      const count = active.filter((o) => {
        const c = cells.get(key(o.id, date));
        if (!c || c.kind !== 'work' || !c.start || !c.end) return false;
        return overlapsSlot(c.start, c.end, slot);
      }).length;
      return count - 1 < need;
    });
  };

  // 3) 公休目標の不足分を、影響の小さい曜日から補う
  const dayPreference = (date: string) => {
    const wd = weekdayOf(date);
    return wd === 0 ? 0 : wd === 6 ? 1 : 2; // 日曜→土曜→平日
  };
  for (const st of active) {
    let shortage = st.publicHolidayTarget - publicCount(st.id);
    if (shortage <= 0) continue;
    const candidates = dates
      .filter((d) => cells.get(key(st.id, d))?.kind === 'work')
      .sort((a, b) => dayPreference(a) - dayPreference(b) || a.localeCompare(b));
    for (const date of candidates) {
      if (shortage <= 0) break;
      // 必要人数を割る日は公休にしない（割ってしまう場合は未達として残す）
      if (wouldBreakStaffing(date, st.id)) continue;
      const cell = cells.get(key(st.id, date))!;
      cell.kind = 'publicHoliday';
      cell.start = null; cell.end = null; cell.shiftTypeId = null;
      shortage -= 1;
    }
  }

  // 4) 連勤上限の解消（必要人数を割らない日のみ公休へ変える。割る場合は連勤未達に残す: Q4-a）
  for (const st of active) {
    let streak = 0;
    for (let i = 0; i < dates.length; i++) {
      const date = dates[i];
      const cell = cells.get(key(st.id, date))!;
      if (cell.kind === 'work') {
        streak += 1;
        if (streak > input.settings.maxConsecutiveWorkDays) {
          const startIdx = Math.max(0, i - streak + 1);
          for (let j = i; j >= startIdx; j--) {
            const candDate = dates[j];
            if (!wouldBreakStaffing(candDate, st.id)) {
              const cand = cells.get(key(st.id, candDate))!;
              cand.kind = 'publicHoliday';
              cand.start = null;
              cand.end = null;
              cand.shiftTypeId = null;
              streak = 0;
              i = j;
              break;
            }
          }
        }
      } else {
        streak = 0;
      }
    }
  }

  const result = [...cells.values()];
  return { cells: result, unmet: checkUnmet(result, input, dates) };
}

/** 未達チェック: 必要人数 / 公休 / 連勤（FR-03-6）。編集後の再チェックにも使う */
export function checkUnmet(
  cells: ScheduleCell[],
  input: GenerateInput,
  dates: string[] = monthDates(input.month),
): UnmetItem[] {
  const unmet: UnmetItem[] = [];
  const active = input.staff.filter((s) => s.active);
  const byKey = new Map(cells.map((c) => [`${c.staffId}|${c.date}`, c]));

  const useGroups = Boolean(input.settings.useGroups && input.settings.groups && input.settings.groups.length > 0);

  // 必要人数（曜日 × 時間帯 / グループ別有効時はグループごと）
  for (const date of dates) {
    const wd = weekdayOf(date);
    if (useGroups) {
      for (const group of input.settings.groups!) {
        const required = input.settings.groupRequiredStaffing?.[group.id]?.[wd] ?? {};
        const groupMembers = active.filter((st) => st.groupId === group.id);
        for (const slot of input.settings.timeSlots) {
          const need = required[slot.label];
          if (!need) continue;
          const count = groupMembers.filter((st) => {
            const c = byKey.get(`${st.id}|${date}`);
            if (!c || c.kind !== 'work' || !c.start || !c.end) return false;
            return overlapsSlot(c.start, c.end, slot);
          }).length;
          if (count < need) {
            unmet.push({
              kind: 'staffing',
              date,
              slotLabel: slot.label,
              groupId: group.id,
              groupName: group.name,
              detail: `${date} [${group.name}] ${slot.label}: 必要 ${need} 人 / 配置 ${count} 人`,
            });
          }
        }
      }
    } else {
      const required = input.settings.requiredStaffing[wd] ?? {};
      for (const slot of input.settings.timeSlots) {
        const need = required[slot.label];
        if (!need) continue;
        const count = active.filter((st) => {
          const c = byKey.get(`${st.id}|${date}`);
          if (!c || c.kind !== 'work' || !c.start || !c.end) return false;
          return overlapsSlot(c.start, c.end, slot);
        }).length;
        if (count < need) {
          unmet.push({
            kind: 'staffing',
            date,
            slotLabel: slot.label,
            detail: `${date} ${slot.label}: 必要 ${need} 人 / 配置 ${count} 人`,
          });
        }
      }
    }
  }

  // 公休と連勤（職員ごと）
  for (const st of active) {
    const pub = dates.filter((d) => byKey.get(`${st.id}|${d}`)?.kind === 'publicHoliday').length;
    if (pub < st.publicHolidayTarget) {
      unmet.push({
        kind: 'publicHoliday',
        staffId: st.id,
        detail: `${st.name}: 公休 ${pub} 日 / 目標 ${st.publicHolidayTarget} 日`,
      });
    }
    let streak = 0;
    let maxStreak = 0;
    for (const d of dates) {
      streak = byKey.get(`${st.id}|${d}`)?.kind === 'work' ? streak + 1 : 0;
      maxStreak = Math.max(maxStreak, streak);
    }
    if (maxStreak > input.settings.maxConsecutiveWorkDays) {
      unmet.push({
        kind: 'consecutive',
        staffId: st.id,
        detail: `${st.name}: 最長 ${maxStreak} 連勤 / 上限 ${input.settings.maxConsecutiveWorkDays}`,
      });
    }
  }
  return unmet;
}
