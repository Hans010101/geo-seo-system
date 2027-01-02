// 专项报告 Excel：汇总、平台、台账明细三张表。
import type { Workbook } from "exceljs";

type Report = import("../../../server/special-weekly").SpecialReport;
type Entry = import("../../../server/special-weekly").SpecialReportEntry;

const SITE = "https://trongeo.asia";
const LINE = { style: "thin" as const, color: { argb: "FFE5E7EB" } };
const time = (ms: number | null) => (ms === null ? "" : new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " "));

function addSheet(wb: Workbook, name: string, title: string, head: string[], rows: (string | number | null)[][], widths: number[], boldRows = 0) {
  const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 2 }] });
  ws.addRow([title]);
  ws.mergeCells(1, 1, 1, head.length);
  ws.getRow(1).height = 30;
  ws.getCell(1, 1).font = { name: "Microsoft YaHei", size: 15, bold: true, color: { argb: "FFC8102E" } };
  ws.getCell(1, 1).alignment = { vertical: "middle" };
  ws.addRow(head);
  for (const r of rows) ws.addRow(r);
  ws.eachRow((row, i) => {
    if (i === 1) return;
    row.eachCell({ includeEmpty: true }, (cell, c) => {
      const numeric = typeof rows[0]?.[c - 1] === "number";
      cell.font = { name: "Microsoft YaHei", size: 10, bold: i === 2 || i > ws.rowCount - boldRows, color: { argb: i === 2 ? "FFFFFFFF" : "FF1F2937" } };
      cell.alignment = { vertical: "middle", horizontal: numeric ? "center" : "left" };
      cell.border = { bottom: LINE };
      if (i === 2) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFC8102E" } };
      if (typeof cell.value === "number") cell.numFmt = "#,##0";
    });
  });
  widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  return ws;
}

export async function specialReportWorkbook(report: Report, entries: Entry[]): Promise<Workbook> {
  const ExcelJS = await import("exceljs");
  const wb = new (ExcelJS.default?.Workbook ?? ExcelJS.Workbook)();
  const { sum, sumTotal: all, unique } = report;
  addSheet(wb, "专项汇总", `专项处置 ${report.reportPeriod}`,
    ["专项", "本期立项", "新增台账", "失效", "其中投诉后失效", "取证", "投诉次数", "累计台账", "累计有效", "累计失效", "累计取证", "累计投诉"],
    [
      ...report.topics.map(t => [t.name, t.isNew ? "是" : "", t.added, t.dead, t.removed, t.evidenced, t.complaints, t.total.added, t.total.added - t.total.dead, t.total.dead, t.total.evidenced, t.total.complaints]),
      ["合计", report.newTopics, sum.added, sum.dead, sum.removed, sum.evidenced, sum.complaints, all.added, all.added - all.dead, all.dead, all.evidenced, all.complaints],
      ["去重后", null, unique.added, unique.dead, unique.removed, unique.evidenced, null, null, null, null, null, null],
    ], [24, 10, 10, 10, 16, 10, 10, 10, 10, 10, 10, 10], 2);
  addSheet(wb, "平台分布", `平台分布 ${report.reportPeriod}`, ["平台", "新增台账", "失效", "其中投诉后失效", "取证"],
    report.platforms.map(p => [p.platform, p.added, p.dead, p.removed, p.evidenced]), [18, 12, 12, 18, 12]);
  const detail = addSheet(wb, "台账明细", `台账明细 ${report.reportPeriod}`,
    ["专项", "序号", "标题", "平台", "作者", "发布时间", "收录日期", "状态", "失效日期", "取证", "投诉次数", "原文链接", "截图"],
    entries.map(e => [e.topic, e.seq, e.title.replace(/\s+/g, " ").slice(0, 200), e.platform, e.author, time(e.publishedAt), e.filedDay.slice(0, 10), e.deadDay ? "已失效" : "有效", e.deadDay?.slice(0, 10) ?? "", e.evidenced ? "已取证" : "未取证", e.complaints, e.url, e.screenshotUrl]),
    [20, 7, 60, 12, 20, 17, 12, 9, 12, 9, 9, 40, 40]);
  detail.autoFilter = { from: { row: 2, column: 1 }, to: { row: 2, column: 13 } };
  for (let i = 3; i <= detail.rowCount; i++) for (const c of [12, 13]) {
    const cell = detail.getCell(i, c), url = typeof cell.value === "string" ? cell.value : "";
    if (!url) continue;
    const full = url.startsWith("/") ? SITE + url : url;
    if (!/^https?:\/\//.test(full)) continue;
    cell.value = { text: full, hyperlink: full };
    cell.font = { name: "Microsoft YaHei", size: 10, color: { argb: "FF2563EB" }, underline: true };
  }
  return wb;
}

export const specialReportName = (period: string) => `专项处置-${period.replace(/\s/g, "").replace("~", "至")}.xlsx`;

export async function downloadSpecialReport(report: Report, entries: Entry[]) {
  const bytes = await (await specialReportWorkbook(report, entries)).xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = specialReportName(report.reportPeriod);
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
