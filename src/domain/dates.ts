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
