/**
 * Cloudflare Workers / Pages Functions entry point.
 *
 * This module creates a Hono application that mirrors the Express server in
 * server/_core/index.ts but runs on the Cloudflare Workers runtime.
 *
 * Key adaptations from Express → Hono/Workers:
 * - Express → Hono (Web-standard Request/Response)
 * - @trpc/server/adapters/express → @trpc/server/adapters/fetch
 * - node:crypto → Web Crypto API
 * - node-cron → Cloudflare Cron Triggers (scheduled handler)
 * - process.env → c.env (Cloudflare bindings)
 */

// Polyfill MessagePort for undici in Cloudflare Workers environment
if (typeof MessagePort === "undefined") {
  (globalThis as any).MessagePort = class MessagePort {};
}

import { Hono } from "hono";
import { boundedJson } from "./bounded-json";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { sql } from "drizzle-orm";
import { COOKIE_NAME } from "../shared/const";
import { SECURITY_HEADERS } from "../shared/security-headers";
import {
  appRouter,
  runCloudflareGeoWeeklyShard,
  runScheduledCollection,
  runScheduledMonitorCycle,
} from "../server/routers";
import { getBootErrors, getBootInfo } from "../server/_core/boot";
import { withCloudflareEnv } from "../server/_core/cloudflare-env";
import {
  getDb,
  getSchedulerConfig,
  getSysConfig,
  setSysConfig,
  withHyperdriveDatabase,
  type HyperdriveBinding,
} from "../server/db";
import {
  authenticateRequestCf,
  registerAuthRoutesCf,
} from "./cf-auth";

// ─── Types ───
export interface Env {
  DATABASE_URL: string;
  JWT_SECRET: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_BASE_URL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM?: string;
  AUTH_ALLOWED_EMAIL?: string;
  ENABLE_CLOUDFLARE_CRON?: string;
  CLOUDFLARE_CRON_MODE?: string;
  CLOUDFLARE_MONITOR_CRON?: string;
  CLOUDFLARE_CANARY_MAX_KEYWORDS?: string;
  CLOUDFLARE_CANARY_MAX_ARTICLES?: string;
  CLOUDFLARE_CANARY_SOURCES?: string;
  CLOUDFLARE_PRIMARY_MAX_KEYWORDS?: string;
  CLOUDFLARE_PRIMARY_CRON?: string;
  CLOUDFLARE_PRIMARY_NEWS_MAX_ARTICLES?: string;
  CLOUDFLARE_PRIMARY_NEWS_SOURCES?: string;
  CLOUDFLARE_PRIMARY_SOCIAL_MAX_ARTICLES?: string;
  CLOUDFLARE_PRIMARY_SOCIAL_SOURCES?: string;
  CLOUDFLARE_AI_MODEL?: string;
  CLOUDFLARE_AI_MAX_TOKENS?: string;
  CLOUDFLARE_GEO_WEEKLY_ENABLED?: string;
  CLOUDFLARE_GEO_WEEKLY_ALL_PLATFORMS?: string;
  CLOUDFLARE_GEO_WEEKLY_MAX_CELLS?: string;
  CLOUDFLARE_GEO_WEEKLY_CONCURRENCY?: string;
  CLOUDFLARE_MAINTENANCE_OFFSET_MINUTES?: string;
  AI?: {
    run(model: string, input: Record<string, unknown>): Promise<unknown>;
  };
  HYPERDRIVE?: HyperdriveBinding;
  /** 专项处置同步口令（Muse 推送用，Pages Secret）。 */
  SPECIAL_SYNC_TOKEN?: string;
  /** 行业动态 / 宏观只读口令（Muse 简报读取用，Pages Secret）。 */
  MUSE_READ_TOKEN?: string;
  CHINESE_SOCIAL_BROWSER?: Fetcher;
}

// ─── App ───
export const app = new Hono<{ Bindings: Env }>();

// Scope one Hyperdrive-backed mysql2 connection to each API request. Static
// assets bypass this Worker at the Cloudflare routing layer.
app.use("*", async (c, next) => {
  await withCloudflareEnv(c.env, async () => {
    if (!c.env.HYPERDRIVE) {
      await next();
      return;
    }
    await withHyperdriveDatabase(c.env.HYPERDRIVE, async () => {
      await next();
    });
  });
});

// Same protection as client/public/_headers, which Pages applies to static files only.
app.use("*", async (c, next) => {
  await next();
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(name, value);
});

// ─── Health ───
app.get("/api/health", async (c) => {
  let dbOk = false;
  try {
    const db = await getDb();
    if (db) {
      await Promise.race([
        db.all(sql`SELECT 1`),
        new Promise((_r, rej) => setTimeout(() => rej(new Error("db health timeout")), 3000)),
      ]);
      dbOk = true;
    }
  } catch {
    dbOk = false;
  }
  const bootErrors = getBootErrors();
  const ok = dbOk && bootErrors.length === 0;
  return c.json({ ok, db: dbOk, ...getBootInfo(), bootErrors }, ok ? 200 : 503);
});

// ─── Auth Routes (register, login, Google OAuth) ───
registerAuthRoutesCf(app);

async function proxyChineseSocialAuth(c: Parameters<typeof authenticateRequestCf>[0], path: string) {
  const user = await authenticateRequestCf(c);
  if (!user || !["admin", "developer"].includes(user.role)) return c.json({ error: "forbidden" }, 403);
  if (!c.env.CHINESE_SOCIAL_BROWSER) return c.json({ error: "social Browser binding unavailable" }, 503);
  const response = await c.env.CHINESE_SOCIAL_BROWSER.fetch(`https://chinese-social-browser${path}`, {
    method: c.req.method,
    headers: { "content-type": "application/json" },
    body: c.req.method === "GET" ? undefined : await c.req.text(),
  });
  return new Response(response.body, { status: response.status, headers: response.headers });
}

app.get("/api/chinese-social/auth/status", c => proxyChineseSocialAuth(c, "/auth/status"));
app.post("/api/chinese-social/auth/start", c => proxyChineseSocialAuth(c, "/auth/start"));
app.post("/api/chinese-social/auth/poll", c => proxyChineseSocialAuth(c, "/auth/poll"));
app.post("/api/chinese-social/auth/verify", c => proxyChineseSocialAuth(c, "/auth/verify"));
app.post("/api/chinese-social/auth/import", c => proxyChineseSocialAuth(c, "/auth/import"));

// ─── Telegram Webhook ───
app.post("/api/telegram/webhook", async (c) => {
  try {
    const body = await c.req.json();
    const secretToken = c.req.header("x-telegram-bot-api-secret-token");
    const { handleTelegramUpdate } = await import("../server/monitor/telegram-connect");
    await handleTelegramUpdate(body, secretToken || undefined);
  } catch (e: any) {
    console.warn("[telegram webhook]", e?.message || e);
  }
  return c.json({ ok: true });
});

// ─── tRPC ───
app.all("/api/trpc/*", async (c) => {
  const env = c.env;
  // The tRPC fetch adapter builds its own Response, so a cookie deleted on the Hono context never
  // reached the browser and 退出登录 kept the session. Emit the expiry through responseMeta instead.
  let clearCookie = false;
  return fetchRequestHandler({
    responseMeta: () => (clearCookie
      ? { headers: { "set-cookie": `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None` } }
      : {}),
    endpoint: "/api/trpc",
    req: c.req.raw,
    router: appRouter,
    createContext: async () => {
      // Authenticate from cookie
      const user = await authenticateRequestCf(c);
      return {
        req: c.req.raw,
        res: null,
        user,
        clearSessionCookie: () => {
          clearCookie = true;
        },
      };
    },
  });
});

// ─── GEO batch round (streamed) ───
// A collection round runs several model calls (30–150s each). Through trongeo.asia a request that has
// not sent response headers is cut with a 524 after ~120s, which cancelled rounds mid-call: the calls
// were billed, nothing was saved and the rows were re-run. Send headers at once, keep the connection
// alive with whitespace, and write the JSON result when the round ends.
app.post("/api/geo/execute-round", async (c) => {
  const user = await authenticateRequestCf(c);
  const body = (await c.req.json().catch(() => ({}))) as { batchId?: string; concurrency?: number };
  const caller = appRouter.createCaller({ req: c.req.raw, res: null, user, clearSessionCookie: () => {} } as any);
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const send = (text: string) => writer.write(encoder.encode(text)).catch(() => {});
  void send(" ");
  const heartbeat = setInterval(() => void send(" "), 15_000);
  const work = caller.collections
    .executeNextBatch({ batchId: String(body.batchId ?? ""), concurrency: body.concurrency, streamed: true })
    .then(
      (result) => ({ result }),
      (error: any) => ({ error: { message: error?.message || String(error), code: error?.code ?? null } }),
    )
    .then(async (payload) => {
      clearInterval(heartbeat);
      await send(JSON.stringify(payload));
      await writer.close().catch(() => {});
    });
  try { c.executionCtx.waitUntil(work); } catch {}
  return new Response(readable, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store, no-transform",
      "x-content-type-options": "nosniff",
    },
  });
});

// ─── 专项处置同步（Muse → TRONGEO，Bearer 口令；只写专项镜像表） ───
async function specialSync(c: any, work: (m: typeof import("../server/special-topics")) => Promise<Record<string, unknown>>) {
  const m = await import("../server/special-topics");
  if (!c.env.SPECIAL_SYNC_TOKEN) return c.json({ ok: false, error: "sync not configured" }, 503);
  if (!m.syncAuthorized(c.req.header("authorization"), c.env.SPECIAL_SYNC_TOKEN)) return c.json({ ok: false, error: "unauthorized" }, 401);
  try {
    const result = await work(m);
    return c.json({ ok: true, ...result, server_time: Date.now() });
  } catch (e: any) {
    if (e instanceof m.SyncValidationError) return c.json({ ok: false, error: "invalid payload", details: e.details }, 400);
    console.log(JSON.stringify({ event: "special_sync.failed", error: String(e?.message || e).slice(0, 300) }));
    return c.json({ ok: false, error: "sync failed" }, 500);
  }
}
const readJson = async (c: any) => {
  const body = await c.req.json().catch(() => undefined);
  return body;
};
const syncSlug = (c: any, m: typeof import("../server/special-topics")) => {
  const r = m.topicSchema.shape.slug.safeParse(c.req.param("slug"));
  if (!r.success) throw new m.SyncValidationError([{ index: null, field: "slug", message: r.error.issues[0]?.message || "slug 无效" }]);
  return r.data;
};
app.post("/api/sync/topics", c => specialSync(c, async m => m.upsertTopics(m.parseBatch(m.topicSchema, await readJson(c), "topics", 50))));
app.post("/api/sync/topics/:slug/entries", c => specialSync(c, async m => {
  const slug = syncSlug(c, m);
  return m.upsertEntries(slug, m.parseBatch(m.entrySchema, await readJson(c), "entries", 2000));
}));
app.post("/api/sync/topics/:slug/reviews", c => specialSync(c, async m => {
  const slug = syncSlug(c, m);
  return m.addReviews(slug, m.parseBatch(m.reviewSchema, await readJson(c), "reviews", 500));
}));
app.delete("/api/sync/topics/:slug/entries/:seq", c => specialSync(c, async m => {
  const slug = syncSlug(c, m);
  const seq = Number(c.req.param("seq"));
  if (!Number.isInteger(seq) || seq <= 0) throw new m.SyncValidationError([{ index: null, field: "seq", message: "序号须为正整数" }]);
  return m.deleteEntry(slug, seq);
}));

// ─── 行业动态 / 宏观只读接口（Muse 简报 ← TRONGEO，Bearer 口令；只查询） ───
async function museRead(c: any, work: (m: typeof import("../server/muse-read")) => Promise<Record<string, unknown>>) {
  c.header("cache-control", "no-store");
  const { syncAuthorized } = await import("../server/special-topics");
  if (!c.env.MUSE_READ_TOKEN) return c.json({ ok: false, error: "read api not configured" }, 503);
  if (!syncAuthorized(c.req.header("authorization"), c.env.MUSE_READ_TOKEN)) return c.json({ ok: false, error: "unauthorized" }, 401);
  try {
    const result = await work(await import("../server/muse-read"));
    return c.json({ ok: true, server_time: Date.now(), ...result });
  } catch (e: any) {
    if (e?.name === "ZodError") return c.json({ ok: false, error: "invalid query", details: e.issues.map((i: any) => `${i.path.join(".")}: ${i.message}`) }, 400);
    console.log(JSON.stringify({ event: "muse_read.failed", error: String(e?.message || e).slice(0, 300) }));
    return c.json({ ok: false, error: "read failed" }, 500);
  }
}
app.get("/api/read/industry", c => museRead(c, m => m.readIndustry(m.industryQuery.parse(c.req.query()))));
app.get("/api/read/macro", c => museRead(c, m => m.readMacro()));

// ─── Model trials (streamed) ───
// 早晚报样稿 / 分拣试跑 call a model for 30–150s; stream like execute-round so the request is not cut at ~120s.
app.post("/api/model-trial", async (c) => {
  const user = await authenticateRequestCf(c);
  const body = (await c.req.json().catch(() => ({}))) as { type?: string; kind?: "am" | "pm"; model?: string; triageModel?: string; limit?: number };
  const caller = appRouter.createCaller({ req: c.req.raw, res: null, user, clearSessionCookie: () => {} } as any);
  const encoder = new TextEncoder();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const send = (text: string) => writer.write(encoder.encode(text)).catch(() => {});
  void send(" ");
  const heartbeat = setInterval(() => void send(" "), 15_000);
  const model = String(body.model ?? "");
  const run = body.type === "triage"
    ? caller.industry.previewTriage({ model, limit: body.limit ?? 40 })
    : caller.briefs.preview({ kind: body.kind === "pm" ? "pm" : "am", model, triageModel: body.triageModel || undefined });
  const work = Promise.resolve(run)
    .then(
      (result) => ({ result }),
      (error: any) => ({ error: { message: error?.message || String(error), code: error?.code ?? null } }),
    )
    .then(async (payload) => {
      clearInterval(heartbeat);
      await send(JSON.stringify(payload));
      await writer.close().catch(() => {});
    });
  try { c.executionCtx.waitUntil(work); } catch {}
  return new Response(readable, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store, no-transform", "x-content-type-options": "nosniff" },
  });
});

// ─── Cloudflare Cron Triggers ───
// A once-per-minute dispatcher preserves the user-configurable cron expressions
// stored in MySQL. ENABLE_CLOUDFLARE_CRON remains false while Cloud Run is the
// active scheduler, preventing duplicate collection/report jobs during migration.

function matchesCronField(field: string, value: number, min: number, max: number): boolean {
  return field.split(",").some((entry) => {
    const [rangePart, stepPart] = entry.trim().split("/");
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step < 1) return false;

    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [rawStart, rawEnd] = rangePart.split("-");
        start = Number(rawStart);
        end = Number(rawEnd);
      } else {
        start = Number(rangePart);
        end = start;
      }
    }
    if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
    if (value < start || value > end) return false;
    return (value - start) % step === 0;
  });
}

function shanghaiParts(timestamp: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    minute: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    day: "2-digit",
    month: "2-digit",
    weekday: "short",
  }).formatToParts(new Date(timestamp));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  const weekdays: Record<string, number> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  };
  return {
    minute: Number(get("minute")),
    hour: Number(get("hour")),
    day: Number(get("day")),
    month: Number(get("month")),
    weekday: weekdays[get("weekday")] ?? 0,
  };
}

export function cronMatches(expression: string, timestamp: number): boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const time = shanghaiParts(timestamp);
  return (
    matchesCronField(fields[0], time.minute, 0, 59) &&
    matchesCronField(fields[1], time.hour, 0, 23) &&
    matchesCronField(fields[2], time.day, 1, 31) &&
    matchesCronField(fields[3], time.month, 1, 12) &&
    matchesCronField(fields[4].replace(/^7$/, "0"), time.weekday, 0, 6)
  );
}

const CF_CRON_STATUS_KEYS = {
  mode: "cf_cron_mode",
  task: "cf_cron_last_task",
  status: "cf_cron_last_status",
  startedAt: "cf_cron_last_started_at",
  finishedAt: "cf_cron_last_finished_at",
  summary: "cf_cron_last_summary",
  error: "cf_cron_last_error",
} as const;

const CF_GEO_WEEKLY_STATUS_KEYS = {
  mode: "cf_geo_weekly_mode",
  task: "cf_geo_weekly_last_task",
  status: "cf_geo_weekly_last_status",
  startedAt: "cf_geo_weekly_last_started_at",
  finishedAt: "cf_geo_weekly_last_finished_at",
  summary: "cf_geo_weekly_last_summary",
  error: "cf_geo_weekly_last_error",
} as const;

type CloudflareStatusField = keyof typeof CF_CRON_STATUS_KEYS;
type CloudflareStatusKeys = Record<CloudflareStatusField, string>;

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function recordCloudflareCronStatus(
  values: Partial<Record<CloudflareStatusField, string>>,
  keys: CloudflareStatusKeys = CF_CRON_STATUS_KEYS,
) {
  await Promise.all(
    Object.entries(values).map(([key, value]) =>
      setSysConfig(keys[key as CloudflareStatusField], value ?? ""),
    ),
  );
}

async function runObservedCloudflareTask<T>(
  mode: string,
  task: string,
  work: () => Promise<T>,
  statusKeys: CloudflareStatusKeys = CF_CRON_STATUS_KEYS,
): Promise<T> {
  await recordCloudflareCronStatus({
    mode,
    task,
    status: "running",
    startedAt: String(Date.now()),
    error: "",
  }, statusKeys);
  try {
    const result = await work();
    const resultRecord = result && typeof result === "object"
      ? result as Record<string, unknown>
      : null;
    const analysisFailed = Number(resultRecord?.analysisFailed || 0);
    const itemFailed = Number(resultRecord?.failed || 0);
    const partialFailure = analysisFailed > 0 || itemFailed > 0;
    await recordCloudflareCronStatus({
      status: partialFailure ? "partial_failure" : "success",
      finishedAt: String(Date.now()),
      summary: boundedJson(result ?? null),
      error: partialFailure
        ? `${analysisFailed} analysis failures; ${itemFailed} pipeline failures`
        : "",
    }, statusKeys);
    return result;
  } catch (error) {
    await recordCloudflareCronStatus({
      status: "failed",
      finishedAt: String(Date.now()),
      error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
    }, statusKeys);
    throw error;
  }
}

export async function getCloudflareCronStatus() {
  const readStatus = async (keys: CloudflareStatusKeys) => Object.fromEntries(await Promise.all(
    Object.entries(keys).map(async ([name, key]) => [name, await getSysConfig(key)] as const),
  ));
  return {
    ...await readStatus(CF_CRON_STATUS_KEYS),
    weeklyGeo: await readStatus(CF_GEO_WEEKLY_STATUS_KEYS),
  };
}

export async function runCloudflareScheduledTasks(event: ScheduledEvent, env: Env) {
  if (!env.HYPERDRIVE) throw new Error("HYPERDRIVE binding is required for scheduled work");

  await withHyperdriveDatabase(env.HYPERDRIVE, async () => {
    const mode = env.CLOUDFLARE_CRON_MODE === "full"
      ? "full"
      : env.CLOUDFLARE_CRON_MODE === "primary"
        ? "primary"
        : "canary";
    const maintenanceOffsetMinutes = positiveInt(env.CLOUDFLARE_MAINTENANCE_OFFSET_MINUTES, 15);
    const maintenanceTime = shanghaiParts(event.scheduledTime - maintenanceOffsetMinutes * 60_000);
    const saved = await getSchedulerConfig();

    if (mode === "full") {
      if (saved?.enabled && cronMatches(saved.cronExpression, event.scheduledTime)) {
        await runObservedCloudflareTask(mode, "collection", () =>
          runScheduledCollection(saved.concurrency),
        );
      }
      if (saved?.monitorEnabled && cronMatches(saved.monitorCron, event.scheduledTime)) {
        await runObservedCloudflareTask(mode, "monitor", () => runScheduledMonitorCycle());
      }
    } else if (mode === "primary") {
      // Free Workers are limited to 50 external subrequests per invocation.
      // Split news discovery (Serper/RSS + page fetches) from sources that
      // already provide full content, and run both ahead of unchanged Cloud Run.
      const profiles = [
        {
          task: "monitor_primary_news",
          minute: 15,
          maxArticles: positiveInt(env.CLOUDFLARE_PRIMARY_NEWS_MAX_ARTICLES, 12),
          sources: env.CLOUDFLARE_PRIMARY_NEWS_SOURCES || "serper,rss",
        },
        {
          task: "monitor_primary_social",
          minute: 40,
          maxArticles: positiveInt(env.CLOUDFLARE_PRIMARY_SOCIAL_MAX_ARTICLES, 14),
          // The queue-backed Cron Worker owns the Cloudflare-native Binance
          // Browser/Serper chain. Cloud Run is comparison-only, never a runtime fallback.
          sources: env.CLOUDFLARE_PRIMARY_SOCIAL_SOURCES || "gate_square,telegram,x",
        },
      ];
      const primaryCron = env.CLOUDFLARE_PRIMARY_CRON || "15,40 1,3,5,7,9,11,13,19 * * *";
      const localTime = shanghaiParts(event.scheduledTime);
      const profile = event.cron === primaryCron
        ? profiles.find((candidate) => candidate.minute === localTime.minute)
        : undefined;
      if (saved?.monitorEnabled && profile) {
        const sourceNames = profile.sources.split(",").map((value) => value.trim()).filter(Boolean);
        await runObservedCloudflareTask(mode, profile.task, () =>
          runScheduledMonitorCycle(undefined, {
            maxKeywords: positiveInt(env.CLOUDFLARE_PRIMARY_MAX_KEYWORDS, 100),
            maxArticles: profile.maxArticles,
            sourceNames,
            suppressNotifications: false,
            recordSchedulerRun: false,
          }),
        );
      }
      if (
        profile?.minute === 40 &&
        env.CLOUDFLARE_GEO_WEEKLY_ENABLED === "true"
      ) {
        await runObservedCloudflareTask(
          mode,
          "geo_weekly_openrouter_shard",
          () => runCloudflareGeoWeeklyShard({
            maxCells: positiveInt(env.CLOUDFLARE_GEO_WEEKLY_MAX_CELLS, 6),
            concurrency: positiveInt(env.CLOUDFLARE_GEO_WEEKLY_CONCURRENCY, 3),
            timestamp: event.scheduledTime,
            allPlatforms: env.CLOUDFLARE_GEO_WEEKLY_ALL_PLATFORMS === "true",
          }),
          CF_GEO_WEEKLY_STATUS_KEYS,
        );
      }
    } else {
      const canaryCron = env.CLOUDFLARE_MONITOR_CRON || "35 11 * * *";
      if (saved?.monitorEnabled && cronMatches(canaryCron, event.scheduledTime)) {
        const sourceNames = (env.CLOUDFLARE_CANARY_SOURCES || "serper")
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean);
        await runObservedCloudflareTask(mode, "monitor_canary", () =>
          runScheduledMonitorCycle("qdr:w", {
            maxKeywords: positiveInt(env.CLOUDFLARE_CANARY_MAX_KEYWORDS, 1),
            maxArticles: positiveInt(env.CLOUDFLARE_CANARY_MAX_ARTICLES, 2),
            sourceNames,
            suppressNotifications: true,
            recordSchedulerRun: false,
          }),
        );
      }
    }

    const localTime = shanghaiParts(event.scheduledTime);
    const primaryDailyMaintenance =
      mode === "primary" &&
      event.cron === (env.CLOUDFLARE_PRIMARY_CRON || "15,40 1,3,5,7,9,11,13,19 * * *") &&
      localTime.hour === 3 &&
      localTime.minute === 40;
    const maintenanceWindow =
      (maintenanceTime.hour === 4 && maintenanceTime.minute === 30) ||
      primaryDailyMaintenance;

    if (maintenanceWindow) {
      const { cleanupOldArticles } = await import("../server/monitor/cleanup");
      await runObservedCloudflareTask(mode, "cleanup", cleanupOldArticles);
    }
    // The primary social event also carries maintenance once per day, keeping
    // all of this Worker inside the account's one remaining Free-plan Cron slot.
    if (maintenanceWindow && localTime.weekday === 5) {
      const { generateMonitorReport, weeklyPeriodOf } = await import("../server/monitor/report");
      const lastWeek = weeklyPeriodOf(weeklyPeriodOf(event.scheduledTime).startMs - 1);
      await runObservedCloudflareTask(mode, "weekly_report", () =>
        generateMonitorReport("weekly", lastWeek.reportPeriod),
      );
    }
    if (maintenanceWindow && localTime.day === 1) {
      const { generateMonitorReport, monthlyPeriodOf } = await import("../server/monitor/report");
      const lastMonth = monthlyPeriodOf(monthlyPeriodOf(Date.now()).startMs - 1);
      await runObservedCloudflareTask(mode, "monthly_report", () =>
        generateMonitorReport("monthly", lastMonth.reportPeriod),
      );
    }
  });
}

export default {
  fetch: app.fetch,

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    if (env.ENABLE_CLOUDFLARE_CRON !== "true") return;
    ctx.waitUntil(
      withCloudflareEnv(env, () =>
        runCloudflareScheduledTasks(event, env).catch((error) => {
          console.error(`[Cloudflare Cron] ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        }),
      ),
    );
  },
};
