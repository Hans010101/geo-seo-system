import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { downloadSpecialReport } from "@/lib/specialReportExport";
import { dateRangePeriod, parsePeriod, reportDateRangeSchema, reportKindLabel, reportPeriodDates, weeklyPeriodOf } from "@shared/report-period";
import { Download, Loader2, ShieldCheck } from "lucide-react";
import { toast } from "sonner";

const lastWeek = () => weeklyPeriodOf(weeklyPeriodOf(Date.now()).startMs - 1).reportPeriod;
function fromUrl() {
  const period = new URLSearchParams(window.location.search).get("period") ?? "";
  try { return parsePeriod("weekly", period).reportPeriod; } catch { return lastWeek(); }
}
const int = (n: number) => n.toLocaleString("en-US");

export default function SpecialReports() {
  const [period, setPeriod] = useState(fromUrl);
  const [range, setRange] = useState(() => reportPeriodDates(parsePeriod("weekly", period)));
  const [busy, setBusy] = useState(false);
  const utils = trpc.useUtils();
  const { data: weeks, isLoading: weeksLoading } = trpc.special.reportWeeks.useQuery(undefined, { staleTime: 60_000 });
  const { data: report, isLoading, error } = trpc.special.report.useQuery({ reportPeriod: period }, { staleTime: 60_000 });

  const show = (next: string) => { setPeriod(next); setRange(reportPeriodDates(parsePeriod("weekly", next))); };
  const changeRange = (next: typeof range) => {
    setRange(next);
    if (reportDateRangeSchema.safeParse(next).success) setPeriod(dateRangePeriod(next).reportPeriod);
  };
  const exportExcel = async () => {
    if (!report) return;
    setBusy(true);
    try {
      await downloadSpecialReport(report, await utils.special.reportEntries.fetch({ reportPeriod: period }));
    } catch (e) {
      toast.error(`导出失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const cards = report ? [
    { label: "新增台账", value: report.sum.added, prev: report.previous?.added },
    { label: "失效", value: report.sum.dead, prev: report.previous?.dead },
    { label: "投诉后失效", value: report.sum.removed, prev: report.previous?.removed },
    { label: "取证", value: report.sum.evidenced, prev: report.previous?.evidenced },
    { label: "投诉次数", value: report.sum.complaints, prev: report.previous?.complaints },
  ] : [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-6 w-6 text-primary" />
          <h1 className="text-2xl font-bold tracking-tight">专项报告</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Input type="date" aria-label="开始日期" className="w-40" value={range.startDate} onChange={e => changeRange({ ...range, startDate: e.target.value })} />
          <span className="text-muted-foreground">~</span>
          <Input type="date" aria-label="结束日期" className="w-40" value={range.endDate} onChange={e => changeRange({ ...range, endDate: e.target.value })} />
          <Button size="sm" disabled={!report?.topics.length || busy} onClick={() => void exportExcel()}>
            {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Download className="mr-1.5 h-3.5 w-3.5" />}导出 Excel
          </Button>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-[240px_1fr]">
        <Card className="h-fit">
          <CardHeader className="pb-2"><CardTitle className="text-sm">报告列表</CardTitle></CardHeader>
          <CardContent className="space-y-1 p-2 pt-0">
            {weeksLoading ? [0, 1, 2].map(i => <Skeleton key={i} className="h-9 w-full" />) : weeks?.map(w => (
              <button key={w.reportPeriod} type="button" onClick={() => show(w.reportPeriod)}
                className={`w-full rounded-md px-3 py-2 text-left text-sm hover:bg-muted/60 ${w.reportPeriod === period ? "bg-muted font-medium" : ""}`}>
                {w.reportPeriod}
                <p className="mt-0.5 text-xs font-normal text-muted-foreground">台账 {w.sum.added} · 投诉 {w.sum.complaints}</p>
              </button>
            ))}
          </CardContent>
        </Card>

        <div className="min-w-0 space-y-4">
          {isLoading ? <Skeleton className="h-64 w-full" /> : error ? <p role="alert" className="text-sm text-destructive">加载失败，请刷新重试</p>
            : !report?.topics.length ? <Card><CardContent className="py-12 text-center text-sm text-muted-foreground">暂无数据</CardContent></Card> : <>
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="flex flex-wrap items-center gap-2 text-base font-semibold">
                  {report.reportPeriod}<Badge variant="secondary">{reportKindLabel("weekly", report.reportPeriod)}</Badge>
                  <span className="text-sm font-normal text-muted-foreground">专项 {report.topics.length} 个 · 新立项 {report.newTopics} 个 · 台账去重 {int(report.unique.added)} 条</span>
                </CardTitle>
              </CardHeader>
              <CardContent className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
                {cards.map(c => (
                  <div key={c.label} className="rounded-lg border p-3 text-center">
                    <p className="mb-1 text-xs text-muted-foreground">{c.label}</p>
                    <p className="text-xl font-bold tabular-nums">{int(c.value)}</p>
                    {c.prev !== undefined && <p className="mt-1 text-xs text-muted-foreground">上期 {int(c.prev)}</p>}
                  </div>
                ))}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-3"><CardTitle className="text-base font-semibold">各专项</CardTitle></CardHeader>
              <CardContent className="overflow-x-auto">
                <Table head={["专项", "新增台账", "失效", "投诉后失效", "取证", "投诉次数", "累计台账", "累计失效", "累计取证", "累计投诉"]}
                  rows={report.topics.map(t => ({
                    key: t.slug, name: <>{t.name}{t.isNew && <Badge variant="outline" className="ml-2 border-primary/40 font-normal text-primary">新立项</Badge>}</>,
                    values: [t.added, t.dead, t.removed, t.evidenced, t.complaints, t.total.added, t.total.dead, t.total.evidenced, t.total.complaints],
                  }))}
                  foot={[
                    { key: "sum", name: "合计", values: [report.sum.added, report.sum.dead, report.sum.removed, report.sum.evidenced, report.sum.complaints, report.sumTotal.added, report.sumTotal.dead, report.sumTotal.evidenced, report.sumTotal.complaints] },
                    { key: "unique", name: "去重后", values: [report.unique.added, report.unique.dead, report.unique.removed, report.unique.evidenced, null, null, null, null, null] },
                  ]} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-3"><CardTitle className="text-base font-semibold">各平台</CardTitle></CardHeader>
              <CardContent className="overflow-x-auto">
                <Table head={["平台", "新增台账", "失效", "投诉后失效", "取证"]}
                  rows={report.platforms.map(p => ({ key: p.platform, name: p.platform, values: [p.added, p.dead, p.removed, p.evidenced] }))} />
              </CardContent>
            </Card>
          </>}
        </div>
      </div>
    </div>
  );
}

type Row = { key: string; name: React.ReactNode; values: (number | null)[] };
function Table({ head, rows, foot = [] }: { head: string[]; rows: Row[]; foot?: Row[] }) {
  const line = (r: Row, strong: boolean) => (
    <tr key={r.key} className={`border-b border-border/50 ${strong ? "bg-muted/40 font-semibold" : ""}`}>
      <td className="whitespace-nowrap p-2 font-medium">{r.name}</td>
      {r.values.map((v, i) => <td key={i} className="p-2 text-right tabular-nums">{v === null ? "—" : int(v)}</td>)}
    </tr>
  );
  return (
    <table className="w-full text-sm">
      <thead><tr className="border-b">{head.map((h, i) => <th key={h} className={`whitespace-nowrap p-2 font-medium ${i ? "text-right" : "text-left"}`}>{h}</th>)}</tr></thead>
      <tbody>{rows.map(r => line(r, false))}{foot.map(r => line(r, true))}</tbody>
    </table>
  );
}
