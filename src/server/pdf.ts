// 二進PDF生成モジュール（FR-07-3 / UD-05・Q8）
// - 体制表PDF（予定版／実績版）：A4横向き、1か月（1〜31日）を1ページ幅に収めるグリッド表
// - 集計PDF：A4縦向き、職員別月次集計＋日ごとの出勤人数＋職員ごとの日別勤務明細

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import type { ActualCell, ScheduleCell, ShiftType, Staff } from '../domain/types.ts';
import type { StaffMonthlySummary } from '../domain/aggregate.ts';
import { formatStaffDisplayName, monthDates, todayJst, weekdayOf } from '../domain/dates.ts';

const WD = ['日', '月', '火', '水', '木', '金', '土'];
const KIND_JA: Record<string, string> = {
  work: '勤務',
  publicHoliday: '公休',
  leave: '有給',
  absent: '欠勤',
  off: '休み',
};

function resolveFontPath(): string {
  const candidates = [
    new URL('../../fonts/MPLUS1p-Regular.ttf', import.meta.url).pathname,
    new URL('../../../fonts/MPLUS1p-Regular.ttf', import.meta.url).pathname,
    join(process.cwd(), 'fonts/MPLUS1p-Regular.ttf'),
    join(process.cwd(), 'functions/fonts/MPLUS1p-Regular.ttf'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('日本語フォント MPLUS1p-Regular.ttf が見つかりません');
}

function collectPdf(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
}

function formatHm(min: number): string {
  return `${Math.floor(min / 60)}時間${min % 60}分`;
}

function shortTime(t: string | null): string {
  if (!t) return '';
  return t.replace(/^0/, '');
}

function cellLines(
  cell:
    | {
        kind: string;
        start: string | null;
        end: string | null;
        shiftTypeId?: string | null;
        leaveUnit?: string;
        leaveHours?: number;
        note?: string | null;
      }
    | undefined,
  shiftMap: Map<string, ShiftType>,
  isClosed = false,
): { text: string; bg: string } {
  if (!cell) return isClosed ? { text: '休所', bg: '#f5ebeb' } : { text: '', bg: '#ffffff' };
  const note = cell.note ? cell.note.trim() : '';
  if (cell.kind === 'work') {
    const st = cell.shiftTypeId ? shiftMap.get(cell.shiftTypeId) : undefined;
    const tm = `${shortTime(cell.start)}-${shortTime(cell.end)}`;
    const head = note && st ? `${note}/${st.name}` : note || (st ? st.name : '');
    const text = head ? `${head}\n${tm}` : `${shortTime(cell.start)}\n${shortTime(cell.end)}`;
    return { text, bg: '#ffffff' };
  }
  if (cell.kind === 'publicHoliday') return { text: note ? `公休\n${note}` : '公休', bg: '#e8f0e8' };
  if (cell.kind === 'leave') {
    const suf = cell.leaveUnit === 'half' ? '半' : cell.leaveUnit === 'hours' ? `${cell.leaveHours ?? 0}h` : '';
    const extra = suf || note;
    return { text: extra ? `有給\n${extra}` : '有給', bg: '#fdeeda' };
  }
  if (cell.kind === 'absent') return { text: note ? `欠勤\n${note}` : '欠勤', bg: '#f9dede' };
  return { text: note || (isClosed ? '休所' : '休み'), bg: isClosed ? '#f5ebeb' : '#eeeeee' };
}

export interface SchedulePdfInput {
  facilityName: string;
  month: string;
  useActuals: boolean;
  staffList: Staff[];
  cells: ScheduleCell[];
  actuals: ActualCell[];
  dailyHeadcount: Record<string, number>;
  shiftTypes: ShiftType[];
  closedDates?: string[];
  dayNotes?: Record<string, string>;
}

/** 体制表PDF（A4横向き、1か月を1ページ幅に収める） */
export function makeSchedulePdf(input: SchedulePdfInput): Promise<Buffer> {
  const fontPath = resolveFontPath();
  const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 24 });
  const done = collectPdf(doc);
  doc.registerFont('jp', fontPath);
  doc.font('jp');

  const dates = monthDates(input.month);
  const closedSet = new Set(input.closedDates ?? []);
  const dayNotes = input.dayNotes ?? {};
  const shiftMap = new Map(input.shiftTypes.map((t) => [t.id, t]));
  const gridMap = new Map<string, ScheduleCell | ActualCell>();
  if (input.useActuals) {
    for (const a of input.actuals) gridMap.set(`${a.staffId}|${a.date}`, a);
  } else {
    for (const c of input.cells) gridMap.set(`${c.staffId}|${c.date}`, c);
  }

  const pageWidth = doc.page.width - 48; // 841.89 - 48 = 793.89
  const pageBottom = doc.page.height - 24;
  const nameW = 82;
  const dayW = (pageWidth - nameW) / dates.length;
  const headerH = 24;
  const noteH = 22;
  const rowH = 22;
  const titleLabel = input.useActuals ? '実績表' : '体制表（予定）';
  const facilityPrefix = input.facilityName ? `${input.facilityName} / ` : '';

  const drawTitleAndHeader = (): number => {
    doc.fillColor('#222222').fontSize(12).text(`${facilityPrefix}${input.month} ${titleLabel}`, 24, 20, { continued: true });
    doc.fontSize(8).fillColor('#666666').text(`   出力日: ${todayJst()}`, { align: 'right' });

    const y = 42;
    doc.lineWidth(0.5).strokeColor('#888888');
    doc.rect(24, y, nameW, headerH).fillAndStroke('#eef4ee', '#888888');
    doc.fillColor('#222222').fontSize(8).text('職員', 26, y + 7, { width: nameW - 4, align: 'center' });

    dates.forEach((d, idx) => {
      const x = 24 + nameW + idx * dayW;
      const wd = weekdayOf(d);
      const isClosed = closedSet.has(d);
      const bg = isClosed ? '#f3e2e2' : wd === 0 ? '#fbeaea' : wd === 6 ? '#eaf1fb' : '#eef4ee';
      doc.rect(x, y, dayW, headerH).fillAndStroke(bg, '#888888');
      doc.fillColor('#222222').fontSize(6).text(`${Number(d.slice(8))}\n（${WD[wd]}）`, x + 0.5, y + 3, {
        width: dayW - 1,
        align: 'center',
        lineGap: 0,
      });
    });

    const ny = y + headerH;
    doc.rect(24, ny, nameW, noteH).fillAndStroke('#f8f8f5', '#888888');
    doc.fillColor('#444444').fontSize(7).text('備考', 26, ny + 6, { width: nameW - 4, align: 'center' });
    dates.forEach((d, idx) => {
      const x = 24 + nameW + idx * dayW;
      const isClosed = closedSet.has(d);
      const noteText = [isClosed ? '休所' : '', dayNotes[d] ?? ''].filter(Boolean).join('\n');
      doc.rect(x, ny, dayW, noteH).fillAndStroke(isClosed ? '#f9efef' : '#fafaf7', '#888888');
      if (noteText) {
        doc.fillColor('#333333').fontSize(5).text(noteText, x + 0.5, ny + 2, {
          width: dayW - 1,
          height: noteH - 3,
          align: 'center',
          lineGap: 0,
        });
      }
    });
    return ny + noteH;
  };

  let y = drawTitleAndHeader();

  for (const st of input.staffList) {
    if (y + rowH > pageBottom - rowH) {
      doc.addPage({ size: 'A4', layout: 'landscape', margin: 24 });
      doc.font('jp');
      y = drawTitleAndHeader();
    }
    doc.rect(24, y, nameW, rowH).fillAndStroke('#ffffff', '#aaaaaa');
    doc.fillColor('#222222').fontSize(7).text(formatStaffDisplayName(st), 27, y + 6, {
      width: nameW - 6,
      height: rowH - 4,
      ellipsis: true,
    });
    dates.forEach((d, idx) => {
      const x = 24 + nameW + idx * dayW;
      const c = gridMap.get(`${st.id}|${d}`);
      const info = cellLines(c, shiftMap, closedSet.has(d));
      doc.rect(x, y, dayW, rowH).fillAndStroke(info.bg, '#aaaaaa');
      if (info.text) {
        doc.fillColor('#222222').fontSize(5.5).text(info.text, x + 0.5, y + 3, {
          width: dayW - 1,
          height: rowH - 3,
          align: 'center',
          lineGap: 0,
        });
      }
    });
    y += rowH;
  }

  // 最下行: 出勤人数
  if (y + rowH > pageBottom) {
    doc.addPage({ size: 'A4', layout: 'landscape', margin: 24 });
    doc.font('jp');
    y = drawTitleAndHeader();
  }
  doc.rect(24, y, nameW, rowH).fillAndStroke('#eef4ee', '#888888');
  doc.fillColor('#222222').fontSize(7).text('出勤人数', 26, y + 6, { width: nameW - 4, align: 'center' });
  dates.forEach((d, idx) => {
    const x = 24 + nameW + idx * dayW;
    const isClosed = closedSet.has(d);
    doc.rect(x, y, dayW, rowH).fillAndStroke(isClosed ? '#f9efef' : '#f6faf6', '#888888');
    doc.fillColor('#222222').fontSize(7).text(isClosed ? '-' : String(input.dailyHeadcount[d] ?? 0), x + 1, y + 6, {
      width: dayW - 2,
      align: 'center',
    });
  });

  doc.end();
  return done;
}

export interface SummaryPdfInput {
  facilityName: string;
  month: string;
  staffList: Staff[];
  summaries: StaffMonthlySummary[];
  dailyHeadcount: Record<string, number>;
  closedDates?: string[];
}

/** 集計PDF（A4縦向き、職員別月次集計＋日ごとの出勤人数＋勤務日ごとの明細） */
export function makeSummaryPdf(input: SummaryPdfInput): Promise<Buffer> {
  const fontPath = resolveFontPath();
  const doc = new PDFDocument({ size: 'A4', layout: 'portrait', margin: 28 });
  const done = collectPdf(doc);
  doc.registerFont('jp', fontPath);
  doc.font('jp');

  const margin = 28;
  const pageW = doc.page.width - margin * 2; // 595.28 - 56 = 539.28
  const pageBottom = doc.page.height - margin;
  const facilityPrefix = input.facilityName ? `${input.facilityName} / ` : '';
  const nameMap = new Map(input.staffList.map((s) => [s.id, formatStaffDisplayName(s)]));

  const ensureSpace = (neededH: number, onNewPage?: () => void) => {
    if (y + neededH > pageBottom) {
      doc.addPage({ size: 'A4', layout: 'portrait', margin });
      doc.font('jp');
      y = margin;
      if (onNewPage) onNewPage();
    }
  };

  const drawRow = (cols: { w: number; text: string; align?: 'left' | 'center' | 'right' }[], yPos: number, h: number, bg = '#ffffff', fontSize = 8) => {
    let x = margin;
    doc.lineWidth(0.5);
    for (const col of cols) {
      doc.rect(x, yPos, col.w, h).fillAndStroke(bg, '#999999');
      doc.fillColor('#222222').fontSize(fontSize).text(col.text, x + 3, yPos + 4, {
        width: col.w - 6,
        height: h - 4,
        align: col.align ?? 'center',
        ellipsis: true,
      });
      x += col.w;
    }
  };

  let y = margin;
  doc.fillColor('#222222').fontSize(13).text(`${facilityPrefix}${input.month} 月次集計（実績ベース）`, margin, y);
  doc.fontSize(8).fillColor('#666666').text(`出力日: ${todayJst()}`, margin, y + 3, { width: pageW, align: 'right' });
  y += 24;

  // セクション1: 職員別集計表
  doc.fillColor('#222222').fontSize(10).text('1. 職員別集計', margin, y);
  y += 16;
  const sumWidths = [90, 68, 46, 46, 38, 38, 54, 54, 57, 48]; // 合計 539
  const drawSumHeader = () => {
    drawRow(
      [
        { w: sumWidths[0], text: '氏名', align: 'left' },
        { w: sumWidths[1], text: '実働時間' },
        { w: sumWidths[2], text: '出勤日数' },
        { w: sumWidths[3], text: '勤務日数' },
        { w: sumWidths[4], text: '公休' },
        { w: sumWidths[5], text: '休み' },
        { w: sumWidths[6], text: '有給(全日)' },
        { w: sumWidths[7], text: '有給(半日)' },
        { w: sumWidths[8], text: '有給(時間)' },
        { w: sumWidths[9], text: '欠勤' },
      ],
      y,
      18,
      '#eef4ee',
      7,
    );
    y += 18;
  };
  drawSumHeader();
  for (const s of input.summaries) {
    ensureSpace(18, drawSumHeader);
    drawRow(
      [
        { w: sumWidths[0], text: nameMap.get(s.staffId) ?? s.staffId, align: 'left' },
        { w: sumWidths[1], text: formatHm(s.totalActualMinutes) },
        { w: sumWidths[2], text: String(s.attendanceDays) },
        { w: sumWidths[3], text: String(s.workDays) },
        { w: sumWidths[4], text: String(s.publicHolidays) },
        { w: sumWidths[5], text: String(s.offDays ?? 0) },
        { w: sumWidths[6], text: String(s.leaveFullDays) },
        { w: sumWidths[7], text: String(s.leaveHalfDays) },
        { w: sumWidths[8], text: `${s.leaveHoursTotal}h` },
        { w: sumWidths[9], text: String(s.absentDays) },
      ],
      y,
      18,
      '#ffffff',
      7,
    );
    y += 18;
  }

  y += 14;
  ensureSpace(70);
  doc.fillColor('#222222').fontSize(10).text('2. 日ごとの出勤人数（実績）', margin, y);
  y += 16;

  const dates = monthDates(input.month);
  const closedSet = new Set(input.closedDates ?? []);
  const chunks = [dates.slice(0, 16), dates.slice(16)];
  for (const chunk of chunks) {
    if (!chunk.length) continue;
    ensureSpace(38);
    const labelW = 55;
    const cellW = (pageW - labelW) / chunk.length;
    drawRow(
      [{ w: labelW, text: '日付' }, ...chunk.map((d) => ({ w: cellW, text: `${Number(d.slice(8))}（${WD[weekdayOf(d)]}）` }))],
      y,
      18,
      '#eef4ee',
      5.8,
    );
    y += 18;
    drawRow(
      [{ w: labelW, text: '出勤人数' }, ...chunk.map((d) => ({ w: cellW, text: closedSet.has(d) ? '-' : String(input.dailyHeadcount[d] ?? 0) }))],
      y,
      16,
      '#ffffff',
      7.5,
    );
    y += 20;
  }

  y += 10;
  ensureSpace(40);
  doc.fillColor('#222222').fontSize(10).text('3. 勤務日ごとの明細', margin, y);
  y += 16;

  const detWidths = [86, 60, 65, 65, 90, 95, 78]; // 合計 539
  for (const s of input.summaries) {
    const sName = nameMap.get(s.staffId) ?? s.staffId;
    ensureSpace(50);
    doc.fillColor('#222222').fontSize(9).text(`■ ${sName}`, margin, y);
    y += 14;

    const drawDetHeader = () => {
      drawRow(
        [
          { w: detWidths[0], text: '日付' },
          { w: detWidths[1], text: '区分' },
          { w: detWidths[2], text: '開始' },
          { w: detWidths[3], text: '終了' },
          { w: detWidths[4], text: '休憩' },
          { w: detWidths[5], text: '実働' },
          { w: detWidths[6], text: '有給' },
        ],
        y,
        16,
        '#eef4ee',
        7.5,
      );
      y += 16;
    };
    drawDetHeader();

    if (!s.details.length) {
      ensureSpace(16, drawDetHeader);
      drawRow([{ w: pageW, text: '明細なし', align: 'center' }], y, 16, '#ffffff', 7.5);
      y += 20;
      continue;
    }

    for (const d of s.details) {
      ensureSpace(16, drawDetHeader);
      const leaveLabel =
        d.leaveUnit === 'full' ? '全日' : d.leaveUnit === 'half' ? '半日' : d.leaveUnit === 'hours' ? `${d.leaveHours ?? 0}時間` : '';
      drawRow(
        [
          { w: detWidths[0], text: d.date },
          { w: detWidths[1], text: KIND_JA[d.kind] ?? d.kind },
          { w: detWidths[2], text: d.start ?? '' },
          { w: detWidths[3], text: d.end ?? '' },
          { w: detWidths[4], text: `${d.breakMinutes}分${d.breakOverridden ? '(上書)' : ''}` },
          { w: detWidths[5], text: formatHm(d.actualMinutes) },
          { w: detWidths[6], text: leaveLabel },
        ],
        y,
        16,
        '#ffffff',
        7.5,
      );
      y += 16;
    }
    y += 8;
  }

  doc.end();
  return done;
}
