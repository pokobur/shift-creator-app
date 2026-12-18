// 日付ユーティリティ（タイムゾーンに依存しない、暦日ベースの計算）

export function parseDate(s: string): { y: number; m: number; d: number } {
  const [y, m, d] = s.split('-').map(Number);
  return { y, m, d };
}

export function formatDate(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 付与日から2年後の前日まで有効。例: 2026-04-01 付与 -> 2028-03-31 まで有効 */
export function addTwoYearsMinusOneDay(s: string): string {
  const { y, m, d } = parseDate(s);
  const dt = new Date(Date.UTC(y + 2, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return formatDate(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function daysInMonth(month: string): number {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 曜日 0=日..6=土 */
export function weekdayOf(date: string): number {
  const { y, m, d } = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function monthDates(month: string): string[] {
  const n = daysInMonth(month);
  const [y, m] = month.split('-').map(Number);
  return Array.from({ length: n }, (_, i) => formatDate(y, m, i + 1));
}

/** 'HH:MM' -> 分 */
export function toMinutes(t: string): number {
  const [h, m] = t.split(':').map(Number);
  return h * 60 + m;
}

/** JST（Asia/Tokyo）基準の暦日 'YYYY-MM-DD' */
export function todayJst(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** 暦日文字列（YYYY-MM-DD / YYYY/M/D 等）を正規化し、実在日付のみ 'YYYY-MM-DD' で返す */
export function normalizeDateInput(raw: string): string | null {
  const s = raw.trim().replace(/\//g, '-');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) {
    return null;
  }
  return formatDate(y, mo, d);
}

export const WD_JA = ['日', '月', '火', '水', '木', '金', '土'] as const;

/** 日付見出し '15（金）' 形式 */
export function dayWithWeekday(date: string): string {
  return `${Number(date.slice(8))}（${WD_JA[weekdayOf(date)]}）`;
}

/** 手動設定された休所日と（有効時は）対象月の日曜を統合した休所日配列を昇順で返す */
export function effectiveClosedDates(
  month: string,
  manualClosedDates?: readonly string[],
  closeOnSundays?: boolean,
): string[] {
  const set = new Set<string>(manualClosedDates ?? []);
  if (closeOnSundays === true) {
    for (const d of monthDates(month)) {
      if (weekdayOf(d) === 0) set.add(d);
    }
  }
  return [...set].sort();
}

/** 画面・出力共通の並び順（常勤を上にあいうえお順、非常勤をその下にあいうえお順） */
export function sortStaffForDisplay<T extends { name: string; employmentType?: 'fulltime' | 'parttime'; id?: string }>(
  list: readonly T[],
): T[] {
  return [...list].sort((a, b) => {
    const rankA = a.employmentType === 'parttime' ? 1 : 0;
    const rankB = b.employmentType === 'parttime' ? 1 : 0;
    if (rankA !== rankB) return rankA - rankB;
    const nameCmp = (a.name ?? '').localeCompare(b.name ?? '', 'ja');
    if (nameCmp !== 0) return nameCmp;
    return (a.id ?? '').localeCompare(b.id ?? '');
  });
}
