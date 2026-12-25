import { beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "../server/db";
import { processMonitorQueue, type QueueEnv, type QueueTask } from "./monitor-queue";

vi.mock("../server/db", async (importOriginal) => ({
  ...await importOriginal<typeof import("../server/db")>(),
  getSysConfig: vi.fn(async () => null),
  withHyperdriveDatabase: (_binding: unknown, work: () => unknown) => work(),
}));

async function deliver(env: Record<string, unknown>, attempts = 1) {
  const ack = vi.fn(), retry = vi.fn(), send = vi.fn();
  const body: QueueTask = { kind: "alert_email", subject: "【负面舆情·预警高】t", html: "<p>b</p>" };
  await processMonitorQueue(
    { messages: [{ body, ack, retry, attempts }] } as unknown as MessageBatch<QueueTask>,
    { HYPERDRIVE: {}, MONITOR_QUEUE: { send }, ...env } as unknown as QueueEnv,
  );
  return { ack, retry, send };
}

describe("alert mails handed over by the ingest Worker", () => {
  const configured = { RESEND_API_KEY: "k", AUTH_ALLOWED_EMAIL: "owner@example.com" };
  beforeEach(() => { vi.mocked(db.getSysConfig).mockResolvedValue(null as any); });

  it("are sent to the configured recipient", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const { ack, retry } = await deliver(configured);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toMatchObject({ to: ["owner@example.com"], subject: "【负面舆情·预警高】t" });
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  it("are retried when the mail service fails, and dropped after the last try", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    const first = await deliver(configured);
    expect(first.retry).toHaveBeenCalledOnce();
    expect(first.ack).not.toHaveBeenCalled();
    expect((await deliver(configured, 4)).ack).toHaveBeenCalledOnce();
  });

  it("never go back into the queue", async () => {
    expect((await deliver({})).send).not.toHaveBeenCalled();
  });
});
