// A4 "report edition" PDF for the 舆情 / GEO / 行业 reports: a copy of the on-page report laid out at a
// fixed width under a branded title block, cut into pages between blocks (not through a line of text
// or a small card), with a page number in every footer. Elements marked data-pdf-skip (download
// buttons) are left out.

export type ReportPdfMeta = {
  title: string; // e.g. "GEO 月报"
  period: string; // e.g. "2026-11-01 ~ 2026-11-30"
  generatedAt?: number | null; // epoch ms
};

const LAYOUT_WIDTH = 940; // CSS px the copy is laid out at: ~1.0 px → 0.2 mm on A4, body text ≈ 10 pt
const PAGE = { w: 210, h: 297, side: 12, top: 12, bottom: 16 }; // mm
const RED = "#C8102E";

const bjDateTime = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " ");

function titleBlock(meta: ReportPdfMeta): HTMLElement {
  const block = document.createElement("div");
  block.style.cssText = `padding:0 0 14px;margin-bottom:18px;border-bottom:2px solid ${RED};font-family:inherit;`;
  block.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#6b7280;letter-spacing:.04em">
      <span style="color:${RED};font-weight:700;letter-spacing:.08em">TRON GEO</span>
      <span>${meta.generatedAt ? `生成于 ${bjDateTime(meta.generatedAt)}（北京时间）` : ""}</span>
    </div>
    <div style="margin-top:10px;font-size:26px;font-weight:700;color:#111827;line-height:1.3"></div>
    <div style="margin-top:4px;font-size:14px;color:#4b5563"></div>`;
  const [, title, period] = Array.from(block.children) as HTMLElement[];
  title.textContent = meta.title;
  period.textContent = `报告周期：${meta.period}`;
  return block;
}

/** Copy the report into an off-screen, fixed-width sheet the PDF is drawn from. */
function buildSheet(source: HTMLElement, meta: ReportPdfMeta): HTMLElement {
  const sheet = document.createElement("div");
  sheet.style.cssText = `position:fixed;left:-20000px;top:0;width:${LAYOUT_WIDTH}px;padding:28px 32px 8px;background:#fff;color:#111827;`;
  const style = document.createElement("style");
  style.textContent = `
    .pdf-sheet [data-pdf-skip]{display:none!important}
    .pdf-sheet a{color:inherit;text-decoration:none}
    .pdf-sheet .shadow,.pdf-sheet .shadow-sm,.pdf-sheet .shadow-md{box-shadow:none!important}`;
  sheet.className = "pdf-sheet";
  const copy = source.cloneNode(true) as HTMLElement;
  // A report that is one big card on screen should not draw a frame broken across pages.
  copy.style.border = "none";
  copy.style.boxShadow = "none";
  sheet.append(style, titleBlock(meta), copy);
  document.body.appendChild(sheet);
  // Charts stretch to their box, so in a wider sheet they would grow (fonts too). Hold each at the
  // size it has on screen, shrinking it only if the sheet's column is narrower.
  const shown = source.querySelectorAll<SVGSVGElement>("svg.recharts-surface");
  copy.querySelectorAll<SVGSVGElement>("svg.recharts-surface").forEach((svg, i) => {
    const r = shown[i]?.getBoundingClientRect();
    if (!r?.width || !r.height) return;
    svg.style.width = `${r.width}px`;
    svg.style.height = "auto";
    svg.style.maxWidth = "100%";
    svg.style.aspectRatio = `${r.width} / ${r.height}`;
    for (let el = svg.parentElement; el && el !== copy; el = el.parentElement) {
      if (!el.classList.contains("recharts-wrapper") && !el.classList.contains("recharts-responsive-container")) break;
      el.style.width = "auto";
      el.style.height = "auto";
      el.style.maxWidth = "100%";
    }
  });
  return sheet;
}

/**
 * Where to end each page (CSS px from the sheet top): as low as fits, but never inside a line of text,
 * a table row, a chart or a small card — unless nothing else leaves at least 40% of the page used.
 */
export function pageBreaks(
  height: number,
  pageHeight: number,
  blocks: { top: number; bottom: number; hard: boolean }[]
): number[] {
  const ends = Array.from(new Set(blocks.map(b => Math.round(b.bottom)))).sort((a, b) => a - b);
  const inside = (y: number, hardOnly: boolean) =>
    blocks.some(b => (!hardOnly || b.hard) && b.top < y - 1 && b.bottom > y + 1);
  const cuts: number[] = [];
  let start = 0;
  while (height - start > pageHeight) {
    const limit = start + pageHeight;
    const pick = (minFill: number, hardOnly: boolean) => {
      for (let i = ends.length - 1; i >= 0; i--) {
        const y = ends[i];
        if (y > limit) continue;
        if (y < start + pageHeight * minFill) break;
        if (!inside(y, hardOnly)) return y;
      }
      return null;
    };
    const cut = pick(0.6, false) ?? pick(0.4, true) ?? limit;
    cuts.push(cut);
    start = cut;
  }
  cuts.push(height);
  return cuts;
}

const HARD = "p,li,tr,h1,h2,h3,h4,svg,img,[data-pdf-block]";
const SOFT = '[class*="rounded"],[class*="border"]';

export async function downloadReportPdf(source: HTMLElement, fileName: string, meta: ReportPdfMeta) {
  const [{ toCanvas }, { jsPDF }] = await Promise.all([import("html-to-image"), import("jspdf")]);
  const sheet = buildSheet(source, meta);
  try {
    await document.fonts?.ready;
    const sheetTop = sheet.getBoundingClientRect().top;
    const height = sheet.scrollHeight;
    const contentW = PAGE.w - PAGE.side * 2;
    const contentH = PAGE.h - PAGE.top - PAGE.bottom;
    const pageHeightPx = (contentH / contentW) * LAYOUT_WIDTH;
    const blocks: { top: number; bottom: number; hard: boolean }[] = [];
    const collect = (selector: string, hard: boolean) =>
      sheet.querySelectorAll<HTMLElement>(selector).forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.height <= 0 || r.height > pageHeightPx * (hard ? 0.9 : 0.45)) return;
        blocks.push({ top: r.top - sheetTop, bottom: r.bottom - sheetTop, hard });
      });
    collect(HARD, true);
    collect(SOFT, false);
    const cuts = pageBreaks(height, pageHeightPx, blocks);

    const canvas = await toCanvas(sheet, {
      backgroundColor: "#ffffff",
      cacheBust: true,
      width: LAYOUT_WIDTH,
      height,
      style: { position: "static", left: "0" },
      pixelRatio: 2,
      filter: node => !(node instanceof HTMLElement && node.dataset.pdfSkip !== undefined),
    });
    const scale = canvas.height / height;

    const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true });
    let from = 0;
    cuts.forEach((to, page) => {
      const sy = Math.round(from * scale);
      const sh = Math.max(1, Math.round(to * scale) - sy);
      const slice = document.createElement("canvas");
      slice.width = canvas.width;
      slice.height = sh;
      const ctx = slice.getContext("2d");
      if (!ctx) throw new Error("浏览器无法创建 PDF 画布");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, slice.width, sh);
      ctx.drawImage(canvas, 0, sy, canvas.width, sh, 0, 0, canvas.width, sh);
      if (page > 0) pdf.addPage();
      pdf.addImage(slice.toDataURL("image/jpeg", 0.92), "JPEG", PAGE.side, PAGE.top, contentW, (sh * contentW) / canvas.width, undefined, "FAST");
      from = to;
    });

    const total = pdf.getNumberOfPages();
    for (let i = 1; i <= total; i++) {
      pdf.setPage(i);
      pdf.setDrawColor(229, 231, 235);
      pdf.setLineWidth(0.2);
      pdf.line(PAGE.side, PAGE.h - 10, PAGE.w - PAGE.side, PAGE.h - 10);
      pdf.setFontSize(8);
      pdf.setTextColor(200, 16, 46);
      pdf.text("TRON GEO", PAGE.side, PAGE.h - 6);
      pdf.setTextColor(107, 114, 128);
      pdf.text(`${i} / ${total}`, PAGE.w - PAGE.side, PAGE.h - 6, { align: "right" });
    }
    pdf.setProperties({ title: `${meta.title} ${meta.period}`, subject: meta.title, creator: "TRON GEO" });
    pdf.save(fileName);
  } finally {
    sheet.remove();
  }
}
