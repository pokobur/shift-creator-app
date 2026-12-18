// 体制表の叩き台生成と未達チェック（FR-03）
// 土台段階の単純なヒューリスティック:
// 1. 希望（休み希望 / 有給希望）を先に置く。有給希望は有給、休み希望は公休として扱う
// 2. 公休が目標に届かない職員は、必要人数への影響が小さい日（日曜→土曜→平日の順）から公休を追加する
// 3. 連勤が上限を超える職員は、超過日を公休に変える（必要人数が割れる場合は未達に残る）
// 4. 残りは勤務パターンの基準で勤務にする
// 生成は叩き台まで。未達（必要人数 / 公休 / 連勤）は一覧で返す（FR-03-6）

import type {
  DateStr,
  FacilitySettings,
  ScheduleCell,
  ShiftType,
  Staff,
  StaffRequest,
  UnmetItem,
} from './types.ts';
import { effectiveClosedDates, formatStaffDisplayName, monthDates, toMinutes, weekdayOf } from './dates.ts';

export interface GenerateInput {
  month: string;
  staff: Staff[];
  requests: StaffRequest[];
  settings: FacilitySettings;
  shiftTypes: ShiftType[];
  closedDates?: DateStr[];
}

/** 勤務時間帯がスロットと一部でも重なれば true（境界接触のみは false） */
function overlapsSlot(start: string, end: string, slot: { start: string; end: string }): boolean {
  return toMinutes(start) < toMinutes(slot.end) && toMinutes(end) > toMinutes(slot.start);
}

export function generateDraft(input: GenerateInput): { cells: ScheduleCell[]; unmet: UnmetItem[] } {
  const dates = monthDates(input.month);
  const closedSet = new Set(effectiveClosedDates(input.month, input.closedDates, input.settings.closeOnSundays));
  const active = input.staff.filter((s) => s.active);
  const isPartTime = (st: Staff) => st.employmentType === 'parttime' || Boolean(st.isHelp);
  const restKind = (st: Staff): 'off' | 'publicHoliday' => (isPartTime(st) ? 'off' : 'publicHoliday');
  const reqByStaff = new Map(input.requests.map((r) => [r.staffId, r]));
  const cells = new Map<string, ScheduleCell>();
  const key = (staffId: string, date: string) => `${staffId}|${date}`;
  const explicitAvailable = new Set<string>();

  const baseCell = (st: Staff, date: string): ScheduleCell => {
    if (closedSet.has(date)) {
      return { staffId: st.id, date, kind: 'off', start: null, end: null, shiftTypeId: null };
    }
    const wd = weekdayOf(date);
    if (input.settings.patternMode === 'shiftTypes') {
      const sid = st.weekdayShiftTypeIds ? st.weekdayShiftTypeIds[wd] : st.defaultShiftTypeId;
      const t = sid ? input.shiftTypes.find((x) => x.id === sid) : undefined;
      if (!t) return { staffId: st.id, date, kind: restKind(st), start: null, end: null, shiftTypeId: null };
      return { staffId: st.id, date, kind: 'work', start: t.start, end: t.end, shiftTypeId: t.id };
    }
    const h = st.weekdayHours[wd];
    // 勤務パターンで勤務なしの曜日は常勤なら公休、非常勤なら休みとして扱う
    if (!h) return { staffId: st.id, date, kind: restKind(st), start: null, end: null, shiftTypeId: null };
    return { staffId: st.id, date, kind: 'work', start: h.start, end: h.end, shiftTypeId: null };
  };

  // 1) 土台: 勤務パターンの基準で全日を埋める（休所日は全員休み）
  for (const st of active) for (const date of dates) cells.set(key(st.id, date), baseCell(st, date));

  // 2) 希望の反映（休所日は全員休みのまま維持）
  for (const st of active) {
    const req = reqByStaff.get(st.id);
    if (!req) continue;
    for (const [dayStr, d] of Object.entries(req.days)) {
      const date = `${input.month}-${dayStr.padStart(2, '0')}`;
      if (closedSet.has(date)) continue;
      const cell = cells.get(key(st.id, date));
      if (!cell) continue;
      if (d.kind === 'leave') {
        cell.kind = 'leave';
        cell.start = null; cell.end = null; cell.shiftTypeId = null; cell.leaveUnit = 'full';
      } else if (d.kind === 'off') {
        cell.kind = restKind(st);
        cell.start = null; cell.end = null; cell.shiftTypeId = null;
      } else if (d.kind === 'available' && d.start && d.end) {
        // 勤務なし曜日であっても出勤可能時間帯の希望があれば勤務候補にする（Q4-d）
        cell.kind = 'work';
        cell.start = d.start;
        cell.end = d.end;
        cell.shiftTypeId = null;
        explicitAvailable.add(key(st.id, date));
      }
    }
  }

  const publicCount = (staffId: string) =>
    dates.filter((d) => cells.get(key(staffId, d))?.kind === 'publicHoliday').length;

  const useGroups = Boolean(input.settings.useGroups && input.settings.groups && input.settings.groups.length > 0);
  const staffById = new Map(active.map((s) => [s.id, s]));

  /** 指定日に指定職員を勤務から外すと必要人数を割るか（休所日は対象外） */
  const wouldBreakStaffing = (date: string, staffId: string): boolean => {
    if (closedSet.has(date)) return false;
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

  /** 指定日の該当職員が関わる時間帯のうち、必要人数に対する最小余剰人数を返す */
  const staffingSurplus = (date: string, staffId: string): number => {
    if (closedSet.has(date)) return 999;
    const targetCell = cells.get(key(staffId, date));
    if (!targetCell || targetCell.kind !== 'work' || !targetCell.start || !targetCell.end) return 999;
    const wd = weekdayOf(date);
    let minSurplus = 999;
    if (useGroups) {
      const gid = staffById.get(staffId)?.groupId;
      if (!gid) return 999;
      const required = input.settings.groupRequiredStaffing?.[gid]?.[wd] ?? {};
      const groupMembers = active.filter((o) => o.groupId === gid);
      for (const slot of input.settings.timeSlots) {
        const need = required[slot.label];
        if (!need || !overlapsSlot(targetCell.start, targetCell.end, slot)) continue;
        const count = groupMembers.filter((o) => {
          const c = cells.get(key(o.id, date));
          return Boolean(c && c.kind === 'work' && c.start && c.end && overlapsSlot(c.start, c.end, slot));
        }).length;
        minSurplus = Math.min(minSurplus, count - need);
      }
      return minSurplus;
    }
    const required = input.settings.requiredStaffing[wd] ?? {};
    for (const slot of input.settings.timeSlots) {
      const need = required[slot.label];
      if (!need || !overlapsSlot(targetCell.start, targetCell.end, slot)) continue;
      const count = active.filter((o) => {
        const c = cells.get(key(o.id, date));
        return Boolean(c && c.kind === 'work' && c.start && c.end && overlapsSlot(c.start, c.end, slot));
      }).length;
      minSurplus = Math.min(minSurplus, count - need);
    }
    return minSurplus;
  };

  // 月〜日単位のカレンダー週インデックスを作成（公休分散・週あたり勤務日数目安で共通利用）
  const weeks: string[][] = [];
  const weekOfIdx: number[] = [];
  for (let i = 0; i < dates.length; i++) {
    if (i === 0 || weekdayOf(dates[i]) === 1) weeks.push([]);
    weeks[weeks.length - 1].push(dates[i]);
    weekOfIdx.push(weeks.length - 1);
  }

  const dayPreference = (date: string) => {
    const wd = weekdayOf(date);
    return wd === 0 ? 0 : wd === 6 ? 1 : 2; // 日曜→土曜→平日
  };

  // 3) 公休目標の不足分を、月内に均等に分散して補う（常勤のみ対象。非常勤には公休目標を設定しない）
  for (const st of active) {
    if (isPartTime(st)) continue;
    let shortage = st.publicHolidayTarget - publicCount(st.id);
    while (shortage > 0) {
      const eligible = dates
        .map((_, idx) => idx)
        .filter((i) => !closedSet.has(dates[i]) && cells.get(key(st.id, dates[i]))?.kind === 'work' && !wouldBreakStaffing(dates[i], st.id));
      if (!eligible.length) break;

      const minTier = Math.min(...eligible.map((i) => dayPreference(dates[i])));
      const pool = eligible.filter((i) => dayPreference(dates[i]) === minTier);
      const pubIndices = dates
        .map((d, idx) => (cells.get(key(st.id, d))?.kind === 'publicHoliday' ? idx : -1))
        .filter((idx) => idx >= 0);

      let bestIdx = pool[0];
      let bestScore: [number, number, number, number, number, number] | null = null;
      for (const i of pool) {
        const weekDates = weeks[weekOfIdx[i]];
        const weekRestCount = weekDates.filter((d) => cells.get(key(st.id, d))?.kind !== 'work').length;
        let runStart = i;
        while (runStart > 0 && cells.get(key(st.id, dates[runStart - 1]))?.kind === 'work') runStart -= 1;
        let runEnd = i;
        while (runEnd + 1 < dates.length && cells.get(key(st.id, dates[runEnd + 1]))?.kind === 'work') runEnd += 1;
        const runLen = runEnd - runStart + 1;
        const distToRunMid = Math.abs(i - (runStart + runEnd) / 2);
        const minDistToPub = pubIndices.length
          ? Math.min(...pubIndices.map((p) => Math.abs(i - p)))
          : dates.length;
        const surplus = staffingSurplus(dates[i], st.id);
        const score: [number, number, number, number, number, number] = [
          weekRestCount,
          -runLen,
          -minDistToPub,
          distToRunMid,
          -surplus,
          i,
        ];
        if (
          !bestScore ||
          score.some((val, k) => {
            if (val !== bestScore![k]) return val < bestScore![k];
            return false;
          })
        ) {
          let isBetter = !bestScore;
          if (bestScore) {
            for (let k = 0; k < score.length; k++) {
              if (score[k] !== bestScore[k]) {
                isBetter = score[k] < bestScore[k];
                break;
              }
            }
          }
          if (isBetter) {
            bestScore = score;
            bestIdx = i;
          }
        }
      }

      const cell = cells.get(key(st.id, dates[bestIdx]))!;
      cell.kind = 'publicHoliday';
      cell.start = null; cell.end = null; cell.shiftTypeId = null;
      shortage -= 1;
    }
  }

  // 3b) 週あたり勤務日数の目安（weeklyWorkDaysTarget）に沿って余剰勤務日を調整する
  const dateIdxMap = new Map(dates.map((d, i) => [d, i]));
  for (const weekDates of weeks) {
    const openDaysInWeek = weekDates.filter((d) => !closedSet.has(d)).length;
    if (openDaysInWeek === 0) continue;
    const capFor = (st: Staff): number => {
      const target = st.weeklyWorkDaysTarget;
      if (!target || target <= 0) return Infinity;
      if (openDaysInWeek >= 4) return target;
      return Math.min(target, Math.round((target * openDaysInWeek) / 5));
    };

    while (true) {
      let pickedStaff: Staff | null = null;
      let maxExcess = 0;
      for (const st of active) {
        const cap = capFor(st);
        if (!Number.isFinite(cap)) continue;
        const workInWeek = weekDates.filter((d) => cells.get(key(st.id, d))?.kind === 'work');
        const excess = workInWeek.length - cap;
        if (excess <= 0) continue;
        const hasTrimmable = workInWeek.some((d) => !wouldBreakStaffing(d, st.id));
        if (!hasTrimmable) continue;
        if (excess > maxExcess) {
          maxExcess = excess;
          pickedStaff = st;
        }
      }
      if (!pickedStaff) break;

      const trimmable = weekDates.filter(
        (d) => cells.get(key(pickedStaff!.id, d))?.kind === 'work' && !wouldBreakStaffing(d, pickedStaff!.id),
      );
      let bestDate = trimmable[0];
      let bestScore: [number, number, number, number, string] | null = null;
      for (const d of trimmable) {
        const availFlag = explicitAvailable.has(key(pickedStaff.id, d)) ? 1 : 0;
        const surplus = staffingSurplus(d, pickedStaff.id);
        const pref = dayPreference(d);
        const idx = dateIdxMap.get(d)!;
        const leftWork = idx > 0 && cells.get(key(pickedStaff.id, dates[idx - 1]))?.kind === 'work' ? 1 : 0;
        const rightWork = idx + 1 < dates.length && cells.get(key(pickedStaff.id, dates[idx + 1]))?.kind === 'work' ? 1 : 0;
        const adjWork = leftWork + rightWork;
        const score: [number, number, number, number, string] = [availFlag, -surplus, pref, -adjWork, d];
        let isBetter = !bestScore;
        if (bestScore) {
          for (let k = 0; k < score.length; k++) {
            if (score[k] !== bestScore[k]) {
              isBetter = score[k] < bestScore[k];
              break;
            }
          }
        }
        if (isBetter) {
          bestScore = score;
          bestDate = d;
        }
      }
      const cell = cells.get(key(pickedStaff.id, bestDate))!;
      cell.kind = 'off';
      cell.start = null;
      cell.end = null;
      cell.shiftTypeId = null;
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
              cand.kind = restKind(st);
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
  const closedSet = new Set(effectiveClosedDates(input.month, input.closedDates, input.settings.closeOnSundays));
  const active = input.staff.filter((s) => s.active);
  const byKey = new Map(cells.map((c) => [`${c.staffId}|${c.date}`, c]));

  const useGroups = Boolean(input.settings.useGroups && input.settings.groups && input.settings.groups.length > 0);

  // 必要人数（曜日 × 時間帯 / グループ別有効時はグループごと。休所日は対象外）
  for (const date of dates) {
    if (closedSet.has(date)) continue;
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
    const dispName = formatStaffDisplayName(st);
    if (st.employmentType !== 'parttime' && !st.isHelp) {
      const pub = dates.filter((d) => byKey.get(`${st.id}|${d}`)?.kind === 'publicHoliday').length;
      if (pub < st.publicHolidayTarget) {
        unmet.push({
          kind: 'publicHoliday',
          staffId: st.id,
          detail: `${dispName}: 公休 ${pub} 日 / 目標 ${st.publicHolidayTarget} 日`,
        });
      }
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
        detail: `${dispName}: 最長 ${maxStreak} 連勤 / 上限 ${input.settings.maxConsecutiveWorkDays}`,
      });
    }
  }
  return unmet;
}
