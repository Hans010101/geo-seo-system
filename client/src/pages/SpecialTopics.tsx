import { useEffect, useMemo, useRef, useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import type { AppRouter } from "../../../server/routers";
import { trpc } from "@/lib/trpc";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { useAuth } from "@/_core/hooks/useAuth";
import { toast } from "sonner";
import { ChevronDown, Loader2, Plus, X } from "lucide-react";

// 专项处置：系统按关键词自动收录、截图和复查；管理员可立项、归档、改关键词，并确认哪些帖子投诉。
const CORE_PLATFORMS = ["X", "微博", "头条", "微信公众号", "币安广场", "抖音"];
const TREND_LABEL: Record<string, string> = { up: "升温", down: "缓和", flat: "持平", new: "新增", closed: "平息" };
const SYNC_STALE_MS = 8 * 3_600_000;
const COMPLAINT_PLATFORMS = ["微博", "头条"];
const CATEGORIES: [string, string][] = [["abuse", "辱骂攻击"], ["privacy", "泄露隐私"], ["impersonation", "冒充仿冒"], ["scam", "诈骗引流"], ["false", "不实信息"]];
const UNSUPPORTED: Record<string, string[]> = { 微博: ["false", "impersonation"] };
const MAX_SELECTED = 20;

const bjTime = (ms: number | null) => {
  if (ms === null) return "—";
  const d = new Date(ms + 8 * 3_600_000).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 16)}`;
};
const md = (day: string) => day.slice(5);

type Overview = inferRouterOutputs<AppRouter>["special"]["overview"];
type Topic = Overview["topics"][number];
type Entry = inferRouterOutputs<AppRouter>["special"]["entries"][number];

const inQueue = (e: Entry) => e.complaint?.state === "queued" || e.complaint?.state === "running";
const canComplain = (e: Entry) => !!e.url && e.linkStatus === "valid" && COMPLAINT_PLATFORMS.includes(e.platform) && e.complaint?.state !== "running";
const REPEAT_AFTER_MS = 3 * 86_400_000;
/** What 再投诉 can take: posts still up, not queued, turned down or already restricted; a repeat waits 3 days. */
const canFile = (e: Entry) => canComplain(e) && !inQueue(e) && !["limited", "dismissed"].includes(e.complaint?.state ?? "")
  && Date.now() - (e.complaint?.submittedAt ?? 0) > REPEAT_AFTER_MS;
const isClean = (e: Entry) => e.complaint?.state === "clear";
/** Drafts waiting for a yes come first, then the least complained about, then the newest. */
const byNeed = (a: Entry, b: Entry) => Number(b.complaint?.state === "suggested") - Number(a.complaint?.state === "suggested")
  || a.complaintCount - b.complaintCount || (b.publishedAt ?? 0) - (a.publishedAt ?? 0);
/** 进展: one word for where this post stands. */
function progress(e: Entry): { key: string; label: string; tone: string } {
  if (e.linkStatus === "dead") return { key: "dead", label: "已失效", tone: "text-red-600" };
  if (e.complaint?.state === "suggested") return { key: "suggested", label: "待确认", tone: "text-amber-700" };
  if (inQueue(e)) return { key: "queued", label: e.complaint!.state === "running" ? "投诉中" : "排队中", tone: "" };
  if (e.complaint?.state === "failed") return { key: "failed", label: "投诉失败", tone: "text-red-600" };
  if (e.complaint?.state === "limited") return { key: "limited", label: "已限制展示", tone: "text-green-700" };
  if (e.complained) return { key: "yes", label: e.complaintCount > 1 ? `已投诉 ${e.complaintCount} 次` : "已投诉", tone: "" };
  return { key: "no", label: "", tone: "" };
}

export default function SpecialTopics() {
  const { data, isLoading } = trpc.special.overview.useQuery(undefined, { refetchInterval: 60_000 });
  const [active, setActive] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);

  const visible = useMemo(() => (data?.topics ?? []).filter(t => t.status !== "archived"), [data]);
  const archived = useMemo(() => (data?.topics ?? []).filter(t => t.status === "archived"), [data]);
  // An archived topic stays open only while the 已归档 list is.
  const topic = visible.find(t => t.slug === active) ?? (showArchived ? archived.find(t => t.slug === active) : undefined) ?? visible[0] ?? null;
  const { user } = useAuth();
  const canEdit = user?.role === "admin" || user?.role === "developer";
  const [draft, setDraft] = useState<Draft | null>(null);
  const stale = data?.lastSyncAt && Date.now() - data.lastSyncAt > SYNC_STALE_MS;

  return (
    <div className="space-y-5">
      {isLoading || !data ? <Skeleton className="h-64 w-full" /> : <Dashboard d={data.dashboard} topics={data.topics} canEdit={canEdit} onDraft={setDraft} />}

      <div className="border-t pt-4">
        <div className="flex flex-wrap items-end gap-x-1 border-b">
          {visible.map(t => (
            <button key={t.slug} onClick={() => setActive(t.slug)}
              className={`-mb-px px-3.5 py-2 text-[15px] whitespace-nowrap border-b-2 ${t.slug === topic?.slug ? "border-primary font-semibold text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
              {t.name}{t.status === "setting_up" ? "（立项中）" : ""}
            </button>
          ))}
          <span className="ml-auto flex items-center">
            {canEdit && (
              <button onClick={() => setDraft({ name: "", words: "" })}
                className="flex items-center gap-1 px-3 py-2 text-sm text-muted-foreground hover:text-foreground whitespace-nowrap">
                <Plus className="h-3.5 w-3.5" />新建专项
              </button>
            )}
            {archived.length > 0 && (
              <button aria-expanded={showArchived} onClick={() => setShowArchived(!showArchived)}
                className="flex items-center gap-1 py-2 pl-3 text-sm text-muted-foreground hover:text-foreground whitespace-nowrap">
                已归档（{archived.length}）<ChevronDown className={`h-3.5 w-3.5 transition-transform ${showArchived ? "rotate-180" : ""}`} />
              </button>
            )}
          </span>
        </div>
        {showArchived && archived.length > 0 && (
          <div className="grid grid-cols-1 gap-x-10 border-b py-2 text-sm sm:grid-cols-2 xl:grid-cols-3">
            {archived.map(t => (
              <button key={t.slug} onClick={() => setActive(t.slug)}
                className={`flex items-center justify-between gap-3 py-1.5 text-left ${t.slug === topic?.slug ? "font-semibold text-primary" : "hover:text-primary"}`}>
                <span className="truncate">{t.name}</span><span className="shrink-0 tabular-nums text-muted-foreground">{t.counts.total} 条</span>
              </button>
            ))}
          </div>
        )}
        {stale && <div className="mt-3 text-xs text-amber-700">台账自动更新已中断超过 8 小时（最近一次 {bjTime(data!.lastSyncAt)}）</div>}
        {canEdit && Object.entries(data?.accounts ?? {}).filter(([, a]) => !a.ok).map(([p, a]) => (
          <div key={p} className="mt-3 text-xs text-amber-700">{p}投诉账号{a.error || "未登录"}</div>
        ))}
        {!isLoading && !topic && <div className="py-16 text-center text-sm text-muted-foreground">暂无专项</div>}
        {topic && <TopicView key={topic.slug} topic={topic} onEdit={canEdit ? () => setDraft({ slug: topic.slug, name: topic.name, words: topic.words }) : undefined} canEdit={canEdit} />}
      </div>
      {draft && <TopicDialog draft={draft} onClose={() => setDraft(null)} onDone={slug => { setDraft(null); if (slug) setActive(slug); }} />}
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

/** 立项方框：勾上即立项并持续监控，取消即归档。 */
function EstablishBox({ event, topic, canEdit, onDraft }: { event: Overview["dashboard"]["events"][number]; topic?: Topic; canEdit: boolean; onDraft: (draft: Draft) => void }) {
  const utils = trpc.useUtils();
  const [asking, setAsking] = useState(false);
  const onError = (e: { message: string }) => toast.error(e.message);
  const establish = trpc.special.establish.useMutation({
    onError, onSuccess: async r => { await utils.special.invalidate(); toast.success(r.created ? `已立项，收录 ${r.added} 条` : "这个事件已经立过项"); },
  });
  const setStatus = trpc.special.setStatus.useMutation({
    onError, onSuccess: async (_r, v) => { await utils.special.invalidate(); toast.success(v.status === "archived" ? "已取消立项" : "已恢复立项"); },
  });
  const on = !!topic && topic.status !== "archived";
  const busy = establish.isPending || setStatus.isPending;
  const toggle = () => {
    if (on) return setAsking(true);
    if (topic?.words) return setStatus.mutate({ slug: topic.slug, status: "active" });
    // Without keywords nothing could be collected, so they are asked for first.
    if (topic || !event.words) return onDraft({ slug: topic?.slug, name: topic?.name ?? event.name, words: event.words, eventKey: event.key });
    establish.mutate({ name: event.name.slice(0, 30), words: event.words, eventKey: event.key });
  };
  return (
    <>
      {busy ? <Loader2 className="ml-auto h-4 w-4 shrink-0 animate-spin text-muted-foreground" />
        : <Checkbox checked={on} disabled={!canEdit} onCheckedChange={toggle} aria-label={`立项：${event.name}`} className="ml-auto" />}
      {topic && (
        <AlertDialog open={asking} onOpenChange={setAsking}>
          <AlertDialogContent>
            <AlertDialogHeader><AlertDialogTitle>取消立项并归档「{topic.name}」？</AlertDialogTitle></AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>保留</AlertDialogCancel>
              <AlertDialogAction onClick={() => setStatus.mutate({ slug: topic.slug, status: "archived" })}>取消立项</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </>
  );
}

function Dashboard({ d, topics, canEdit, onDraft }: { d: Overview["dashboard"]; topics: Topic[]; canEdit: boolean; onDraft: (draft: Draft) => void }) {
  const topicOf = (key: string) => topics.find(t => t.status !== "archived" && t.eventKeys.includes(key)) ?? topics.find(t => t.eventKeys.includes(key));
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
              const isNew = !e.prevCount && e.count > 0 && e.trend !== "closed";
              const trend = isNew ? "new" : e.trend;
              return (
                <div key={e.key || e.name} className="rounded-md border px-3 py-2">
                  <div className="flex items-center gap-2">
                    {e.level && <span className={`rounded px-1.5 text-xs font-semibold ${e.level === "P1" ? "bg-red-600 text-white" : e.level === "P2" ? "bg-red-50 text-red-700" : "bg-amber-50 text-amber-700"}`}>{e.level}</span>}
                    <span className="font-medium truncate">{e.name}</span>
                    {e.key && <EstablishBox event={e} topic={topicOf(e.key)} canEdit={canEdit} onDraft={onDraft} />}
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
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [filing, setFiling] = useState<{ entries: Entry[]; clean?: Entry[] } | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [showReviews, setShowReviews] = useState(false);
  const { data: reviews } = trpc.special.reviews.useQuery({ slug: topic.slug });

  const platforms = useMemo(() => Array.from(new Set((entries ?? []).map(e => e.platform).filter(Boolean))), [entries]);
  const rows = useMemo(() => (entries ?? []).filter(e =>
    (platform === "all" || (platform === "core" ? CORE_PLATFORMS.includes(e.platform) : e.platform === platform)) &&
    (link === "all" || (link === "dead" ? e.linkStatus === "dead" : link === "pending" ? !e.url : e.linkStatus === "valid")) &&
    (evidence === "all" || (evidence === "yes") === e.evidenced) &&
    (complaint === "all" || (complaint === "yes" ? e.complained : complaint === "no" ? !e.complained : progress(e).key === complaint)),
  ), [entries, platform, link, evidence, complaint]);

  const fileable = useMemo(() => {
    const all = (entries ?? []).filter(canFile).sort(byNeed);
    return { todo: all.filter(e => !isClean(e)), clean: all.filter(isClean) };
  }, [entries]);
  const filtered = platform !== "core" || link !== "all" || evidence !== "all" || complaint !== "all";
  const show = (state: string) => { setPlatform(state === "all" ? "core" : "all"); setLink("all"); setEvidence("all"); setComplaint(state); };

  const chosen = rows.filter(e => picked.has(e.seq) && canComplain(e));
  const pickable = rows.filter(canComplain).slice(0, MAX_SELECTED);
  const toggle = (seq: number) => setPicked(prev => {
    const next = new Set(prev);
    if (!next.delete(seq)) {
      if (chosen.length >= MAX_SELECTED) { toast.error(`一次最多选 ${MAX_SELECTED} 条`); return prev; }
      next.add(seq);
    }
    return next;
  });
  const dismiss = trpc.special.dismissComplaints.useMutation({
    onError: e => toast.error(e.message),
    onSuccess: async () => { setPicked(new Set()); await utils.special.invalidate(); },
  });

  if (topic.status === "setting_up" && !topic.counts.total) {
    return <div className="py-16 text-center text-sm text-muted-foreground">立项中 · 正在建档统计</div>;
  }
  const c = topic.counts;
  return (
    <div className="space-y-3 pt-2">
      <div className="z-20 space-y-3 bg-background py-2 lg:sticky lg:top-0">
      <div className="flex items-center gap-x-6 gap-y-2 flex-wrap text-[15px]">
        <span>台账 <b>{c.total}</b> 条</span>
        <span>有效 <b>{c.valid}</b></span>
        <span>失效 <b className="text-red-600">{c.dead}</b></span>
        <span>已取证 <b>{c.evidenced}</b></span>
        <span className="flex items-center gap-2">已投诉 <b>{c.complained}</b>
          {canEdit && topic.status === "active" && fileable.todo.length + fileable.clean.length > 0 && (
            <Button size="sm" variant="outline" className="h-7 px-2.5 text-primary"
              onClick={() => setFiling({ entries: fileable.todo, clean: fileable.clean })}>再投诉</Button>
          )}
        </span>
        {c.toConfirm > 0 && <button onClick={() => show("suggested")} className="hover:text-primary">待确认 <b className="text-amber-700">{c.toConfirm}</b></button>}
        {c.queued > 0 && <button onClick={() => show("queued")} className="hover:text-primary">排队中 <b>{c.queued}</b></button>}
        {topic.peak7d && <span className="text-muted-foreground">近7日峰值 <b className="text-foreground">{md(topic.peak7d.day)} · {topic.peak7d.count}条</b></span>}
        <span className="ml-auto flex flex-wrap items-center gap-x-5 gap-y-1 whitespace-nowrap">
          {topic.sheetUrl && <a href={topic.sheetUrl} target="_blank" rel="noreferrer" className="hover:text-primary">Google 台账表</a>}
          {topic.driveUrl && <a href={topic.driveUrl} target="_blank" rel="noreferrer" className="hover:text-primary">Drive 文件夹</a>}
          {topic.screenshotsUrl && <a href={topic.screenshotsUrl} target="_blank" rel="noreferrer" className="hover:text-primary">截图取证</a>}
          {onEdit && topic.status === "active" && <button onClick={onEdit} className="hover:text-primary">关键词</button>}
          {canEdit && <button disabled={setStatus.isPending} onClick={() => topic.status === "archived" ? setStatus.mutate({ slug: topic.slug, status: "active" }) : setArchiving(true)}
            className="hover:text-primary disabled:opacity-50">{topic.status === "archived" ? "恢复" : "归档"}</button>}
        </span>
      </div>

      <div className="flex items-center gap-2 flex-wrap">
        <Filter value={platform} onChange={setPlatform} options={[["core", "核心平台"], ["all", "全部平台"], ...platforms.map(p => [p, p] as [string, string])]} />
        <Filter value={link} onChange={setLink} options={[["all", "链接状态"], ["valid", "有效"], ["dead", "已失效"], ["pending", "链接待核"]]} />
        <Filter value={evidence} onChange={setEvidence} options={[["all", "取证状态"], ["yes", "已截图"], ["no", "未截图"]]} />
        <Filter value={complaint} onChange={setComplaint} options={[["all", "投诉状态"], ["suggested", "待确认"], ["queued", "排队中"], ["failed", "投诉失败"], ["limited", "已限制展示"], ["yes", "已投诉"], ["no", "未投诉"]]} />
        <span className="text-sm text-muted-foreground">共 {rows.length} 条</span>
        {filtered && <button onClick={() => show("all")} className="text-sm text-muted-foreground hover:text-primary">清除筛选</button>}
        {canEdit && chosen.length > 0 && (
          <span className="ml-auto flex items-center gap-2">
            {chosen.some(e => e.complaint && ["suggested", "queued", "failed"].includes(e.complaint.state)) && (
              <Button size="sm" variant="outline" disabled={dismiss.isPending} onClick={() => dismiss.mutate({ slug: topic.slug, seqs: chosen.map(e => e.seq) })}>
                {chosen.every(e => e.complaint?.state === "queued") ? "撤回" : "不投诉"}
              </Button>
            )}
            <Button size="sm" onClick={() => setFiling({ entries: chosen })}>再投诉（{chosen.length}）</Button>
          </span>
        )}
      </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b text-muted-foreground whitespace-nowrap">
              {canEdit && (
                <th className="py-2 pr-2 w-8 text-left">
                  <Checkbox aria-label="全选" disabled={!pickable.length} checked={pickable.length > 0 && pickable.every(e => picked.has(e.seq))}
                    onCheckedChange={v => setPicked(v ? new Set(pickable.map(e => e.seq)) : new Set())} />
                </th>
              )}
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
              <tr><td colSpan={canEdit ? 10 : 9} className="py-10 text-center text-muted-foreground"><Loader2 className="h-5 w-5 animate-spin inline" /></td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={canEdit ? 10 : 9} className="py-10 text-center text-muted-foreground">没有符合条件的条目</td></tr>
            ) : rows.map(e => (
              <tr key={e.seq} className={`border-b ${e.linkStatus === "dead" ? "bg-red-50" : ""}`}>
                {canEdit && (
                  <td className="py-2.5 pr-2 align-top">
                    {canComplain(e) && <Checkbox aria-label={`选择 ${e.seq}`} checked={picked.has(e.seq)} onCheckedChange={() => toggle(e.seq)} />}
                  </td>
                )}
                <td className="py-2.5 pr-2 align-top tabular-nums text-muted-foreground">{e.seq}</td>
                <td className="py-2.5 pr-4 align-top min-w-[260px] max-w-[460px]">
                  <button onClick={() => setOpen(e)} className="text-left line-clamp-2 hover:text-primary">{e.title}</button>
                </td>
                <td className="py-2.5 pr-3 align-top"><span className="rounded border bg-muted/40 px-1.5 py-0.5 text-xs whitespace-nowrap">{e.platform || "—"}</span></td>
                <td className="py-2.5 pr-3 align-top whitespace-nowrap tabular-nums">{bjTime(e.publishedAt)}</td>
                <td className="py-2.5 pr-3 align-top max-w-[180px] truncate" title={e.author ?? ""}>{e.author || "—"}</td>
                <td className="py-2.5 pr-3 align-top tabular-nums">{e.readCount === null ? "—" : e.readCount.toLocaleString()}</td>
                <td className="py-2.5 pr-3 align-top whitespace-nowrap">
                  <span className={progress(e).tone} title={e.complaint?.error ?? undefined}>{progress(e).label}</span>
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
              {open.complaint?.category && (
                <div className="rounded-md border p-3 space-y-1.5">
                  <p><span className="font-medium">{CATEGORIES.find(([k]) => k === open.complaint!.category)?.[1]}</span>{open.complaint.error ? <span className="text-red-600"> · {open.complaint.error}</span> : null}</p>
                  {open.complaint.basis && <p className="text-muted-foreground">“{open.complaint.basis}”</p>}
                  {open.complaint.statement && <p>{open.complaint.statement}</p>}
                  {open.complaint.receipt && <a href={open.complaint.receipt} target="_blank" rel="noreferrer" className="inline-block hover:text-primary underline">投诉截图</a>}
                </div>
              )}
              {open.note && <p className="whitespace-pre-wrap text-muted-foreground">{open.note}</p>}
            </div>
          )}
        </DialogContent>
      </Dialog>
      {(reviews ?? []).length > 0 && (
        <div className="pt-3 text-sm">
          <button aria-expanded={showReviews} onClick={() => setShowReviews(!showReviews)} className="flex items-center gap-1.5 font-medium hover:text-primary">
            每日复查<ChevronDown className={`h-3.5 w-3.5 transition-transform ${showReviews ? "rotate-180" : ""}`} />
          </button>
          {showReviews && (
            <table className="mt-2 tabular-nums">
              <tbody>{reviews!.map(r => (
                <tr key={r.at} className="border-b">
                  <td className="py-1.5 pr-8">{bjTime(r.at)}</td>
                  <td className="pr-8">新增 <b>{r.added}</b></td>
                  <td className="pr-8">失效 <b className={r.dead ? "text-red-600" : ""}>{r.dead}</b></td>
                  <td>台账 <b>{r.total}</b></td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </div>
      )}
      <AlertDialog open={archiving} onOpenChange={setArchiving}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>归档「{topic.name}」？</AlertDialogTitle></AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction onClick={() => setStatus.mutate({ slug: topic.slug, status: "archived" })}>归档</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {filing && <ComplaintDialog slug={topic.slug} entries={filing.entries} clean={filing.clean} onClose={() => setFiling(null)} onDone={() => { setFiling(null); setPicked(new Set()); }} />}
    </div>
  );
}

type Filing = { category: string; statement: string; basis: string; clear?: boolean; doubtful?: boolean };

/** A request to check, not a claim: what goes with a reason the admin picked when the model found no violation. */
const askToCheck = (category: string) => `请核实这条内容是否涉及${CATEGORIES.find(([v]) => v === category)?.[1] ?? "违规"}。`;

/**
 * Every post is confirmed with its own reason; posts without a draft are read by the model first.
 * Opened from the 再投诉 button (clean given) it goes through every post still up: violations are listed as they are found,
 * the others move to 未见违规, where the admin can still take one up.
 */
function ComplaintDialog({ slug, entries, clean, onClose, onDone }: { slug: string; entries: Entry[]; clean?: Entry[]; onClose: () => void; onDone: () => void }) {
  const utils = trpc.useUtils();
  const [listed] = useState(() => [...entries, ...(clean ?? [])]);
  const [taken, setTaken] = useState<Set<number>>(new Set());
  // Every post with a quoted violation is ticked from the start; the admin unticks what should be left alone.
  const [off, setOff] = useState<Set<number>>(new Set());
  const [showClean, setShowClean] = useState(false);
  const [form, setForm] = useState<Record<number, Filing>>(() => Object.fromEntries(listed.map(e => [e.seq,
    { category: e.complaint?.category ?? "", statement: e.complaint?.statement ?? "", basis: e.complaint?.basis ?? "", clear: e.complaint?.state === "clear", doubtful: !!e.complaint?.doubtful }])));
  const set = (seq: number, patch: Partial<Filing>) => setForm(prev => ({ ...prev, [seq]: { ...prev[seq], ...patch } }));
  const draft = trpc.special.draftComplaints.useMutation();
  const confirm = trpc.special.confirmComplaints.useMutation();
  const leave = trpc.special.dismissComplaints.useMutation();
  const [unread] = useState(() => entries.filter(e => !e.complaint?.statement && !isClean(e)).map(e => e.seq));
  const [read, setRead] = useState(0);
  const [reading, setReading] = useState(unread.length > 0);
  const [sending, setSending] = useState(false);
  const stopped = useRef(false);
  useEffect(() => {
    stopped.current = false;
    void (async () => {
      try {
        for (let i = 0; i < unread.length && !stopped.current; i += MAX_SELECTED) {
          const rows = await draft.mutateAsync({ slug, seqs: unread.slice(i, i + MAX_SELECTED) });
          setForm(prev => ({ ...prev, ...Object.fromEntries(rows.filter(r => !prev[r.seq]?.statement)
            .map(r => [r.seq, { category: r.category ?? "", statement: r.statement, basis: r.basis, clear: !r.category, doubtful: r.doubtful }])) }));
          setRead(Math.min(unread.length, i + MAX_SELECTED));
        }
      } catch (e) { toast.error((e as Error).message); }
      setReading(false);
    })();
    return () => { stopped.current = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const send = async () => {
    stopped.current = true;
    setSending(true);
    const items = on.map(e => ({ seq: e.seq, category: form[e.seq].category as "abuse", statement: form[e.seq].statement.trim() }));
    let queued = 0;
    const refused: { seq: number; reason: string }[] = [];
    try {
      for (let i = 0; i < items.length; i += MAX_SELECTED) {
        const r = await confirm.mutateAsync({ slug, items: items.slice(i, i + MAX_SELECTED) });
        queued += r.queued;
        refused.push(...r.refused);
      }
      // Unticked under 再投诉: not offered again.
      const left = clean ? list.filter(e => off.has(e.seq)).map(e => e.seq) : [];
      for (let i = 0; i < left.length; i += MAX_SELECTED) await leave.mutateAsync({ slug, seqs: left.slice(i, i + MAX_SELECTED) });
    } catch (e) { toast.error((e as Error).message); }
    await utils.special.invalidate();
    if (queued) toast.success(`${queued} 条已排队`);
    for (const reason of Array.from(new Set(refused.map(x => x.reason)))) toast.error(`${refused.filter(x => x.reason === reason).map(x => x.seq).join("、")}：${reason}`);
    onDone();
  };
  const list = clean ? listed.filter(e => taken.has(e.seq) || (!form[e.seq].clear && form[e.seq].basis + form[e.seq].statement)) : listed;
  const aside = clean ? listed.filter(e => form[e.seq].clear && !taken.has(e.seq)) : [];
  const pickCategory = (seq: number, category: string) => setForm(prev => {
    const f = prev[seq];
    const own = f.statement.trim() && f.statement !== askToCheck(f.category);
    return { ...prev, [seq]: { ...f, category, statement: f.clear && !own ? askToCheck(category) : f.statement } };
  });
  const close = () => { if (read) void utils.special.invalidate(); onClose(); };
  const on = list.filter(e => !off.has(e.seq));
  const toggle = (seq: number) => setOff(prev => { const next = new Set(prev); if (!next.delete(seq)) next.add(seq); return next; });
  const ready = on.length > 0 && on.every(e => form[e.seq].category && form[e.seq].statement.trim().length >= 8);
  return (
    <Dialog open onOpenChange={v => !v && close()}>
      <DialogContent className="max-w-2xl sm:max-w-2xl">
        <DialogHeader><DialogTitle className="flex items-center gap-3">再投诉 {on.length} 条
          {reading && <span className="flex items-center gap-1 text-sm font-normal text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />核对中 {read}/{unread.length}</span>}</DialogTitle></DialogHeader>
        <div className="max-h-[60vh] min-w-0 space-y-3 overflow-y-auto pr-1">
          {list.map(e => {
            const f = form[e.seq];
            const waiting = reading && !f.statement && !f.clear;
            return (
              <div key={e.seq} className={`min-w-0 rounded-md border p-3 space-y-2 text-sm ${off.has(e.seq) ? "opacity-50" : ""}`}>
                <div className="flex items-start gap-2">
                  <Checkbox checked={!off.has(e.seq)} onCheckedChange={() => toggle(e.seq)} aria-label={`投诉 ${e.seq}`} className="mt-0.5" />
                  <a href={e.url ?? undefined} target="_blank" rel="noreferrer" className="min-w-0 flex-1 line-clamp-2 break-words hover:text-primary">{e.title}</a>
                  {taken.has(e.seq) && <button aria-label={`移除 ${e.seq}`} onClick={() => setTaken(new Set(Array.from(taken).filter(x => x !== e.seq)))} className="text-muted-foreground hover:text-foreground"><X className="h-4 w-4" /></button>}
                </div>
                <div className="flex items-center gap-2 flex-wrap text-xs text-muted-foreground">
                  <span>{e.platform}</span>
                  {e.complained && <span>已投 {Math.max(1, e.complaintCount)} 次</span>}
                  {waiting && <span className="flex items-center gap-1"><Loader2 className="h-3 w-3 animate-spin" />核对中</span>}
                  {f.clear && <span className="text-amber-700">未见违规</span>}
                  {f.doubtful && !f.clear && <span className="text-amber-700">疑似</span>}
                  {f.basis && <span className="min-w-0 break-words">“{f.basis}”</span>}
                </div>
                <div className="flex items-start gap-2">
                  <Select value={f.category} onValueChange={v => pickCategory(e.seq, v)}>
                    <SelectTrigger className="h-9 w-[120px] shrink-0" aria-label={`违规类型 ${e.seq}`}><SelectValue placeholder="违规类型" /></SelectTrigger>
                    <SelectContent>{CATEGORIES.filter(([v]) => !UNSUPPORTED[e.platform]?.includes(v)).map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}</SelectContent>
                  </Select>
                  <Textarea aria-label={`投诉说明 ${e.seq}`} rows={2} maxLength={200} value={f.statement} onChange={ev => set(e.seq, { statement: ev.target.value })}
                    placeholder={f.category === "false" ? "哪句不实，依据是什么" : "哪句话违规"} className="min-w-0 flex-1" />
                </div>
              </div>
            );
          })}
          {aside.length > 0 && (
            <div className="text-sm">
              <button onClick={() => setShowClean(!showClean)} className="flex items-center gap-1 py-1 text-muted-foreground hover:text-primary">
                未见违规（{aside.length}）<ChevronDown className={`h-4 w-4 transition-transform ${showClean || (!list.length && !reading) ? "rotate-180" : ""}`} />
              </button>
              {(showClean || (!list.length && !reading)) && aside.map(e => (
                <div key={e.seq} className="flex items-center gap-3 border-t py-2">
                  <span className="shrink-0 text-xs text-muted-foreground">{e.platform}</span>
                  <a href={e.url ?? undefined} target="_blank" rel="noreferrer" className="min-w-0 flex-1 truncate hover:text-primary">{e.title}</a>
                  <button aria-label={`单独投诉 ${e.seq}`} onClick={() => setTaken(new Set(taken).add(e.seq))}
                    className="shrink-0 text-primary hover:underline">再投诉</button>
                </div>
              ))}
            </div>
          )}
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={close}>取消</Button>
          <Button disabled={!ready || sending} onClick={() => void send()}>
            {sending && <Loader2 className="h-4 w-4 animate-spin" />}确认投诉
          </Button>
        </div>
      </DialogContent>
    </Dialog>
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
