// 有給の計算（FR-05）
// - 付与は手入力。法定自動計算はしない（FR-05-1）
// - 付与分ごとに付与日から2年で消滅。取得は古い付与分から順に消化（FR-05-2）
// - 単位は 1日 / 半日(0.5日) / 時間単位（所定労働時間で日数換算）（FR-05-3）

import type { LeaveGrant, LeaveUsage, Staff } from './types.ts';
import { addTwoYearsMinusOneDay } from './dates.ts';

export function makeGrant(id: string, staffId: string, grantedOn: string, days: number): LeaveGrant {
  return { id, staffId, grantedOn, days, expiresOn: addTwoYearsMinusOneDay(grantedOn) };
}

/** 取得1件が消費する日数換算値 */
export function usageInDays(usage: LeaveUsage, staff: Staff): number {
  if (usage.cancelled) return 0;
  if (usage.unit === 'full') return 1;
  if (usage.unit === 'half') return 0.5;
  // hours: 職員の1日の所定労働時間を基準に換算
  return (usage.hours ?? 0) / staff.prescribedHoursPerDay;
}

export interface GrantBalance {
  grant: LeaveGrant;
  usedDays: number;
  remainingDays: number;
  expired: boolean;
}

/**
 * 基準日時点の、付与分ごとの残りを返す。
 * 取得日時点で有効な付与分（grantedOn <= 取得日 <= expiresOn）のうち付与日が古い順から時系列で消化する。
 * 基準日時点で未来の付与分（grantedOn > asOf）は対象外、期限切れの付与分（asOf > expiresOn）は残日数 0 とする。
 */
export function grantBalances(
  grants: LeaveGrant[],
  usages: LeaveUsage[],
  staff: Staff,
  asOf: string,
): GrantBalance[] {
  const buckets = grants
    .filter((g) => g.staffId === staff.id && g.grantedOn <= asOf)
    .sort((a, b) => a.grantedOn.localeCompare(b.grantedOn) || a.id.localeCompare(b.id))
    .map((grant) => ({ grant, usedDays: 0, remaining: grant.days }));

  const validUsages = usages
    .filter((u) => u.staffId === staff.id && !u.cancelled && u.date <= asOf)
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  for (const u of validUsages) {
    let need = usageInDays(u, staff);
    for (const b of buckets) {
      if (need <= 0) break;
      if (u.date < b.grant.grantedOn || u.date > b.grant.expiresOn) continue;
      if (b.remaining <= 0) continue;
      const take = Math.min(need, b.remaining);
      b.usedDays += take;
      b.remaining -= take;
      need -= take;
    }
  }

  return buckets.map((b) => {
    const expired = asOf > b.grant.expiresOn;
    return {
      grant: b.grant,
      usedDays: b.usedDays,
      remainingDays: expired ? 0 : b.remaining,
      expired,
    };
  });
}

/** 基準日時点の残日数（有効な付与分のみ） */
export function remainingDays(
  grants: LeaveGrant[],
  usages: LeaveUsage[],
  staff: Staff,
  asOf: string,
): number {
  return grantBalances(grants, usages, staff, asOf).reduce((s, b) => s + b.remainingDays, 0);
}

/** 残日数の表示用フォーマット（時間単位の端数がある場合は時間を併記: FR-05-5） */
export function formatRemainingLeave(
  days: number,
  prescribedHoursPerDay: number,
): { days: number; wholeDays: number; remainingHours: number; text: string } {
  const rounded = Math.round(days * 10000) / 10000;
  let wholeDays = Math.floor(rounded + 1e-9);
  const frac = Math.max(0, rounded - wholeDays);
  let remainingHours = Math.round(frac * prescribedHoursPerDay * 100) / 100;
  if (prescribedHoursPerDay > 0 && remainingHours >= prescribedHoursPerDay) {
    wholeDays += Math.floor(remainingHours / prescribedHoursPerDay);
    remainingHours = Math.round((remainingHours % prescribedHoursPerDay) * 100) / 100;
  }
  const displayDays = Math.round(rounded * 100) / 100;
  const text =
    remainingHours > 0
      ? `${displayDays}日（${wholeDays}日と${remainingHours}時間）`
      : `${wholeDays}日`;
  return { days: displayDays, wholeDays, remainingHours, text };
}
