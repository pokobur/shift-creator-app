// 土台用APIサーバー（Node標準の http のみ、依存なし）
// 注意（土台段階の割り切り）:
// - 認証は簡易トークン方式の仮置き。本番では Firebase Auth 等へ置き換える（UD-02）
// - メール送信は実際に送らず Store.mailLog に記録するスタブ（UD-03）
// - 日付の「今日」判定はサーバー時刻の暦日を使う

import { createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import { randomBytes} from 'node:crypto';
import { readFileSync} from 'node:fs';
import type { Store} from '../store/store.ts';
import type { ActualCell, EmploymentType, FacilitySettings, MailSendResult, MonthSchedule, ScheduleCell, Staff, StaffRequest} from '../domain/types.ts';
import { generateDraft, checkUnmet} from '../domain/generate.ts';
import { makeGrant, grantBalances, remainingDays, formatRemainingLeave} from '../domain/leave.ts';
import { summarizeStaff, summarizeDraft, dailyHeadcount} from '../domain/aggregate.ts';
import { makeXlsx, type CellValue} from './xlsx.ts';
import { makeSchedulePdf, makeSummaryPdf} from './pdf.ts';
import { dayWithWeekday, effectiveClosedDates, filterRequestDaysForClosed, formatStaffDisplayName, monthDates, normalizeDateInput, sortStaffForDisplay, todayJst, toMinutes} from '../domain/dates.ts';

function send(res: ServerResponse, status: number, body: unknown): void {
res.writeHead(status, { 'content-type': 'application/json; charset=utf-8'});
res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<any> {
const chunks: Buffer[] = [];
for await (const c of req) chunks.push(c as Buffer);
const text = Buffer.concat(chunks).toString('utf-8');
return text? JSON.parse(text): {};
}

function todayStr(): string {
return todayJst();
}

function escHtml(s: string): string {
return s
.replace(/&/g, '&amp;')
.replace(/</g, '&lt;')
.replace(/>/g, '&gt;')
.replace(/"/g, '&quot;')
.replace(/'/g, '&#39;');
}

function baseUrlOf(req: IncomingMessage): string {
if (process.env.APP_BASE_URL) return process.env.APP_BASE_URL.replace(/\/$/, '');
const host = req.headers.host ?? 'localhost';
return `http://${host}`;
}

export function createAppServer(store: Store) {
const sessions = new Set<string>();

const closeOnSundaysFor = (m: MonthSchedule | undefined): boolean => {
  if (m && (m.status === 'confirmed' || m.status === 'aggregated') && m.settingsSnapshot?.closeOnSundays !== undefined) {
    return Boolean(m.settingsSnapshot.closeOnSundays);
  }
  return Boolean(store.state.settings.closeOnSundays);
};

const effectiveClosedFor = (month: string): string[] => {
  const m = store.month(month);
  return effectiveClosedDates(month, m?.closedDates, closeOnSundaysFor(m));
};

const genInput = (month: string) => {
  const m = store.month(month);
  const closeOnSundays = closeOnSundaysFor(m);
  return {
    month,
    staff: store.state.staff,
    requests: store.state.requests.filter((r) => r.month === month),
    settings: store.state.settings.closeOnSundays === closeOnSundays ? store.state.settings : { ...store.state.settings, closeOnSundays },
    shiftTypes: store.state.shiftTypes,
    closedDates: m?.closedDates ?? [],
  };
};

const summarySettingsFor = (m: MonthSchedule | undefined): FacilitySettings => {
if (m && m.status === 'aggregated' && m.settingsSnapshot) {
return {
...store.state.settings,
patternMode: m.settingsSnapshot.patternMode,
breakTiers: m.settingsSnapshot.breakTiers,
};
}
return store.state.settings;
};

const shiftTypesFor = (m: MonthSchedule | undefined) =>
m?.settingsSnapshot?.shiftTypes ?? store.state.shiftTypes;

const staffForMonth = (month: string): Staff[] => {
const m = store.month(month);
const monthActuals = store.state.actuals.filter((a) => a.date.startsWith(month));
const idSet = new Set<string>();
if (m) for (const c of m.cells) idSet.add(c.staffId);
for (const a of monthActuals) idSet.add(a.staffId);
const existingMap = new Map(store.state.staff.map((s) => [s.id, s]));
if (m && (m.status === 'confirmed' || m.status === 'aggregated') && idSet.size > 0) {
const result: Staff[] = [];
for (const s of store.state.staff) {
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
weekdayHours: {},
defaultShiftTypeId: null,
publicHolidayTarget: 0,
prescribedHoursPerDay: 8,
linkToken: '',
linkEnabled: false,
isHelp: m.staffIsHelpMap?.[id] ?? false,
displayOrder: m.staffDisplayOrderMap?.[id] ?? null,
});
}
}
return sortStaffForDisplay(result);
}
return sortStaffForDisplay(store.state.staff.filter((s) => s.active || idSet.has(s.id)));
};

const sendMonthMails = (
m: MonthSchedule,
kind: 'open' | 'confirm',
baseUrl: string,
): { recipients: string[]; failed: MailSendResult[]; results: MailSendResult[] } => {
const results: MailSendResult[] = [];
const recipients: string[] = [];
const failed: MailSendResult[] = [];
for (const s of store.state.staff.filter((x) => x.active && x.linkEnabled)) {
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
const linkUrl = `${baseUrl}/staff.html?t=${s.linkToken}`;
if (kind === 'open') {
const periodLine = m.requestStartDate
? `募集開始: ${m.requestStartDate}\n締切: ${m.requestDeadline ?? '未設定'}`
: `締切: ${m.requestDeadline ?? '未設定'}`;
store.logMail(
email,
`${m.month}のシフト希望のお願い`,
`${s.name}さん\n希望の入力はこちら: ${linkUrl}\n${periodLine}`,
);
} else {
store.logMail(
email,
`${m.month}の体制表が確定しました`,
`${s.name}さん\n確定シフトの確認はこちら: ${linkUrl}`,
);
}
const item: MailSendResult = { staffId: s.id, name: s.name, email, ok: true };
results.push(item);
recipients.push(email);
}
m.mailResults = [...(m.mailResults ?? []), { kind, at: new Date().toISOString(), results }];
return { recipients, failed, results };
};

const editedActualsFor = (month: string) => {
const staffMap = new Map(store.state.staff.map((s) => [s.id, s.name]));
return store.state.actuals
.filter((a) => a.date.startsWith(month) && a.manuallyEdited)
.sort((a, b) => a.date.localeCompare(b.date) || a.staffId.localeCompare(b.staffId))
.map((a) => ({ staffId: a.staffId, staffName: staffMap.get(a.staffId) ?? a.staffId, date: a.date }));
};

// 確定時に予定セルから有給取得記録を同期する（FR-05-4 / Q9案A）
const syncScheduleLeaveUsages = (month: string) => {
const m = store.month(month);
if (!m) return;
const editedKeys = new Set(
store.state.actuals
.filter((a) => a.date.startsWith(month) && a.manuallyEdited)
.map((a) => `${a.staffId}|${a.date}`),
);
for (const cell of m.cells) {
const key = `${cell.staffId}|${cell.date}`;
if (editedKeys.has(key)) continue;
const isLeave =
cell.kind === 'leave' || (cell.kind === 'work' && (cell.leaveUnit === 'half' || cell.leaveUnit === 'hours'));
const id = `schedule:${month}:${cell.staffId}:${cell.date}`;
const existing = store.state.leaveUsages.find((u) => u.id === id);
if (isLeave) {
const unit = cell.leaveUnit ?? 'full';
const hours = unit === 'hours' ? (cell.leaveHours ?? null) : null;
for (const u of store.state.leaveUsages) {
if (u.staffId === cell.staffId && u.date === cell.date && u.source === 'actual' && !u.cancelled) {
u.cancelled = true;
}
}
if (existing) {
existing.unit = unit;
existing.hours = hours;
existing.cancelled = false;
} else {
store.state.leaveUsages.push({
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
for (const u of store.state.leaveUsages) {
if (u.staffId === cell.staffId && u.date === cell.date && u.source !== 'manual' && !u.cancelled) {
u.cancelled = true;
}
}
}
}
};

// 実績の変更に有給取得を連動させる（FR-05-4 / FR-06）。手入力分は触らない
const syncActualLeaveUsage = (a: ActualCell) => {
const isLeave =
a.kind === 'leave' || (a.kind === 'work' && (a.leaveUnit === 'half' || a.leaveUnit === 'hours'));
const unit = a.leaveUnit ?? 'full';
const hours = unit === 'hours' ? (a.leaveHours ?? null) : null;
const activeAuto = store.state.leaveUsages.filter(
(u) => u.staffId === a.staffId && u.date === a.date && !u.cancelled && u.source !== 'manual',
);
if (isLeave && activeAuto.length === 1 && activeAuto[0].unit === unit && (activeAuto[0].hours ?? null) === hours) {
return;
}
for (const u of activeAuto) u.cancelled = true;
if (isLeave) {
store.state.leaveUsages.push({
id: `actual:${a.staffId}:${a.date}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
staffId: a.staffId,
date: a.date,
unit,
hours,
source: 'actual',
cancelled: false,
});
}
};

const server = createServer(async (req, res) => {
try {
const url = new URL(req.url?? '/', 'http://localhost');
const path = url.pathname;
const method = req.method?? 'GET';
const seg = path.split('/').filter(Boolean).map(decodeURIComponent);

// ---- 静的ページ（管理画面） ----
if (method === 'GET' && (path === '/' || path === '/admin')) {
const html = readFileSync(new URL('../../public/admin.html', import.meta.url), 'utf-8');
res.writeHead(200, { 'content-type': 'text/html; charset=utf-8'});
return res.end(html);
}
// ---- 静的ページ（職員側: 専用リンク / クエリパラメータ方式対応） ----
if (method === 'GET' && ((seg[0] === 's' && seg[1]) || path === '/staff.html')) {
const html = readFileSync(new URL('../../public/staff.html', import.meta.url), 'utf-8');
res.writeHead(200, { 'content-type': 'text/html; charset=utf-8'});
return res.end(html);
}

// ---- 認証（仮置き） ----
if (path === '/api/login' && method === 'POST') {
const body = await readBody(req);
if (body.password!== store.state.adminPassword) return send(res, 401, { error: 'パスワードが違います'});
const token = randomBytes(24).toString('base64url');
sessions.add(token);
return send(res, 200, { token});
}

// ---- 職員側（専用リンク） ----
if (seg[0] === 'api' && seg[1] === 'link') {
const staff = store.staffByToken(seg[2]?? '');
if (!staff) return send(res, 404, { error: 'リンクが無効です'});
// GET /api/link/:token
if (seg.length === 3 && method === 'GET') {
return send(res, 200, {
staff: { id: staff.id, name: staff.name, prescribedHoursPerDay: staff.prescribedHoursPerDay},
months: [...store.state.months]
.sort((a, b) => a.month.localeCompare(b.month))
.map((m) => ({ month: m.month, status: m.status, startDate: m.requestStartDate?? null, deadline: m.requestDeadline})),
});
}
// GET /api/link/:token/leave
if (seg[3] === 'leave' && method === 'GET') {
const asOf = url.searchParams.get('asOf')?? todayStr();
const rem = remainingDays(store.state.leaveGrants, store.state.leaveUsages, staff, asOf);
const fmt = formatRemainingLeave(rem, staff.prescribedHoursPerDay);
return send(res, 200, {
remainingDays: rem,
remainingText: fmt.text,
prescribedHoursPerDay: staff.prescribedHoursPerDay,
balances: grantBalances(store.state.leaveGrants, store.state.leaveUsages, staff, asOf).filter((b) => !b.expired),
usages: store.state.leaveUsages.filter((u) => u.staffId === staff.id && !u.cancelled),
});
}
// /api/link/:token/months/:month
if (seg[3] === 'months' && seg[4]) {
const month = seg[4];
const m = store.month(month);
if (!m) return send(res, 404, { error: '対象月がありません'});
if (method === 'GET') {
const closedDates = effectiveClosedFor(month);
const rawReq = store.state.requests.find((r) => r.staffId === staff.id && r.month === month)?? null;
const request = rawReq ? { ...rawReq, days: filterRequestDaysForClosed(month, rawReq.days, closedDates) } : null;
const myCells =
m.status === 'confirmed' || m.status === 'aggregated'
? m.cells.filter((c) => c.staffId === staff.id)
: [];
const isClosed = m.status !== 'collecting' || Boolean(m.requestDeadline && todayStr() > m.requestDeadline);
return send(res, 200, {
month: m.month,
status: m.status,
requestStartDate: m.requestStartDate?? null,
deadline: m.requestDeadline,
closedDates,
dayNotes: m.dayNotes ?? {},
isClosed,
patternMode: m.settingsSnapshot?.patternMode?? store.state.settings.patternMode,
shiftTypes: shiftTypesFor(m),
request,
mySchedule: myCells,
});
}
if (method === 'POST') {
const body = await readBody(req);
if (m.status!== 'collecting') return send(res, 409, { error: '希望の収集中ではありません'});
if (m.requestDeadline && todayStr() > m.requestDeadline)
return send(res, 409, { error: '締切を過ぎています'});
const closedDates = effectiveClosedFor(month);
const existing = store.state.requests.find((r) => r.staffId === staff.id && r.month === month);
const record: StaffRequest = {
staffId: staff.id,
month,
days: filterRequestDaysForClosed(month, (body.days ?? {}) as StaffRequest['days'], closedDates),
note: body.note?? '',
submittedAt: new Date().toISOString(),
};
if (existing) Object.assign(existing, record);
else store.state.requests.push(record);
store.save();
return send(res, 200, { ok: true});
}
}
return send(res, 404, { error: 'not found'});
}

// ---- 管理側（要ログイン） ----
if (seg[0] === 'api') {
const auth = req.headers.authorization?? '';
const token = auth.replace(/^Bearer /, '');
if (!sessions.has(token)) return send(res, 401, { error: 'ログインが必要です'});

// 設定
if (path === '/api/settings' && method === 'GET') {
return send(res, 200, { facilityName: store.state.facilityName, settings: store.state.settings, shiftTypes: store.state.shiftTypes});
}
if (path === '/api/settings' && method === 'PUT') {
const body = await readBody(req);
if (body.facilityName!== undefined) store.state.facilityName = body.facilityName;
if (body.settings) store.state.settings = body.settings;
if (body.shiftTypes) store.state.shiftTypes = body.shiftTypes;
store.save();
return send(res, 200, { ok: true});
}

// メール送信スタブの記録
if (path === '/api/mail-log' && method === 'GET') return send(res, 200, store.state.mailLog);

// 職員
const parseWeeklyTarget = (raw: unknown): number | null | undefined | 'INVALID' => {
if (raw === undefined) return undefined;
if (raw === null || raw === '') return null;
const n = Number(raw);
if (!Number.isInteger(n) || n < 1 || n > 7) return 'INVALID';
return n;
};
const parseEmploymentType = (raw: unknown, defaultValue?: EmploymentType): EmploymentType | undefined | 'INVALID' => {
if (raw === undefined || raw === null || raw === '') return defaultValue;
if (raw === 'fulltime' || raw === 'parttime') return raw;
return 'INVALID';
};
const parseDisplayOrder = (raw: unknown): number | null | undefined | 'INVALID' => {
if (raw === undefined) return undefined;
if (raw === null || raw === '') return null;
const n = Number(raw);
if (!Number.isFinite(n)) return 'INVALID';
return n;
};
if (path === '/api/staff' && method === 'GET') return send(res, 200, sortStaffForDisplay(store.state.staff));
if (path === '/api/staff' && method === 'POST') {
const body = await readBody(req);
const emp = parseEmploymentType(body.employmentType, 'fulltime');
if (emp === 'INVALID') return send(res, 400, { error: '雇用区分は fulltime または parttime を指定してください' });
const ord = parseDisplayOrder(body.displayOrder);
if (ord === 'INVALID') return send(res, 400, { error: '表示順は数値で入力してください' });
const wt = parseWeeklyTarget(body.weeklyWorkDaysTarget);
if (wt === 'INVALID') return send(res, 400, { error: '週あたり勤務日数の目安は 1〜7 の整数で入力してください' });
const isHelp = Boolean(body.isHelp);
const staff: Staff = {
id: store.newId(),
name: body.name,
email: body.email,
active: true,
employmentType: emp,
isHelp,
...(ord !== undefined ? { displayOrder: ord } : {}),
weekdayHours: body.weekdayHours?? {},
defaultShiftTypeId: body.defaultShiftTypeId?? null,
...(body.weekdayShiftTypeIds !== undefined ? { weekdayShiftTypeIds: body.weekdayShiftTypeIds } : {}),
...(body.groupId !== undefined ? { groupId: body.groupId } : {}),
publicHolidayTarget: emp === 'parttime' || isHelp ? 0 : (body.publicHolidayTarget?? 0),
...(wt !== undefined ? { weeklyWorkDaysTarget: wt } : {}),
prescribedHoursPerDay: body.prescribedHoursPerDay?? 8,
linkToken: store.newToken(),
linkEnabled: true,
linkIssuedAt: new Date().toISOString(),
linkDisabledAt: null,
};
store.state.staff.push(staff);
store.save();
return send(res, 201, staff);
}
if (path === '/api/staff/order' && method === 'PUT') {
const body = await readBody(req);
if (!Array.isArray(body?.orderedIds) || !body.orderedIds.every((id: unknown) => typeof id === 'string')) {
return send(res, 400, { error: 'orderedIds は職員IDの配列で指定してください' });
}
const byId = new Map(store.state.staff.map((s) => [s.id, s]));
body.orderedIds.forEach((id: string, idx: number) => {
const st = byId.get(id);
if (st) st.displayOrder = idx + 1;
});
store.save();
return send(res, 200, sortStaffForDisplay(store.state.staff));
}
if (seg[1] === 'staff' && seg[2]) {
const staff = store.staffById(seg[2]);
if (!staff) return send(res, 404, { error: '職員が見つかりません'});
if (seg.length === 3 && method === 'PUT') {
const body = await readBody(req);
const emp = parseEmploymentType(body.employmentType);
if (emp === 'INVALID') return send(res, 400, { error: '雇用区分は fulltime または parttime を指定してください' });
const ord = parseDisplayOrder(body.displayOrder);
if (ord === 'INVALID') return send(res, 400, { error: '表示順は数値で入力してください' });
const wt = parseWeeklyTarget(body.weeklyWorkDaysTarget);
if (wt === 'INVALID') return send(res, 400, { error: '週あたり勤務日数の目安は 1〜7 の整数で入力してください' });
const patch = { ...body };
if (wt !== undefined) patch.weeklyWorkDaysTarget = wt;
if (emp !== undefined) patch.employmentType = emp;
if (ord !== undefined) patch.displayOrder = ord;
if (body.isHelp !== undefined) patch.isHelp = Boolean(body.isHelp);
const nextEmp = patch.employmentType ?? staff.employmentType ?? 'fulltime';
const nextHelp = patch.isHelp ?? Boolean(staff.isHelp);
if (nextEmp === 'parttime' || nextHelp) patch.publicHolidayTarget = 0;
Object.assign(staff, patch, { id: staff.id, linkToken: staff.linkToken});
store.save();
return send(res, 200, staff);
}
if (seg[3] === 'delete-preview' && method === 'GET') {
const confirmedMonths = store.state.months
.filter(
(m) =>
(m.status === 'confirmed' || m.status === 'aggregated') &&
(m.cells.some((c) => c.staffId === staff.id) ||
store.state.actuals.some((a) => a.date.startsWith(m.month) && a.staffId === staff.id)),
)
.map((m) => m.month)
.sort();
return send(res, 200, { staffId: staff.id, name: staff.name, confirmedMonths });
}
if (seg.length === 3 && method === 'DELETE') {
const body = await readBody(req);
const pastNames = url.searchParams.get('pastNames') ?? body.pastNames ?? 'anonymize';
for (const m of store.state.months) {
if (m.status === 'confirmed' || m.status === 'aggregated') {
const inMonth =
m.cells.some((c) => c.staffId === staff.id) ||
store.state.actuals.some((a) => a.date.startsWith(m.month) && a.staffId === staff.id);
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
store.state.actuals = store.state.actuals.filter(
(a) => !(a.staffId === staff.id && a.date.startsWith(m.month)),
);
}
}
store.state.requests = store.state.requests.filter((r) => r.staffId !== staff.id);
store.state.leaveGrants = store.state.leaveGrants.filter((g) => g.staffId !== staff.id);
store.state.leaveUsages = store.state.leaveUsages.filter((u) => u.staffId !== staff.id);
store.state.staff = store.state.staff.filter((s) => s.id !== staff.id);
store.save();
return send(res, 200, { ok: true, pastNames });
}
if (seg[3] === 'link' && seg[4] === 'disable' && method === 'POST') {
staff.linkEnabled = false;
staff.linkDisabledAt = new Date().toISOString();
store.save();
return send(res, 200, staff);
}
if (seg[3] === 'link' && seg[4] === 'reissue' && method === 'POST') {
staff.linkToken = store.newToken();
staff.linkEnabled = true;
staff.linkIssuedAt = new Date().toISOString();
staff.linkDisabledAt = null;
store.save();
return send(res, 200, staff);
}
if (seg[3] === 'leave' && method === 'GET') {
const asOf = url.searchParams.get('asOf')?? todayStr();
const rem = remainingDays(store.state.leaveGrants, store.state.leaveUsages, staff, asOf);
const fmt = formatRemainingLeave(rem, staff.prescribedHoursPerDay);
return send(res, 200, {
remainingDays: rem,
remainingText: fmt.text,
prescribedHoursPerDay: staff.prescribedHoursPerDay,
balances: grantBalances(store.state.leaveGrants, store.state.leaveUsages, staff, asOf),
usages: store.state.leaveUsages.filter((u) => u.staffId === staff.id),
});
}
}

// 有給の付与・手入力取得
if (path === '/api/leave/grants' && method === 'POST') {
const body = await readBody(req);
const grant = makeGrant(store.newId(), body.staffId, body.grantedOn, body.days);
store.state.leaveGrants.push(grant);
store.save();
return send(res, 201, grant);
}
if (path === '/api/leave/usages' && method === 'POST') {
const body = await readBody(req);
const usage = {
id: store.newId(),
staffId: body.staffId,
date: body.date,
unit: body.unit?? 'full',
hours: body.hours?? null,
source: 'manual' as const,
cancelled: false,
};
store.state.leaveUsages.push(usage);
store.save();
return send(res, 201, usage);
}

// 月まわり
if (path === '/api/months' && method === 'GET') {
return send(res, 200, [...store.state.months].sort((a, b) => a.month.localeCompare(b.month)));
}
if (path === '/api/months' && method === 'POST') {
const body = await readBody(req);
if (typeof body.month !== 'string' || !/^\d{4}-\d{2}$/.test(body.month)) {
return send(res, 400, { error: '対象月は YYYY-MM 形式で入力してください'});
}
const parseOptDate = (raw: unknown, label: string): string | null | undefined | 'INVALID' => {
if (raw === undefined) return undefined;
if (raw === null) return null;
if (typeof raw !== 'string') return 'INVALID';
const t = raw.trim();
if (!t) return null;
return normalizeDateInput(t) ?? 'INVALID';
};
const rawStart = body.startDate !== undefined ? body.startDate : body.requestStartDate;
const rawDeadline = body.deadline !== undefined ? body.deadline : body.requestDeadline;
const parsedStart = parseOptDate(rawStart, '募集開始日');
const parsedDeadline = parseOptDate(rawDeadline, '募集締切日');
if (parsedStart === 'INVALID') return send(res, 400, { error: '募集開始日は YYYY-MM-DD 形式で入力してください' });
if (parsedDeadline === 'INVALID') return send(res, 400, { error: '募集締切日は YYYY-MM-DD 形式で入力してください' });
if (parsedStart && parsedDeadline && parsedStart > parsedDeadline) {
return send(res, 400, { error: '募集締切日は募集開始日以降の日付を指定してください' });
}
const m = store.ensureMonth(body.month);
if (parsedStart !== undefined) m.requestStartDate = parsedStart;
if (parsedDeadline !== undefined) m.requestDeadline = parsedDeadline;
store.save();
return send(res, 201, m);
}
if (seg[1] === 'months' && seg[2]) {
const month = seg[2];
const m = store.month(month);
if (!m) return send(res, 404, { error: '対象月がありません'});
const action = seg[3];

if (!action && method === 'GET') {
const monthStaff = staffForMonth(month);
const monthSettings = summarySettingsFor(m);
return send(res, 200, {
...m,
effectiveClosedDates: effectiveClosedFor(month),
closeOnSundays: closeOnSundaysFor(m),
unmet: m.cells.length? checkUnmet(m.cells, genInput(month)): [],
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
patternMode: m.settingsSnapshot?.patternMode ?? store.state.settings.patternMode,
shiftTypes: shiftTypesFor(m),
editedActuals: editedActualsFor(month),
});
}
if (action === 'open' && method === 'POST') {
if (m.status === 'confirmed' || m.status === 'aggregated') {
return send(res, 409, { error: '確定済みまたは集計済みの月は募集開始できません'});
}
const body = await readBody(req);
const parseOptDate = (raw: unknown): string | null | undefined | 'INVALID' => {
if (raw === undefined) return undefined;
if (raw === null) return null;
if (typeof raw !== 'string') return 'INVALID';
const t = raw.trim();
if (!t) return null;
return normalizeDateInput(t) ?? 'INVALID';
};
const rawStart = body.startDate !== undefined ? body.startDate : body.requestStartDate;
const rawDeadline = body.deadline !== undefined ? body.deadline : body.requestDeadline;
const parsedStart = parseOptDate(rawStart);
const parsedDeadline = parseOptDate(rawDeadline);
if (parsedStart === 'INVALID') return send(res, 400, { error: '募集開始日は YYYY-MM-DD 形式で入力してください' });
if (parsedDeadline === 'INVALID') return send(res, 400, { error: '募集締切日は YYYY-MM-DD 形式で入力してください' });
if (parsedStart && parsedDeadline && parsedStart > parsedDeadline) {
return send(res, 400, { error: '募集締切日は募集開始日以降の日付を指定してください' });
}
if (parsedStart !== undefined) m.requestStartDate = parsedStart;
if (parsedDeadline !== undefined) m.requestDeadline = parsedDeadline;
m.status = 'collecting';
const mail = sendMonthMails(m, 'open', baseUrlOf(req));
store.save();
return send(res, 200, { ok: true, ...mail});
}
if (action === 'reopen' && method === 'POST') {
if (m.status === 'confirmed' || m.status === 'aggregated') {
return send(res, 409, { error: '確定済みまたは集計済みの月は希望収集へ戻せません'});
}
m.status = 'collecting';
store.save();
return send(res, 200, { ok: true, status: m.status, requestStartDate: m.requestStartDate ?? null, requestDeadline: m.requestDeadline });
}
if (action === 'meta' && method === 'PUT') {
if (m.status === 'aggregated') return send(res, 409, { error: '集計済みの月は設定を変更できません' });
const body = await readBody(req);
const validSet = new Set(monthDates(month));
if (body.dayDate !== undefined) {
const d = typeof body.dayDate === 'string' ? normalizeDateInput(body.dayDate) : null;
if (!d || !validSet.has(d)) return send(res, 400, { error: '対象月の有効な日付を指定してください' });
if (body.isClosed !== undefined) {
if (m.status === 'confirmed') return send(res, 409, { error: '確定済みの月は休所日を変更できません' });
const nextClosed = new Set(m.closedDates ?? []);
if (body.isClosed) nextClosed.add(d);
else nextClosed.delete(d);
m.closedDates = [...nextClosed].sort();
}
if (body.note !== undefined) {
const nextNotes = { ...(m.dayNotes ?? {}) };
const trimmed = typeof body.note === 'string' ? body.note.trim().slice(0, 120) : '';
if (trimmed) nextNotes[d] = trimmed;
else delete nextNotes[d];
m.dayNotes = nextNotes;
}
}
if (body.closedDates !== undefined) {
if (m.status === 'confirmed') return send(res, 409, { error: '確定済みの月は休所日を変更できません' });
if (!Array.isArray(body.closedDates)) return send(res, 400, { error: 'closedDates は配列で指定してください' });
const nextClosed = new Set<string>();
for (const raw of body.closedDates) {
const d = typeof raw === 'string' ? normalizeDateInput(raw) : null;
if (!d || !validSet.has(d)) return send(res, 400, { error: '休所日の形式が不正です' });
nextClosed.add(d);
}
m.closedDates = [...nextClosed].sort();
}
if (body.dayNotes !== undefined && body.dayNotes && typeof body.dayNotes === 'object') {
const nextNotes: Record<string, string> = {};
for (const [k, v] of Object.entries(body.dayNotes as Record<string, unknown>)) {
const d = normalizeDateInput(k);
if (!d || !validSet.has(d)) continue;
if (typeof v === 'string' && v.trim()) nextNotes[d] = v.trim().slice(0, 120);
}
m.dayNotes = nextNotes;
}
store.save();
return send(res, 200, { closedDates: m.closedDates ?? [], effectiveClosedDates: effectiveClosedFor(month), dayNotes: m.dayNotes ?? {}, unmet: m.cells.length ? checkUnmet(m.cells, genInput(month)) : [] });
}
if (action === 'requests' && !seg[4] && method === 'GET') {
const closedDates = effectiveClosedFor(month);
return send(
res,
200,
sortStaffForDisplay(store.state.staff.filter((s) => s.active))
.map((s) => {
const r = store.state.requests.find((x) => x.staffId === s.id && x.month === month);
const filteredReq = r ? { ...r, days: filterRequestDaysForClosed(month, r.days, closedDates) } : null;
return { staffId: s.id, name: s.name, employmentType: s.employmentType ?? 'fulltime', isHelp: Boolean(s.isHelp), submitted:!!r?.submittedAt, submittedAt: r?.submittedAt?? null, request: filteredReq};
}),
);
}
if (action === 'requests' && seg[4] && method === 'PUT') {
if (m.status === 'confirmed' || m.status === 'aggregated') return send(res, 409, { error: '確定済み・集計済みの月の希望は編集できません' });
const st = store.staffById(seg[4]);
if (!st) return send(res, 404, { error: '職員が見つかりません' });
const body = await readBody(req);
const closedDates = effectiveClosedFor(month);
const filteredDays = filterRequestDaysForClosed(month, (body?.days && typeof body.days === 'object' ? body.days : {}) as StaffRequest['days'], closedDates);
const existing = store.state.requests.find((r) => r.staffId === st.id && r.month === month);
const record: StaffRequest = {
staffId: st.id,
month,
days: filteredDays,
note: typeof body?.note === 'string' ? body.note : '',
submittedAt: new Date().toISOString(),
};
if (existing) Object.assign(existing, record);
else store.state.requests.push(record);
store.save();
return send(res, 200, existing ?? record);
}
if (action === 'generate' && method === 'POST') {
if (m.status === 'confirmed' || m.status === 'aggregated') {
return send(res, 409, { error: '確定済みまたは集計済みの月は再生成できません。確定を取り消してから操作してください'});
}
const { cells, unmet} = generateDraft(genInput(month));
m.cells = cells;
m.status = 'editing';
store.save();
return send(res, 200, { cells, unmet});
}
if (action === 'cells' && seg[4] && seg[5] && method === 'PUT') {
if (m.status === 'confirmed' || m.status === 'aggregated') {
return send(res, 409, { error: '確定済みまたは集計済みの予定は編集できません。確定を取り消してから操作してください'});
}
const body = await readBody(req);
let cell = m.cells.find((c) => c.staffId === seg[4] && c.date === seg[5]);
if (!cell) {
const st = store.staffById(seg[4]);
if (!st || !seg[5].startsWith(`${month}-`)) return send(res, 404, { error: 'セルがありません'});
cell = { staffId: seg[4], date: seg[5], kind: 'off', start: null, end: null, shiftTypeId: null };
m.cells.push(cell);
}
Object.assign(cell, body, { staffId: cell.staffId, date: cell.date});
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
store.save();
const monthStaff = staffForMonth(month);
return send(res, 200, {
cell,
unmet: checkUnmet(m.cells, genInput(month)),
draftSummary: monthStaff.map((s) => summarizeDraft(m.cells, s, month, store.state.settings)),
});
}
if (action === 'days' && seg[4] && seg[5] === 'bulk-work' && method === 'PUT') {
if (m.status === 'confirmed' || m.status === 'aggregated') {
return send(res, 409, { error: '確定済みまたは集計済みの予定は編集できません。確定を取り消してから操作してください' });
}
const dateStr = seg[4];
if (!new Set(monthDates(month)).has(dateStr)) {
return send(res, 400, { error: '対象月の有効な日付（YYYY-MM-DD）を指定してください' });
}
const body = await readBody(req);
const isTime = (v: unknown): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v.trim());
if (!isTime(body?.start) || !isTime(body?.end) || toMinutes(body.start.trim()) >= toMinutes(body.end.trim())) {
return send(res, 400, { error: '開始時刻・終了時刻は HH:MM 形式で、開始 < 終了 を指定してください' });
}
const start = body.start.trim();
const end = body.end.trim();
const target = body?.target ?? 'all';
if (target !== 'all' && target !== 'fulltime' && target !== 'parttime') {
return send(res, 400, { error: '対象は all / fulltime / parttime のいずれかを指定してください' });
}
const shiftTypeId = typeof body?.shiftTypeId === 'string' && body.shiftTypeId ? body.shiftTypeId : null;
const staffMap = new Map(store.state.staff.map((s) => [s.id, s]));
let updatedCount = 0;
for (const cell of m.cells) {
if (cell.date !== dateStr || cell.kind !== 'work') continue;
const st = staffMap.get(cell.staffId);
if (!st) continue;
if (target === 'fulltime' && (st.isHelp || (st.employmentType ?? 'fulltime') !== 'fulltime')) continue;
if (target === 'parttime' && st.employmentType !== 'parttime') continue;
cell.start = start;
cell.end = end;
cell.shiftTypeId = shiftTypeId;
updatedCount += 1;
}
store.save();
const monthStaff = staffForMonth(month);
return send(res, 200, {
updatedCount,
cells: m.cells,
unmet: checkUnmet(m.cells, genInput(month)),
draftSummary: monthStaff.map((s) => summarizeDraft(m.cells, s, month, store.state.settings)),
});
}
if (action === 'confirm' && method === 'POST') {
if (m.status === 'aggregated') {
return send(res, 409, { error: '集計済みの月は再確定できません'});
}
m.status = 'confirmed';
m.confirmedAt = new Date().toISOString();
m.settingsSnapshot = {
patternMode: store.state.settings.patternMode,
breakTiers: structuredClone(store.state.settings.breakTiers),
shiftTypes: structuredClone(store.state.shiftTypes),
closeOnSundays: Boolean(store.state.settings.closeOnSundays),
};
const nameMap: Record<string, string> = { ...(m.staffNameMap ?? {}) };
const empMap: Record<string, EmploymentType> = { ...(m.staffEmploymentTypeMap ?? {}) };
const helpMap: Record<string, boolean> = { ...(m.staffIsHelpMap ?? {}) };
const orderMap: Record<string, number | null> = { ...(m.staffDisplayOrderMap ?? {}) };
for (const s of store.state.staff) {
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
// 実績の初期値は予定のコピー。再確定時は未修正セルのみ新予定で更新し、手修正済みセルは保持する（FR-06-1 / Q9案A）
for (const cell of m.cells) {
const existingActual = store.state.actuals.find((a) => a.staffId === cell.staffId && a.date === cell.date);
if (!existingActual) {
store.state.actuals.push({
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
syncScheduleLeaveUsages(month);
const mail = sendMonthMails(m, 'confirm', baseUrlOf(req));
store.save();
return send(res, 200, { ok: true, ...mail});
}
if (action === 'unconfirm' && method === 'POST') {
if (m.status !== 'confirmed') {
return send(res, 409, { error: '確定済みの月のみ確定を取り消せます'});
}
m.status = 'editing';
m.confirmedAt = null;
const editedActuals = editedActualsFor(month);
const editedKeys = new Set(editedActuals.map((e) => `${e.staffId}|${e.date}`));
for (const u of store.state.leaveUsages) {
if (u.date.startsWith(month) && u.source === 'schedule' && !editedKeys.has(`${u.staffId}|${u.date}`)) {
u.cancelled = true;
}
}
store.save();
return send(res, 200, { ok: true, preservedEditedActuals: editedActuals});
}
if (action === 'aggregate' && method === 'POST') {
if (m.status !== 'confirmed') {
return send(res, 409, { error: '確定済みの月のみ集計済みにできます'});
}
m.status = 'aggregated';
m.aggregatedAt = new Date().toISOString();
m.settingsSnapshot = {
patternMode: store.state.settings.patternMode,
breakTiers: structuredClone(store.state.settings.breakTiers),
shiftTypes: structuredClone(store.state.shiftTypes),
closeOnSundays: Boolean(store.state.settings.closeOnSundays),
};
store.save();
return send(res, 200, { ok: true, month: m});
}
if (action === 'actuals' && method === 'GET') {
return send(res, 200, store.state.actuals.filter((a) => a.date.startsWith(month)));
}
if (action === 'actuals' && seg[4] && seg[5] && method === 'PUT') {
if (m.status === 'aggregated') {
return send(res, 409, { error: '集計済みの月の実績は編集できません'});
}
const body = await readBody(req);
let a = store.state.actuals.find((x) => x.staffId === seg[4] && x.date === seg[5]);
if (!a) {
a = { staffId: seg[4], date: seg[5], kind: 'work', start: null, end: null, breakOverrideMinutes: null};
store.state.actuals.push(a);
}
Object.assign(a, body, { staffId: a.staffId, date: a.date, manuallyEdited: true});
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
syncActualLeaveUsage(a);
store.save();
return send(res, 200, a);
}
if (action === 'summary' && method === 'GET') {
const monthActuals = store.state.actuals.filter((a) => a.date.startsWith(month));
const summarySettings = summarySettingsFor(m);
const staffList = staffForMonth(month);
return send(res, 200, {
staff: staffList.map((s) => summarizeStaff(monthActuals, s, month, summarySettings)),
dailyHeadcount: dailyHeadcount(monthActuals, month),
});
}
if (action === 'export' && method === 'GET') {
const dates = monthDates(month);
const shiftMap = new Map(shiftTypesFor(m).map((t) => [t.id, t]));
const kindName = (kind: string) =>
kind === 'work'? '勤務': kind === 'publicHoliday'? '公休': kind === 'leave'? '有給': kind === 'absent'? '欠勤': '休み';
const effectiveClosed = effectiveClosedFor(month);
const closedSet = new Set(effectiveClosed);
const dayNotes = m.dayNotes ?? {};
const cellLabel = (kind: string, start: string | null, end: string | null, shiftTypeId?: string | null, note?: string | null, isClosed = false) => {
const n = note ? note.trim() : '';
if (kind === 'work') {
const st = shiftTypeId ? shiftMap.get(shiftTypeId) : undefined;
const timePart = `${start ?? ''}-${end ?? ''}`;
const base = st ? `${st.name}(${timePart})` : timePart;
return n ? `${n} ${base}` : base;
}
const base = kind === 'publicHoliday'? '公休': kind === 'leave'? '有給': kind === 'absent'? '欠勤': isClosed ? '休所' : '休み';
return n ? (kind === 'off' ? n : `${base}(${n})`) : base;
};
const staffList = staffForMonth(month);
const summarySettings = summarySettingsFor(m);
if (seg[4] === 'schedule.xlsx' || seg[4] === 'actuals.xlsx') {
const useActuals = seg[4] === 'actuals.xlsx';
const source: Record<string, { kind: string; start: string | null; end: string | null; shiftTypeId?: string | null; note?: string | null}> = {};
if (useActuals) {
for (const a of store.state.actuals.filter((x) => x.date.startsWith(month))) source[`${a.staffId}|${a.date}`] = a;
} else {
for (const c of m.cells) source[`${c.staffId}|${c.date}`] = c;
}
const hc = dailyHeadcount(useActuals ? store.state.actuals.filter((x) => x.date.startsWith(month)) : m.cells, month);
const rows: CellValue[][] = [['職員', ...dates.map((d) => dayWithWeekday(d))],
['備考', ...dates.map((d) => [closedSet.has(d) ? '休所' : '', dayNotes[d] ?? ''].filter(Boolean).join(' / '))],
...staffList.map((s) => [formatStaffDisplayName(s), ...dates.map((d) => {
const c = source[`${s.id}|${d}`];
const isClosed = closedSet.has(d);
return c? cellLabel(c.kind, c.start, c.end, c.shiftTypeId, c.note, isClosed): isClosed ? '休所' : '';
})]),
['出勤人数', ...dates.map((d) => (closedSet.has(d) ? '-' : (hc[d] ?? 0)))]];
const buf = makeXlsx(useActuals? '実績': '体制表', rows);
res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': `attachment; filename="${seg[4]}"`});
return res.end(buf);
}
if (seg[4] === 'summary.xlsx') {
const monthActuals = store.state.actuals.filter((a) => a.date.startsWith(month));
const summaries = staffList.map((s) => ({ staff: s, sum: summarizeStaff(monthActuals, s, month, summarySettings)}));
const rows: CellValue[][] = [['氏名', '実働時間(分)', '出勤日数', '勤務日数', '公休回数', '休み日数', '有給(全日)', '有給(半日)', '有給(時間)', '欠勤日数']];
for (const { staff: s, sum} of summaries) {
rows.push([formatStaffDisplayName(s), sum.totalActualMinutes, sum.attendanceDays, sum.workDays, sum.publicHolidays, sum.offDays, sum.leaveFullDays, sum.leaveHalfDays, sum.leaveHoursTotal, sum.absentDays]);
}
rows.push([]);
rows.push(['日ごとの出勤人数', ...dates.map((d) => dayWithWeekday(d))]);
const hc = dailyHeadcount(monthActuals, month);
rows.push(['出勤人数', ...dates.map((d) => (closedSet.has(d) ? '-' : (hc[d] ?? 0)))]);
rows.push([]);
rows.push(['勤務日ごとの明細']);
rows.push(['氏名', '日付', '区分', '開始', '終了', '休憩(分)', '実働(分)', '有給']);
for (const { staff: s, sum} of summaries) {
const sName = formatStaffDisplayName(s);
for (const d of sum.details) {
const leaveLabel = d.leaveUnit === 'full'? '全日': d.leaveUnit === 'half'? '半日': d.leaveUnit === 'hours'? `${d.leaveHours ?? 0}時間`: '';
rows.push([sName, d.date, kindName(d.kind), d.start ?? '', d.end ?? '', d.breakMinutes, d.actualMinutes, leaveLabel]);
}
}
const buf = makeXlsx('集計', rows);
res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-disposition': `attachment; filename="summary.xlsx"`});
return res.end(buf);
}
if (seg[4] === 'schedule.pdf' || seg[4] === 'actuals.pdf') {
const useActuals = seg[4] === 'actuals.pdf';
const monthActuals = store.state.actuals.filter((a) => a.date.startsWith(month));
const hc = dailyHeadcount(useActuals ? monthActuals : m.cells, month);
const buf = await makeSchedulePdf({
facilityName: store.state.facilityName,
month,
useActuals,
staffList,
cells: m.cells,
actuals: monthActuals,
dailyHeadcount: hc,
shiftTypes: shiftTypesFor(m),
closedDates: effectiveClosed,
dayNotes,
});
res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': `attachment; filename="${seg[4]}"`});
return res.end(buf);
}
if (seg[4] === 'summary.pdf') {
const monthActuals = store.state.actuals.filter((a) => a.date.startsWith(month));
const summaries = staffList.map((s) => summarizeStaff(monthActuals, s, month, summarySettings));
const hc = dailyHeadcount(monthActuals, month);
const buf = await makeSummaryPdf({
facilityName: store.state.facilityName,
month,
staffList,
summaries,
dailyHeadcount: hc,
closedDates: effectiveClosed,
});
res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="summary.pdf"'});
return res.end(buf);
}
if (seg[4] === 'print.html') {
// 土台段階のPDF代替（おたより土台と同じ扱い）。二進PDF生成は引き継ぎ時の実装項目（UD-05）
const useActuals = url.searchParams.get('source') === 'actuals';
const monthActuals = store.state.actuals.filter((a) => a.date.startsWith(month));
const hc = dailyHeadcount(useActuals ? monthActuals : m.cells, month);
const head = dates.map((d) => `<th>${dayWithWeekday(d)}${closedSet.has(d) ? '<br>休所' : ''}</th>`).join('');
const notesRow = `<tr><th>備考</th>${dates.map((d) => `<td>${escHtml([closedSet.has(d) ? '休所' : '', dayNotes[d] ?? ''].filter(Boolean).join(' / '))}</td>`).join('')}</tr>`;
const gridMap = useActuals
? new Map(monthActuals.map((a) => [`${a.staffId}|${a.date}`, a]))
: new Map(m.cells.map((c) => [`${c.staffId}|${c.date}`, c]));
const rowsHtml = staffList.map((s) => `<tr><th>${escHtml(formatStaffDisplayName(s))}</th>${dates.map((d) => {
const c = gridMap.get(`${s.id}|${d}`);
const isClosed = closedSet.has(d);
return `<td>${c? escHtml(cellLabel(c.kind, c.start, c.end, (c as ScheduleCell).shiftTypeId, c.note, isClosed)): isClosed ? '休所' : ''}</td>`;
}).join('')}</tr>`).join('');
const summaries = staffList.map((s) => ({ staff: s, sum: summarizeStaff(monthActuals, s, month, summarySettings)}));
const sumRows = summaries.map(({ staff: s, sum}) => {
return `<tr><th>${escHtml(formatStaffDisplayName(s))}</th><td>${Math.floor(sum.totalActualMinutes / 60)}時間${sum.totalActualMinutes % 60}分</td><td>${sum.attendanceDays}</td><td>${sum.publicHolidays}</td><td>${sum.offDays}</td><td>${sum.leaveFullDays + sum.leaveHalfDays * 0.5}日</td><td>${sum.leaveHoursTotal}時間</td><td>${sum.absentDays}</td></tr>`;
}).join('');
const detailRows = summaries.flatMap(({ staff: s, sum}) => {
const sName = formatStaffDisplayName(s);
return sum.details.map((d) => {
const leaveLabel = d.leaveUnit === 'full'? '全日': d.leaveUnit === 'half'? '半日': d.leaveUnit === 'hours'? `${d.leaveHours ?? 0}時間`: '';
return `<tr><td>${escHtml(sName)}</td><td>${escHtml(d.date)}</td><td>${escHtml(kindName(d.kind))}</td><td>${escHtml(d.start ?? '')}</td><td>${escHtml(d.end ?? '')}</td><td>${d.breakMinutes}分${d.breakOverridden? '（上書き）': ''}</td><td>${Math.floor(d.actualMinutes / 60)}時間${d.actualMinutes % 60}分</td><td>${escHtml(leaveLabel)}</td></tr>`;
});
}).join('');
const actualHc = dailyHeadcount(monthActuals, month);
const hcHeadRow = `<tr><th>日付</th>${dates.map((d) => `<th>${dayWithWeekday(d)}</th>`).join('')}</tr>`;
const hcCountRow = `<tr><th>出勤人数</th>${dates.map((d) => `<td>${closedSet.has(d) ? '-' : (actualHc[d] ?? 0)}</td>`).join('')}</tr>`;
const titleLabel = useActuals? '実績表': '体制表（予定）';
const html = `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><title>${escHtml(month)} ${titleLabel}・集計（印刷用）</title><style>body{font-family:sans-serif}table{border-collapse:collapse;font-size:11px;margin-bottom:12px}th,td{border:1px solid #999;padding:2px 4px;text-align:center}h1{font-size:16px}h2{font-size:13px}</style></head><body><h1>${escHtml(month)} ${titleLabel}</h1><table><tr><th>職員</th>${head}</tr>${notesRow}${rowsHtml}<tr><th>出勤人数</th>${dates.map((d) => `<td>${closedSet.has(d) ? '-' : (hc[d] ?? 0)}</td>`).join('')}</tr></table><h2>職員別集計（実績ベース）</h2><table><tr><th>氏名</th><th>実働時間</th><th>出勤日数</th><th>公休回数</th><th>休み日数</th><th>有給取得（日）</th><th>有給（時間）</th><th>欠勤日数</th></tr>${sumRows}</table><h2>日ごとの出勤人数（実績）</h2><table>${hcHeadRow}${hcCountRow}</table><h2>勤務日ごとの明細</h2><table><tr><th>氏名</th><th>日付</th><th>区分</th><th>開始</th><th>終了</th><th>休憩</th><th>実働</th><th>有給</th></tr>${detailRows}</table><p>このページをブラウザの印刷からPDFに保存できます（土台段階の代替）。</p></body></html>`;
res.writeHead(200, { 'content-type': 'text/html; charset=utf-8'});
return res.end(html);
}
return send(res, 404, { error: 'unknown export'});
}
}

return send(res, 404, { error: 'not found'});
}

return send(res, 404, { error: 'not found'});
} catch (e) {
return send(res, 500, { error: e instanceof Error? e.message: String(e)});
}
});

return server;
}
