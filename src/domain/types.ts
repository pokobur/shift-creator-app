// ドメインの型定義。要件定義書 v1.1 第7章（データ項目の概要）に対応する。
// 土台段階では永続化方式に依存しない形で保持し、本番構成（Firebase等）への引き継ぎ時に移行する。

export type DateStr = string; // 'YYYY-MM-DD'
export type TimeStr = string; // 'HH:MM'

export type EmploymentType = 'fulltime' | 'parttime';

export interface GroupDef {
  id: string;
  name: string;
}

export interface FacilitySettings {
  // 勤務パターンの方式: 'weekdayHours' = 曜日別の基本時間（方式A） / 'shiftTypes' = シフト種別割当（方式B）
  patternMode: 'weekdayHours' | 'shiftTypes';
  // 連勤上限（連続勤務日数）
  maxConsecutiveWorkDays: number;
  // 休憩の段階ルール: 勤務分数が overMinutes を「超えたら」 breakMinutes を控除する（FR-07-1）
  breakTiers: { overMinutes: number; breakMinutes: number }[];
  // 必要人数: 曜日(0=日..6=土) × 時間帯ラベル -> 必要人数（FR-03-1）
  requiredStaffing: Record<number, Record<string, number>>;
  // 時間帯の定義（ラベルと区間）
  timeSlots: { label: string; start: TimeStr; end: TimeStr }[];
  // クラス・グループ別設定を使うか（FR-03-2）
  useGroups: boolean;
  // グループ一覧とグループ別必要人数（groupId -> weekday -> slotLabel -> count）
  groups?: GroupDef[];
  groupRequiredStaffing?: Record<string, Record<number, Record<string, number>>>;
  // 日曜を自動で休所にするか（施設設定。初期値はON）
  closeOnSundays?: boolean;
}

export interface ShiftType {
  id: string;
  name: string; // 例: 早番
  start: TimeStr;
  end: TimeStr;
}

export interface Staff {
  id: string;
  name: string;
  email: string;
  active: boolean; // 在職中か
  employmentType?: EmploymentType; // 雇用区分（未設定は常勤 'fulltime'）
  isHelp?: boolean; // ヘルプ職員（常に最下段表示・「（ヘルプ）」付与）
  displayOrder?: number | null; // 同一区分内での手動並び順（小さいほど上）
  // 方式A: 曜日(0=日..6=土) -> 基本勤務時間。null はその曜日は勤務なし
  weekdayHours: Record<number, { start: TimeStr; end: TimeStr } | null>;
  // 方式Bで使う場合の基準シフト種別ID（後方互換用）
  defaultShiftTypeId: string | null;
  // 方式Bの曜日別シフト種別ID（0=日..6=土。nullは休み）（Q10）
  weekdayShiftTypeIds?: Record<number, string | null>;
  // 所属グループID（1職員＝1グループ）（FR-03-2 / Q10）
  groupId?: string | null;
  // 公休の目標日数（月あたり）
  publicHolidayTarget: number;
  // 週あたり勤務日数の目安（任意: 1〜7。設定時は週ごとの勤務日数を目安へ近づける）
  weeklyWorkDaysTarget?: number | null;
  // 1日の所定労働時間（時間）。有給の時間単位換算の基準（FR-05-3）
  prescribedHoursPerDay: number;
  // 専用リンク（FR-01-2）
  linkToken: string;
  linkEnabled: boolean;
  linkIssuedAt?: string | null;
  linkDisabledAt?: string | null;
}

export type RequestKind = 'off' | 'available' | 'leave';

export interface StaffRequest {
  staffId: string;
  month: string; // 'YYYY-MM'
  // 日 -> 指定。'available' の場合は勤務できる時間帯を持つ
  days: Record<number, { kind: RequestKind; start?: TimeStr; end?: TimeStr }>;
  note: string; // 備考（自由記述。強弱は付けない: FR-02-2）
  submittedAt: string | null; // ISO日時。null は未提出
}

export type CellKind = 'work' | 'publicHoliday' | 'leave' | 'off';

export interface ScheduleCell {
  staffId: string;
  date: DateStr;
  kind: CellKind;
  start: TimeStr | null; // kind='work' のとき勤務時間
  end: TimeStr | null;
  shiftTypeId: string | null; // 方式Bのとき
  // 有給の単位（kind='leave' のとき）: 'full' | 'half' | 時間単位は hours で表す
  leaveUnit?: 'full' | 'half' | 'hours';
  leaveHours?: number; // leaveUnit='hours' のときの時間数。'half' の併用（半日有給＋残り勤務）は実績側で扱う
  note?: string | null; // 日別例外ラベル（研修・振休・ヘルプ等）
}

export interface MailSendResult {
  staffId: string;
  name: string;
  email: string;
  ok: boolean;
  error?: string;
}

export interface MonthMailBatch {
  kind: 'open' | 'confirm';
  at: string;
  results: MailSendResult[];
}

export interface MonthSchedule {
  month: string; // 'YYYY-MM'
  status: 'collecting' | 'editing' | 'confirmed' | 'aggregated';
  requestStartDate?: string | null; // 'YYYY-MM-DD'
  requestDeadline: string | null; // 'YYYY-MM-DD'
  closedDates?: DateStr[]; // 休所日（全員休み・必要人数判定から除外）
  dayNotes?: Record<DateStr, string>; // 日ごとの施設側備考（始業式・研修等）
  cells: ScheduleCell[]; // 予定（確定した体制表）
  confirmedAt: string | null;
  aggregatedAt?: string | null;
  settingsSnapshot?: {
    patternMode: FacilitySettings['patternMode'];
    breakTiers: FacilitySettings['breakTiers'];
    shiftTypes: ShiftType[];
    closeOnSundays?: boolean;
  } | null;
  staffNameMap?: Record<string, string>;
  staffEmploymentTypeMap?: Record<string, EmploymentType>;
  staffIsHelpMap?: Record<string, boolean>;
  staffDisplayOrderMap?: Record<string, number | null>;
  mailResults?: MonthMailBatch[];
}

export interface ActualCell {
  staffId: string;
  date: DateStr;
  kind: CellKind | 'absent'; // 実績では欠勤がありうる
  start: TimeStr | null;
  end: TimeStr | null;
  breakOverrideMinutes: number | null; // 休憩の個別上書き（FR-07-1）
  leaveUnit?: 'full' | 'half' | 'hours';
  leaveHours?: number;
  note?: string | null;
  manuallyEdited?: boolean;
}

export interface LeaveGrant {
  id: string;
  staffId: string;
  grantedOn: DateStr; // 付与日
  days: number; // 付与日数
  // 有効期限は付与日から2年（FR-05-2）。expiresOn は「この日まで有効」な日付
  expiresOn: DateStr;
}

export interface LeaveUsage {
  id: string;
  staffId: string;
  date: DateStr;
  unit: 'full' | 'half' | 'hours';
  hours: number | null; // unit='hours' のとき
  source: 'schedule' | 'manual' | 'actual'; // 由来（FR-05-4）
  cancelled: boolean;
}

export interface UnmetItem {
  kind: 'staffing' | 'publicHoliday' | 'consecutive';
  date?: DateStr;
  slotLabel?: string;
  groupId?: string;
  groupName?: string;
  staffId?: string;
  detail: string;
}
