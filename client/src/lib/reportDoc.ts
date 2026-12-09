// A4 document layout for the downloadable 舆情 / GEO / 行业 reports. Reports are described as blocks
// (headings, paragraphs, tables, free HTML), laid out page by page at A4 size off screen — tables
// continue on the next page under a repeated header row, and a heading never ends a page — then each
// page is drawn into the PDF with its running header, footer and page number.

export type DocColumn = { label: string; width?: string; align?: "left" | "right" | "center" };
export type DocBlock =
  | { kind: "heading"; title: string; sub?: string; newPage?: boolean }
  | { kind: "html"; html: string }
  | { kind: "table"; cols: DocColumn[]; rows: string[][]; note?: string; compact?: boolean };
export type ReportDoc = {
  title: string; // running header, e.g. "GEO 监测月报"
  period: string; // running header, e.g. "2026-11-01 ~ 2026-11-30"
  fileName: string;
  blocks: DocBlock[];
};

export const RED = "#C8102E";
const W = 794; // A4 at 96 dpi
const H = 1123;
const SIDE = 60;
const TOP = 86;
const BOTTOM = 74;
const LIMIT = H - TOP - BOTTOM;
const MIN_TAIL = 4; // rows

export const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const REPORT_DOC_CSS = `
.rd-page{width:${W}px;height:${H}px;position:relative;background:#fff;color:#1f2937;overflow:hidden;
  font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans SC",sans-serif;
  font-size:13px;line-height:1.7;-webkit-font-smoothing:antialiased}
.rd-page *{box-sizing:border-box}
.rd-page ul{list-style:disc}
.rd-head{position:absolute;left:${SIDE}px;right:${SIDE}px;top:34px;display:flex;justify-content:space-between;align-items:center;
  font-size:11px;color:#6b7280;padding-bottom:10px;border-bottom:1px solid #e5e7eb}
.rd-head b{color:${RED};letter-spacing:.1em;font-size:11.5px}
.rd-foot{position:absolute;left:${SIDE}px;right:${SIDE}px;bottom:30px;display:flex;justify-content:space-between;
  font-size:10.5px;color:#9ca3af;border-top:1px solid #eef0f3;padding-top:10px}
.rd-foot .rd-pn{color:#4b5563;font-weight:600}
.rd-body{position:absolute;left:${SIDE}px;right:${SIDE}px;top:${TOP}px}
.rd-body>:first-child{margin-top:0!important}
.rd-kicker{font-size:12px;color:${RED};font-weight:700;letter-spacing:.14em;margin-top:10px}
.rd-title{font-size:34px;font-weight:800;color:#111827;margin:8px 0 6px;line-height:1.25}
.rd-meta{font-size:13px;color:#6b7280}
.rd-rule{height:3px;width:56px;background:${RED};margin:18px 0 0;border-radius:2px}
.rd-lead{font-size:17px;font-weight:700;color:#111827;line-height:1.6;margin:22px 0 10px}
.rd-p{margin:0 0 12px;text-align:justify}
.rd-h2{margin:28px 0 12px;padding-left:12px;border-left:4px solid ${RED};font-size:19px;font-weight:700;color:#111827;line-height:1.35}
.rd-h2 small{display:block;font-size:12px;font-weight:400;color:#6b7280;margin-top:4px;line-height:1.5}
.rd-kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin:22px 0 4px}
.rd-kpis.four{grid-template-columns:repeat(4,1fr)}
.rd-kpi{background:#faf6f6;border:1px solid #f0e4e4;border-radius:8px;padding:14px 16px}
.rd-kpi .l{font-size:12px;color:#6b7280}
.rd-kpi .v{font-size:26px;font-weight:800;color:#111827;line-height:1.25;margin-top:4px;white-space:nowrap}
.rd-kpi .v.sm{font-size:20px}
.rd-kpi .d{font-size:11.5px;margin-top:3px;color:#6b7280}
.good{color:#15803d}.bad{color:${RED}}
.rd-points{margin:0;padding:10px 20px 10px 38px;background:#f8fafc;border:1px solid #eef0f3;border-radius:8px}
.rd-points li{margin:3px 0}
table.rd-t{width:100%;border-collapse:collapse;font-size:12.5px;line-height:1.55;table-layout:fixed;margin:0}
.rd-t th{background:#f7f2f2;color:#4b5563;font-weight:600;padding:8px 10px;border-bottom:1px solid #e8d9d9;font-size:12px}
.rd-t td{padding:8px 10px;border-bottom:1px solid #eef0f3;vertical-align:top;word-break:break-word}
.rd-t.compact{font-size:11.5px}
.rd-t.compact th{padding:6px 4px;font-size:11px}
.rd-t.compact td{padding:3px 4px;vertical-align:middle;line-height:1.35}
.rd-t td.num{font-variant-numeric:tabular-nums}
.rd-note{font-size:11.5px;color:#6b7280;margin:8px 0 0}
.rd-bar{display:inline-block;height:8px;border-radius:4px;background:${RED};vertical-align:middle}
.rd-bar.gray{background:#9ca3af}
.rd-chip{display:inline-block;padding:1px 9px;margin:0 6px 6px 0;border-radius:11px;background:#f3f4f6;font-size:11.5px;color:#374151}
.rd-tag{display:inline-block;padding:0 6px;border-radius:4px;font-size:11px;line-height:19px;color:#fff;white-space:nowrap}
.rd-grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.rd-grid3{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}
.rd-box{border:1px solid #eef0f3;border-radius:8px;padding:14px 16px;background:#fff}
.rd-box.warm{background:#fffbeb;border-color:#fde9b8}
.rd-box.cool{background:#f8fafc}
.rd-box h4{margin:0 0 8px;font-size:14px;color:#111827}
.rd-box ul{margin:0;padding-left:18px}
.rd-box li{margin:4px 0}
.rd-muted{color:#6b7280}
.rd-dist{display:grid;grid-template-columns:42px 1fr auto;gap:7px 8px;align-items:center;font-size:12px}
.rd-dist .n{white-space:nowrap;color:#6b7280;font-size:11.5px;text-align:right}
.rd-dist .b{display:block;height:8px;border-radius:4px;background:#f1f1f1;overflow:hidden}
.rd-dist .b i{display:block;height:100%;border-radius:4px}
`;

function el(tag: string, className: string, html = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.innerHTML = html;
  return node;
}

type TableBlock = Extract<DocBlock, { kind: "table" }>;
function tableShell({ cols, compact }: TableBlock) {
  return el("table", `rd-t${compact ? " compact" : ""}`,
    `<colgroup>${cols.map(c => `<col${c.width ? ` style="width:${c.width}"` : ""}>`).join("")}</colgroup>` +
    `<thead><tr>${cols.map(c => `<th style="text-align:${c.align || "left"}">${esc(c.label)}</th>`).join("")}</tr></thead><tbody></tbody>`) as HTMLTableElement;
}
function tableRow({ cols }: TableBlock, row: string[]) {
  const tr = document.createElement("tr");
  tr.innerHTML = row.map((cell, i) => `<td class="${cols[i]?.align === "right" ? "num" : ""}" style="text-align:${cols[i]?.align || "left"}">${cell}</td>`).join("");
  return tr;
}
function fullTable(block: TableBlock) {
  const table = tableShell(block);
  block.rows.forEach(row => table.tBodies[0].appendChild(tableRow(block, row)));
  return table;
}

/** Lay the blocks out into A4 page elements inside `root`. */
export function layoutReportDoc(root: HTMLElement, doc: ReportDoc): HTMLElement[] {
  const pages: HTMLElement[] = [];
  let body: HTMLElement = null as unknown as HTMLElement;
  const newPage = () => {
    const page = el("div", "rd-page", `
      <div class="rd-head"><b>TRON GEO</b><span>${esc(doc.title)} · ${esc(doc.period)}</span></div>
      <div class="rd-body"></div>
      <div class="rd-foot"><span>波场 TRON · 舆情与 GEO 监测系统</span><span class="rd-pn"></span></div>`);
    root.appendChild(page);
    pages.push(page);
    body = page.querySelector<HTMLElement>(".rd-body")!;
  };
  const fits = () => body.offsetHeight <= LIMIT;
  /** Start a new page, taking along any heading left at the bottom of the current one. */
  const turnPage = () => {
    const carried: Element[] = [];
    while (body.lastElementChild?.classList.contains("rd-keep") && body.childElementCount > carried.length + 1) {
      carried.unshift(body.lastElementChild);
      body.lastElementChild.remove();
    }
    newPage();
    carried.forEach(c => body.appendChild(c));
  };
  const place = (node: HTMLElement) => {
    body.appendChild(node);
    if (fits() || Array.from(body.children).every(c => c === node || c.classList.contains("rd-keep"))) return;
    node.remove();
    turnPage();
    body.appendChild(node);
  };

  /** Height a block would take if laid out whole. */
  const measure = (block: DocBlock | undefined) => {
    if (!block || block.kind === "heading") return 0;
    const node = block.kind === "html" ? el("div", "", block.html) : fullTable(block);
    body.appendChild(node);
    const h = node.offsetHeight;
    node.remove();
    return h;
  };
  const HEADING_ROOM = 90;

  newPage();
  doc.blocks.forEach((block, i) => {
    if (block.kind === "heading") {
      // A major section opens a fresh page when its content would fit on one page but not in the room left here.
      if (block.newPage && body.childElementCount) {
        const need = measure(doc.blocks[i + 1]) + HEADING_ROOM;
        if (need <= LIMIT && need > LIMIT - body.offsetHeight) newPage();
      }
      place(el("div", "rd-h2 rd-keep", `${esc(block.title)}${block.sub ? `<small>${esc(block.sub)}</small>` : ""}`));
      return;
    }
    if (block.kind === "html") {
      place(el("div", "", block.html));
      return;
    }
    const { rows } = block;
    const makeTable = () => tableShell(block);
    const makeRow = (row: string[]) => tableRow(block, row);
    let table = fullTable(block);
    body.appendChild(table);
    const short = table.offsetHeight <= LIMIT * 0.35;
    table.remove();
    if (short) {
      // A short table stays in one piece.
      place(table);
    } else {
      table = makeTable();
      place(table);
      rows.forEach((row, index) => {
        const tr = makeRow(row);
        table.tBodies[0].appendChild(tr);
        if (fits()) return;
        tr.remove();
        const placed = Array.from(table.tBodies[0].rows);
        if (placed.length < MIN_TAIL) {
          // Too few rows to start the table here: move it (and its heading) to the next page.
          table.remove();
          turnPage();
          table = makeTable();
          body.appendChild(table);
          [...placed, tr].forEach(r => table.tBodies[0].appendChild(r));
          return;
        }
        // Never leave fewer than MIN_TAIL rows to run on alone: bring some along to the next page.
        const left = rows.length - index;
        const moved: HTMLTableRowElement[] = [];
        while (left + moved.length < MIN_TAIL && placed.length - moved.length > MIN_TAIL) {
          moved.unshift(placed[placed.length - 1 - moved.length]);
        }
        moved.forEach(r => r.remove());
        newPage();
        table = makeTable();
        body.appendChild(table);
        [...moved, tr].forEach(r => table.tBodies[0].appendChild(r));
      });
    }
    if (block.note) place(el("p", "rd-note", esc(block.note)));
  });
  const total = String(pages.length).padStart(2, "0");
  pages.forEach((page, i) => {
    page.querySelector(".rd-pn")!.textContent = `${String(i + 1).padStart(2, "0")} / ${total}`;
  });
  return pages;
}

export async function downloadReportDoc(doc: ReportDoc) {
  const [{ toCanvas }, { jsPDF }] = await Promise.all([import("html-to-image"), import("jspdf")]);
  const root = document.createElement("div");
  root.style.cssText = "position:fixed;left:-30000px;top:0;z-index:-1";
  root.innerHTML = `<style>${REPORT_DOC_CSS}</style>`;
  document.body.appendChild(root);
  try {
    await document.fonts?.ready;
    const pages = layoutReportDoc(root, doc);
    const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4", compress: true });
    for (let i = 0; i < pages.length; i++) {
      const canvas = await toCanvas(pages[i], { width: W, height: H, pixelRatio: 2, backgroundColor: "#ffffff", cacheBust: true });
      if (i > 0) pdf.addPage();
      pdf.addImage(canvas.toDataURL("image/jpeg", 0.9), "JPEG", 0, 0, 210, 297, undefined, "FAST");
    }
    pdf.setProperties({ title: `${doc.title} ${doc.period}`, subject: doc.title, creator: "TRON GEO" });
    pdf.save(doc.fileName);
  } finally {
    root.remove();
  }
}
