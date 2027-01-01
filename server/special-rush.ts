// 专项处置加急：管理员手动立项（或恢复立项、改关键词）后立即启动，不等定时。
// 页面记下标记 → 本机 evidence.py rush 每分钟看一次 → 马上采集、截图 → 截完马上核对并投诉。
import { listSpecialTasks, SETTLE_MS, type SpecialD1, type SpecialTask } from "./special-auto";

export const RUSH_KEY = "special_rush";
/** After this the topic runs on the normal schedule only. */
export const RUSH_MS = 60 * 60_000;
/** Posts behind a login wall stay untaken: without these limits the Mac would come back for them every minute. */
const MAX_RUNS = 4;
const RUN_GAP_MS = 5 * 60_000;

type Rush = { at: number; started?: boolean; runs?: number; ranAt?: number };
type RushState = Record<string, Rush>;

async function readRush(client: SpecialD1, now: number): Promise<RushState> {
  const row = await client.prepare("SELECT configValue FROM sysConfigs WHERE configKey = ?").bind(RUSH_KEY).first<{ configValue: string }>();
  let state: RushState = {};
  try { state = JSON.parse(row?.configValue || "{}") as RushState; } catch { /* start afresh */ }
  return Object.fromEntries(Object.entries(state).filter(([, r]) => now - Number(r?.at) < RUSH_MS));
}

async function writeRush(client: SpecialD1, state: RushState, now: number) {
  await client.prepare(`INSERT INTO sysConfigs (configKey, configValue, updatedAt) VALUES (?, ?, ?)
    ON CONFLICT(configKey) DO UPDATE SET configValue = excluded.configValue, updatedAt = excluded.updatedAt`)
    .bind(RUSH_KEY, JSON.stringify(state), Math.floor(now / 1000)).run();
}

export async function markRush(client: SpecialD1, slug: string, now = Date.now()) {
  await writeRush(client, { ...(await readRush(client, now)), [slug]: { at: now } }, now);
}

/**
 * What the Mac has to do right now. `start` is true once per press; `tasks` are the posts of those topics that still need
 * a picture or their text. With `take`, this counts as a run.
 */
export async function rushWork(client: SpecialD1, take: boolean, limit = 200, now = Date.now()): Promise<{ start: boolean; tasks: SpecialTask[] }> {
  const state = await readRush(client, now);
  const start = Object.values(state).some(r => !r.started);
  const due = Object.keys(state).filter(slug => (state[slug].runs ?? 0) < MAX_RUNS && now - (state[slug].ranAt ?? 0) >= RUN_GAP_MS);
  const tasks = due.length ? await listSpecialTasks(client, limit, now, due) : [];
  if (take && (start || tasks.length)) {
    for (const slug of Object.keys(state)) state[slug].started = true;
    if (tasks.length) for (const slug of due) Object.assign(state[slug], { runs: (state[slug].runs ?? 0) + 1, ranAt: now });
    await writeRush(client, state, now);
  }
  return { start, tasks };
}

/** Rounds run at :40; a second one just before or during it would only compete with it. */
const besideRound = (now: number) => { const minute = new Date(now).getUTCMinutes(); return minute >= 30 && minute < 55; };

/** Cloud work that follows a start: file what is already stored, search X, then file what the fresh collection brought. */
export function startMessages(now = Date.now()): { body: Record<string, unknown>; delaySeconds?: number }[] {
  return [
    { body: { kind: "special_collect", scheduledTime: now } },
    ...(besideRound(now) ? [] : [{ body: { kind: "bootstrap", cycleId: `monitor_primary_social:${now}`, profile: "monitor_primary_social", scheduledTime: now, rush: true } }]),
    // The Mac needs about 6 minutes for its round, and a post settles for 10 before it is filed.
    { body: { kind: "special_collect", scheduledTime: now }, delaySeconds: SETTLE_MS / 1000 + 8 * 60 },
  ];
}
