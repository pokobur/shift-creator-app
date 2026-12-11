// 休憩の自動控除と実働時間（FR-07-1）
// ルール: 勤務分数が段階の overMinutes を「超えた」場合に、その段階の breakMinutes を控除する。
// 複数段階に該当する場合は最も大きい控除を適用する（段階は累積しない）。

import type { FacilitySettings } from './types.ts';
import { toMinutes } from './dates.ts';

export function breakMinutesFor(workMinutes: number, settings: FacilitySettings): number {
  let result = 0;
  for (const tier of settings.breakTiers) {
    if (workMinutes > tier.overMinutes) result = Math.max(result, tier.breakMinutes);
  }
  return result;
}

/** 実働分数 = (終了-開始) - 休憩。override がある日はそちらを優先する */
export function actualWorkMinutes(
  start: string,
  end: string,
  settings: FacilitySettings,
  breakOverrideMinutes: number | null = null,
): number {
  const gross = toMinutes(end) - toMinutes(start);
  const brk = breakOverrideMinutes ?? breakMinutesFor(gross, settings);
  return Math.max(0, gross - brk);
}
