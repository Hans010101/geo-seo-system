import { Link } from "wouter";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ArrowRight, BarChart3, ClipboardList, FileSpreadsheet, FileText, Globe2, ShieldCheck } from "lucide-react";
import { reportKindLabel } from "@shared/report-period";

function dateTime(value?: number | Date | string | null) {
  if (!value) return "暂无生成时间";
  return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

export default function ReportsCenter() {
  const { data: sentimentReports } = trpc.monitor.listReports.useQuery({ limit: 5 });
  const { data: geoReports } = trpc.weeklyReports.list.useQuery({ limit: 5 });
  const { data: industryReports } = trpc.industry.reportList.useQuery(undefined, { staleTime: 60_000 });

  const { data: specialWeeks } = trpc.special.reportWeeks.useQuery(undefined, { staleTime: 60_000 });

  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">周月报</h1>
        <p className="mt-1 text-sm text-muted-foreground">周报：周五至周四；月报：自然月</p>
      </header>

      <section className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div className="flex items-center gap-3"><div className="rounded-lg bg-primary/10 p-2 text-primary"><ClipboardList className="h-5 w-5" /></div><div><CardTitle className="text-base">舆情报告</CardTitle><p className="mt-1 text-xs text-muted-foreground">趋势、信源、威胁、成本与 GEO 穿透</p></div></div>
            <Button variant="outline" size="sm" asChild><Link href="/sentiment-monitor/reports">打开 <ArrowRight className="ml-1 h-3.5 w-3.5" /></Link></Button>
          </CardHeader>
          <CardContent>
            <div className="mb-4 flex gap-2"><Badge variant="secondary" className="gap-1 font-normal"><FileSpreadsheet className="h-3 w-3" />Excel</Badge><Badge variant="secondary" className="gap-1 font-normal"><FileText className="h-3 w-3" />PDF</Badge></div>
            <div className="divide-y">{sentimentReports?.length ? sentimentReports.map(report => <ReportRow key={report.id} href={`/sentiment-monitor/reports?id=${report.id}`} period={report.reportPeriod} generatedAt={report.generatedAt} kind={reportKindLabel(report.reportType, report.reportPeriod)} />) : <Empty />}</div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div className="flex items-center gap-3"><div className="rounded-lg bg-primary/10 p-2 text-primary"><BarChart3 className="h-5 w-5" /></div><div><CardTitle className="text-base">GEO 报告</CardTitle><p className="mt-1 text-xs text-muted-foreground">模型表现、事实覆盖、引用与预警</p></div></div>
            <Button variant="outline" size="sm" asChild><Link href="/reports">打开 <ArrowRight className="ml-1 h-3.5 w-3.5" /></Link></Button>
          </CardHeader>
          <CardContent>
            <div className="mb-4 flex gap-2"><Badge variant="secondary" className="font-normal">CSV</Badge><Badge variant="secondary" className="font-normal">JSON</Badge></div>
            <div className="divide-y">{geoReports?.length ? geoReports.map(report => <ReportRow key={report.reportWeek} href={`/reports?week=${encodeURIComponent(report.reportWeek)}`} period={report.reportPeriod || report.reportWeek} generatedAt={report.generatedAt} kind={reportKindLabel("weekly", report.reportPeriod || report.reportWeek)} />) : <Empty />}</div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div className="flex items-center gap-3"><div className="rounded-lg bg-primary/10 p-2 text-primary"><Globe2 className="h-5 w-5" /></div><div><CardTitle className="text-base">行业报告</CardTitle><p className="mt-1 text-xs text-muted-foreground">行业大事、宏观与竞品、对 TRON 的影响</p></div></div>
            <Button variant="outline" size="sm" asChild><Link href="/industry-reports">打开 <ArrowRight className="ml-1 h-3.5 w-3.5" /></Link></Button>
          </CardHeader>
          <CardContent>
            <div className="mb-4 flex gap-2"><Badge variant="secondary" className="font-normal">Markdown</Badge></div>
            <div className="divide-y">{industryReports?.length ? industryReports.slice(0, 5).map(report => <ReportRow key={report.id} href={`/industry-reports?id=${report.id}`} period={report.reportPeriod} generatedAt={report.generatedAt} kind={report.kind} />) : <Empty />}</div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div className="flex items-center gap-3"><div className="rounded-lg bg-primary/10 p-2 text-primary"><ShieldCheck className="h-5 w-5" /></div><CardTitle className="text-base">专项报告</CardTitle></div>
            <Button variant="outline" size="sm" asChild><Link href="/special-reports">打开 <ArrowRight className="ml-1 h-3.5 w-3.5" /></Link></Button>
          </CardHeader>
          <CardContent>
            <div className="mb-4 flex gap-2"><Badge variant="secondary" className="gap-1 font-normal"><FileSpreadsheet className="h-3 w-3" />Excel</Badge></div>
            <div className="divide-y">{specialWeeks?.length ? specialWeeks.slice(0, 5).map(w => <ReportRow key={w.reportPeriod} href={`/special-reports?period=${encodeURIComponent(w.reportPeriod)}`} period={w.reportPeriod} note={`台账 ${w.sum.added} · 失效 ${w.sum.dead} · 取证 ${w.sum.evidenced} · 投诉 ${w.sum.complaints}`} kind="周报" />) : <Empty />}</div>
          </CardContent>
        </Card>
      </section>
    </div>
  );
}

function ReportRow({ href, period, generatedAt, note, kind }: { href: string; period: string; generatedAt?: number | Date | string | null; note?: string; kind: string }) {
  return (
    <Link href={href} className="group -mx-2 flex items-center justify-between gap-4 rounded-md px-2 py-3 transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <div><p className="text-sm font-medium group-hover:underline">{period}</p><p className="mt-1 text-xs text-muted-foreground">{note ?? dateTime(generatedAt)}</p></div>
      <span className="flex items-center gap-2"><Badge variant="outline">{kind}</Badge><ArrowRight className="h-3.5 w-3.5 text-muted-foreground" /></span>
    </Link>
  );
}

function Empty() { return <p className="py-8 text-center text-sm text-muted-foreground">暂无报告</p>; }
