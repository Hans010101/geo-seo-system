import { useEffect, useMemo, useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";
import { trpc } from "@/lib/trpc";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/_core/hooks/useAuth";
import { toast } from "sonner";
import { Check, Loader2, Plus } from "lucide-react";

// 专项处置：系统按关键词自动收录、截图和复查；管理员可立项、归档、改关键词。
const CORE_PLATFORMS = ["X", "微博", "头条", "微信公众号", "币安广场", "抖音"];
const TREND_LABEL: Record<string, string> = { up: "升温", down: "缓和", flat: "持平", new: "新增" };
const SYNC_STALE_MS = 8 * 3_600_000;

const bjTime = (ms: number | null) => {
  if (ms === null) return "—";
  const d = new Date(ms + 8 * 3_600_000).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 16)}`;
};
const md = (day: string) => day.slice(5);

type Overview = inferRouterOutputs<AppRouter>["special"]["overview"];
type Topic = Overview["topics"][number];
type Entry = inferRouterOutputs<AppRouter>["special"]["entries"][number];

export default function SpecialTopics() {
  const { data, isLoading } = trpc.special.overview.useQuery(undefined, { refetchInterval: 60_000 });
  const [active, setActive] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const visible = useMemo(() => (data?.topics ?? []).filter(t => t.status !== "archived"), [data]);
  const archived = useMemo(() => (data?.topics ?? []).filter(t => t.status === "archived"), [data]);
  const tabs = showArchived ? archived : visible;
  useEffect(() => {
    if (!tabs.length) return;
    if (!active || !tabs.some(t => t.slug === active)) setActive(tabs[0].slug);
  }, [tabs, active]);
  const topic = tabs.find(t => t.slug === active) ?? null;
  const established = useMemo(() => new Set((data?.topics ?? []).flatMap(t => t.eventKeys)), [data]);
  const { user } = useAuth();
  const canEdit = user?.role === "admin" || user?.role === "developer";
  const [draft, setDraft] = useState<Draft | null>(null);
  const stale = data?.lastSyncAt && Date.now() - data.lastSyncAt > SYNC_STALE_MS;

  return (
    <div className="space-y-5">
      {isLoading || !data ? <Skeleton className="h-64 w-full" /> : <Dashboard d={data.dashboard} established={established} onEstablish={canEdit ? setDraft : undefined} />}

      <div className="border-t pt-4">
        <div className="flex items-end gap-1 border-b overflow-x-auto overflow-y-hidden">
          {tabs.map(t => (
            <button key={t.slug} onClick={() => setActive(t.slug)}
              className={`px-4 py-2 text-[15px] whitespace-nowrap border-b-2 -mb-px ${t.slug === active ? "border-primary font-semibold text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
              {t.name}{t.status === "setting_up" ? "（立项中）" : ""}
            </button>
          ))}
          {(archived.length > 0 || showArchived) && (
            <button onClick={() => { setShowArchived(!showArchived); setActive(null); }}
              className="ml-auto px-3 py-2 text-sm text-muted-foreground hover:text-foreground whitespace-nowrap">
              {showArchived ? "返回进行中" : `已归档（${archived.length}）`}
            </button>
          )}
          {canEdit && !showArchived && (
            <button onClick={() => setDraft({ name: "", words: "" })}
              className={`${archived.length ? "" : "ml-auto "}flex items-center gap-1 px-3 py-2 text-sm text-muted-foreground hover:text-foreground whitespace-nowrap`}>
              <Plus className="h-3.5 w-3.5" />新建专项
            </button>
          )}
        </div>
        {stale && <div className="mt-3 text-xs text-amber-700">台账自动更新已中断超过 8 小时（最近一次 {bjTime(data!.lastSyncAt)}）</div>}
        {!isLoading && !tabs.length && <div className="py-16 text-center text-sm text-muted-foreground">{showArchived ? "没有已归档的专项" : "暂无专项"}</div>}
        {topic && <TopicView key={topic.slug} topic={topic} onEdit={canEdit ? () => setDraft({ slug: topic.slug, name: topic.name, words: topic.words }) : undefined} canEdit={canEdit} />}
      </div>
      {draft && <TopicDialog draft={draft} onClose={() => setDraft(null)} onDone={slug => { setDraft(null); if (slug) { setShowArchived(false); setActive(slug); } }} />}
    </div>
  );
}

type Draft = { slug?: string; name: string; words: string; eventKey?: string };

/** 新建专项，或（带 slug 时）只改关键词。每行一组词，各行都要命中。 */
function TopicDialog({ draft, onClose, onDone }: { draft: Draft; onClose: () => void; onDone: (slug: string | null) => void }) {
  const utils = trpc.useUtils();
  const [name, setName] = useState(draft.name);
  const [words, setWords] = useState(draft.words);
  const [asked, setAsked] = useState("");
  const usable = words.split(/[\n、,，;；|]/).some(w => w.trim().length >= 2);
  const preview = trpc.special.preview.useQuery({ words: asked, slug: draft.slug }, { enabled: !!asked, staleTime: 60_000 });
  useEffect(() => {
    const timer = setTimeout(() => setAsked(usable ? words : ""), 600);
    return () => clearTimeout(timer);
  }, [words, usable]);
  const fail = (e: { message: string }) => toast.error(e.message);
  const establish = trpc.special.establish.useMutation({
    onError: fail,
    onSuccess: async r => { await utils.special.invalidate(); toast.success(r.created ? `已立项，收录 ${r.added} 条` : "这个事件已经立过项"); onDone(r.slug); },
  });
  const update = trpc.special.updateWords.useMutation({
    onError: fail, onSuccess: async () => { await utils.special.invalidate(); toast.success("关键词已更新，下一轮生效"); onDone(null); },
  });
  const busy = establish.isPending || update.isPending;
  const ready = usable && (draft.slug || name.trim().length >= 2) && !busy;
  return (
    <Dialog open onOpenChange={v => !v && !busy && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>{draft.slug ? `${draft.name} · 关键词` : "新建专项"}</DialogTitle></DialogHeader>
        <div className="min-w-0 space-y-3">
          {!draft.slug && <Input value={name} maxLength={30} onChange={e => setName(e.target.value)} placeholder="专项名称" aria-label="专项名称" />}
          <Textarea value={words} rows={4} maxLength={1000} onChange={e => setWords(e.target.value)} aria-label="关键词"
            placeholder={"孙宇晨、孙割、孙哥\n微信、腾讯（每行命中任一词，各行都要满足）"} />
          <div className="min-h-5 text-sm text-muted-foreground">
            {asked && (preview.isFetching ? <Loader2 className="h-4 w-4 animate-spin" /> : preview.data ? <>近7天匹配 <b className="text-foreground">{preview.data.count}</b> 条</> : null)}
          </div>
          {asked && preview.data && !preview.isFetching && preview.data.samples.length > 0 && (
            <ul className="space-y-1 text-sm text-muted-foreground">{preview.data.samples.map((t, i) => <li key={i} className="truncate">{t}</li>)}</ul>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
            <Button disabled={!ready} onClick={() => draft.slug ? update.mutate({ slug: draft.slug, words }) : establish.mutate({ name: name.trim(), words, eventKey: draft.eventKey })}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" />}{draft.slug ? "保存" : "立项"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function Dashboard({ d, established, onEstablish }: { d: Overview["dashboard"]; established: Set<string>; onEstablish?: (draft: Draft) => void }) {
  const max = Math.max(1, ...d.trend.map(t => t.published));
  return (
    <div className="space-y-4">
      <div className="flex items-baseline gap-4">
        <h1 className="text-xl font-bold tracking-tight">全舆情全局</h1>
        {d.verdict && (
          <span className="text-[15px]">研判 <b>{d.verdict.level}</b>{d.verdict.change ? <span className="text-muted-foreground"> · 较上期{d.verdict.change}</span> : null}</span>
        )}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-8 gap-2">
        {d.kpis.map(k => {
          const up = k.prev !== null && k.value > k.prev;
          const down = k.prev !== null && k.value < k.prev;
          return (
            <div key={k.key} className="rounded-md bg-muted/40 px-3 py-2">
              <div className="text-xs text-muted-foreground">{k.label}</div>
              <div className="flex items-baseline gap-x-2 flex-wrap">
                <span className="text-2xl font-semibold tabular-nums">{k.value.toLocaleString()}</span>
                {k.prev !== null && (k.prev > 0 || k.value > 0) && (
                  <span className={`text-xs whitespace-nowrap ${up && k.badWhenUp ? "text-red-600" : down && k.badWhenUp ? "text-emerald-600" : "text-muted-foreground"}`}>
                    上期{k.prev}{up ? "↑" : down ? "↓" : ""}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div>
        <div className="flex items-center justify-between text-sm text-muted-foreground">
          <span>近15日新发表与中/高威胁{d.negativeShare !== null ? `　最新一日负面占比 ${d.negativeShare}%` : ""}</span>
          <span className="flex items-center gap-3 text-xs">
            <span className="flex items-center gap-1"><i className="inline-block h-2.5 w-2.5 rounded-full bg-slate-200" />新发表</span>
            <span className="flex items-center gap-1"><i className="inline-block h-2.5 w-2.5 rounded-full bg-red-600" />中/高威胁</span>
          </span>
        </div>
        <div className="mt-2 grid grid-cols-[repeat(15,minmax(0,1fr))] gap-2 items-end h-36">
          {d.trend.map(t => {
            const h = Math.max(6, Math.round((t.published / max) * 96));
            const r = t.published ? Math.max(t.threat ? 12 : 0, Math.round((t.threat / t.published) * h)) : 0;
            return (
              <div key={t.day} className="flex flex-col items-center justify-end h-full">
                <span className="text-[11px] text-muted-foreground tabular-nums">{t.published}</span>
                <div className="w-3/5 max-w-[48px] rounded-t bg-slate-200 flex flex-col justify-end overflow-hidden" style={{ height: h }}>
                  {r > 0 && <div className="bg-red-600 text-[10px] leading-3 text-white text-center flex items-center justify-center" style={{ height: r }}>{r >= 12 ? t.threat : ""}</div>}
                </div>
                <span className="mt-1 text-[11px] text-muted-foreground">{md(t.day)}</span>
              </div>
            );
          })}
        </div>
      </div>
      {d.events.length > 0 && (
        <div>
          <div className="text-sm text-muted-foreground mb-2">事件追踪</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2">
            {d.events.map(e => {
              const isNew = !e.prevCount;
              const trend = isNew ? "new" : e.trend;
              return (
                <div key={e.key || e.name} className="rounded-md border px-3 py-2">
                  <div className="flex items-center gap-2">
                    <span className={`rounded px-1.5 text-xs font-semibold ${e.level === "P1" ? "bg-red-600 text-white" : e.level === "P2" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-700"}`}>{e.level}</span>
                    <span className="font-medium truncate">{e.name}</span>
                    {established.has(e.key) && <span className="ml-auto flex items-center gap-0.5 text-xs text-muted-foreground"><Check className="h-3.5 w-3.5" />已立项</span>}
                    {onEstablish && e.key && !established.has(e.key) && (
                      <button onClick={() => onEstablish({ name: e.name, words: "", eventKey: e.key })} className="ml-auto text-xs text-muted-foreground hover:text-primary whitespace-nowrap">立项</button>
                    )}
                  </div>
                  <div className="mt-1 text-sm text-muted-foreground">
                    {e.count} 条 · 上期 {e.prevCount ?? 0} 条 · <span className={trend === "up" || trend === "new" ? "text-red-600" : ""}>{TREND_LABEL[trend] ?? trend}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function TopicView({ topic, onEdit, canEdit }: { topic: Topic; onEdit?: () => void; canEdit: boolean }) {
  const utils = trpc.useUtils();
  const setStatus = trpc.special.setStatus.useMutation({
    onError: e => toast.error(e.message),
    onSuccess: async (_r, v) => { await utils.special.invalidate(); toast.success(v.status === "archived" ? "已归档" : "已恢复"); if (v.status === "active" && !topic.words) onEdit?.(); },
  });
  const { data: entries, isLoading } = trpc.special.entries.useQuery({ slug: topic.slug }, { refetchInterval: 60_000 });
  const [platform, setPlatform] = useState("core");
  const [link, setLink] = useState("all");
  const [evidence, setEvidence] = useState("all");
  const [complaint, setComplaint] = useState("all");
  const [open, setOpen] = useState<Entry | null>(null);

  const platforms = useMemo(() => Array.from(new Set((entries ?? []).map(e => e.platform).filter(Boolean))), [entries]);
  const rows = useMemo(() => (entries ?? []).filter(e =>
    (platform === "all" || (platform === "core" ? CORE_PLATFORMS.includes(e.platform) : e.platform === platform)) &&
    (link === "all" || (link === "dead" ? e.linkStatus === "dead" : link === "pending" ? !e.url : e.linkStatus === "valid")) &&
    (evidence === "all" || (evidence === "yes") === e.evidenced) &&
    (complaint === "all" || (complaint === "yes") === e.complained),
  ), [entries, platform, link, evidence, complaint]);

  if (topic.status === "setting_up" && !topic.counts.total) {
    return <div className="py-16 text-center text-sm text-muted-foreground">立项中 · 正在建档统计</div>;
  }
  const c = topic.counts;
  return (
    <div className="space-y-3 pt-4">
      <div className="flex items-center gap-x-6 gap-y-2 flex-wrap text-[15px]">
        <span>台账 <b>{c.total}</b> 条</span>
        <span>有效 <b>{c.valid}</b></span>
        <span>失效 <b className="text-red-600">{c.dead}</b></span>
        <span>已取证 <b>{c.evidenced}</b></span>
        <span>已投诉 <b>{c.complained}</b></span>
        {topic.peak7d && <span className="text-muted-foreground">近7日峰值 <b className="text-foreground">{md(topic.peak7d.day)} · {topic.peak7d.count}条</b></span>}
        <span className="ml-auto flex items-center gap-5">
          {topic.sheetUrl && <a href={topic.sheetUrl} target="_blank" rel="noreferrer" className="hover:text-primary">Google 台账表</a>}
          {topic.driveUrl && <a href={topic.driveUrl} target="_blank" rel="noreferrer" className="hover:text-primary">Drive 文件夹</a>}
          {topic.screenshotsUrl && <a href={topic.screenshotsUrl} target="_blank" rel="noreferrer" className="hover:text-primary">截图取证</a>}
          {onEdit && topic.status === "active" && <button onClick={onEdit} className="hover:text-primary">关键词</button>}
          {canEdit && <button disabled={setStatus.isPending} onClick={() => setStatus.mutate({ slug: topic.slug, status: topic.status === "archived" ? "active" : "archived" })}
            className="hover:text-primary disabled:opacity-50">{topic.status === "archived" ? "恢复" : "归档"}</button>}
        </span>
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <Filter value={platform} onChange={setPlatform} options={[["core", "核心平台"], ["all", "全部平台"], ...platforms.map(p => [p, p] as [string, string])]} />
        <Filter value={link} onChange={setLink} options={[["all", "链接状态"], ["valid", "有效"], ["dead", "已失效"], ["pending", "链接待核"]]} />
        <Filter value={evidence} onChange={setEvidence} options={[["all", "取证状态"], ["yes", "已截图"], ["no", "未截图"]]} />
        <Filter value={complaint} onChange={setComplaint} options={[["all", "投诉状态"], ["yes", "已投诉"], ["no", "未投诉"]]} />
        <span className="text-sm text-muted-foreground">共 {rows.length} 条</span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-muted-foreground whitespace-nowrap">
              <th className="py-2 pr-2 text-left font-normal w-12">序号</th>
              <th className="py-2 pr-4 text-left font-normal">标题</th>
              <th className="py-2 pr-3 text-left font-normal">平台</th>
              <th className="py-2 pr-3 text-left font-normal whitespace-nowrap">发布时间</th>
              <th className="py-2 pr-3 text-left font-normal">作者/账号</th>
              <th className="py-2 pr-3 text-left font-normal">阅读量</th>
              <th className="py-2 pr-3 text-left font-normal">进展</th>
              <th className="py-2 pr-3 text-left font-normal">取证截图</th>
              <th className="py-2 text-left font-normal">原文</th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              <tr><td colSpan={9} className="py-10 text-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin inline" /></td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={9} className="py-10 text-center text-muted-foreground">没有符合条件的条目</td></tr>
            ) : rows.map(e => (
              <tr key={e.seq} className={`border-b ${e.linkStatus === "dead" ? "bg-red-50" : ""}`}>
                <td className="py-2.5 pr-2 align-top tabular-nums text-muted-foreground">{e.seq}</td>
                <td className="py-2.5 pr-4 align-top min-w-[260px] max-w-[460px]">
                  <button onClick={() => setOpen(e)} className="text-left line-clamp-2 hover:text-primary">{e.title}</button>
                </td>
                <td className="py-2.5 pr-3 align-top"><span className="rounded border bg-muted/40 px-1.5 py-0.5 text-xs whitespace-nowrap">{e.platform || "—"}</span></td>
                <td className="py-2.5 pr-3 align-top whitespace-nowrap tabular-nums">{bjTime(e.publishedAt)}</td>
                <td className="py-2.5 pr-3 align-top max-w-[180px] truncate" title={e.author ?? ""}>{e.author || "—"}</td>
                <td className="py-2.5 pr-3 align-top tabular-nums">{e.readCount === null ? "—" : e.readCount.toLocaleString()}</td>
                <td className="py-2.5 pr-3 align-top whitespace-nowrap">
                  {e.linkStatus === "dead" ? <span className="text-red-600">已失效</span> : e.complained ? "已投诉" : ""}
                </td>
                <td className="py-2.5 pr-3 align-top whitespace-nowrap">
                  {e.evidenced && e.screenshotUrl ? <a href={e.screenshotUrl} target="_blank" rel="noreferrer" className="hover:text-primary">已截图</a>
                    : e.evidenced ? "已截图" : <span className="text-muted-foreground">未截图</span>}
                </td>
                <td className="py-2.5 align-top whitespace-nowrap">
                  {e.url ? <a href={e.url} target="_blank" rel="noreferrer" className="hover:text-primary">打开</a>
                    : <span className="rounded bg-amber-50 px-1.5 py-0.5 text-xs text-amber-700">链接待核</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Dialog open={!!open} onOpenChange={v => !v && setOpen(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader><DialogTitle className="text-base leading-relaxed">{open?.title}</DialogTitle></DialogHeader>
          {open && (
            <div className="space-y-2 text-sm">
              {open.summary && <p>{open.summary}</p>}
              <p className="text-muted-foreground">{open.platform} · {bjTime(open.publishedAt)}{open.author ? ` · ${open.author}` : ""}{open.complaintCount > 1 ? ` · 投诉 ${open.complaintCount} 次` : ""}</p>
              {open.note && <p className="whitespace-pre-wrap text-muted-foreground">{open.note}</p>}
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Filter({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="h-9 w-auto min-w-[120px]"><SelectValue /></SelectTrigger>
      <SelectContent>{options.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
    </Select>
  );
}
