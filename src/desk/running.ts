// Running count for the launch cap: read from T3 at decision time (same shell data as list_threads),
// verifying V2 synthetic shell "ready" sessions against thread detail so stopped threads free slots immediately.
import { T3Error } from "../client.js";
import type { ShellSnapshot, ThreadDetailSnapshot } from "../model.js";

/**
 * Session states that hold a live provider process. Checked against T3 server 0.0.45
 * (resources/server.asar, provider runtime ingestion): "interrupted" is set only on
 * turn.aborted and the provider session stays up (session.exited sets "stopped"). "idle" is
 * in the schema, but no code path writes it. "error" is set on a failed turn (process alive)
 * and on a failed turn start (maybe no process), so it is not counted; a send to such a
 * thread is gated.
 */
export const LIVE_SESSION_STATES = ["running", "ready", "starting", "interrupted"];

/** Max concurrent GET /api/orchestration/threads/:id checks when verifying synthetic V2 ready threads. */
export const VERIFY_CONCURRENCY = 6;

/** Max synthetic V2 ready threads verified per pass; any excess fail closed (kept counted). */
export const MAX_DETAIL_VERIFY = 30;

export interface ThreadDetailSource {
  thread?: (threadId: string, opts?: { turnLimit?: number }) => Promise<Pick<ThreadDetailSnapshot, "thread">>;
}

export interface ResolveRunningOptions {
  concurrency?: number;
  maxVerify?: number;
}

export function runningThreadIds(shell: Pick<ShellSnapshot, "threads">): string[] {
  return shell.threads
    .filter((t) => !t.archivedAt && LIVE_SESSION_STATES.includes(t.session?.status ?? ""))
    .map((t) => t.id);
}

function updatedMs(iso: string | undefined): number {
  const n = Date.parse(iso ?? "");
  return Number.isFinite(n) ? n : Number.NEGATIVE_INFINITY;
}

/**
 * Resolve live running thread ids for the launch cap.
 * Non-synthetic live threads (active runs and V1 shell sessions) are kept with zero extra calls.
 * Synthetic V2 shell "ready" threads (IDLE_RELEASE_MS heuristic) are verified against thread detail
 * (providerSessions) with bounded concurrency and cap; transient errors fail closed (kept counted).
 */
export async function resolveRunningThreadIds(
  client: ThreadDetailSource,
  shell: Pick<ShellSnapshot, "threads">,
  opts: ResolveRunningOptions = {},
): Promise<string[]> {
  const live = shell.threads.filter((t) => !t.archivedAt && LIVE_SESSION_STATES.includes(t.session?.status ?? ""));
  const synthetic = live.filter((t) => t.session?.synthetic === true);
  if (synthetic.length === 0 || typeof client.thread !== "function") {
    return live.map((t) => t.id);
  }

  const maxVerify =
    typeof opts.maxVerify === "number" && Number.isFinite(opts.maxVerify)
      ? Math.min(MAX_DETAIL_VERIFY, Math.max(0, Math.floor(opts.maxVerify)))
      : MAX_DETAIL_VERIFY;
  const concurrency =
    typeof opts.concurrency === "number" && Number.isFinite(opts.concurrency)
      ? Math.min(VERIFY_CONCURRENCY, Math.max(1, Math.floor(opts.concurrency)))
      : VERIFY_CONCURRENCY;
  const sorted = [...synthetic].sort((a, b) => {
    const ua = updatedMs(a.updatedAt);
    const ub = updatedMs(b.updatedAt);
    return ua === ub ? 0 : ub - ua;
  });
  const toCheck = sorted.slice(0, maxVerify);
  const overflow = sorted.slice(maxVerify);

  const kept = new Set<string>(live.filter((t) => t.session?.synthetic !== true).map((t) => t.id));
  for (const t of overflow) kept.add(t.id);

  const readThread = client.thread.bind(client);
  let cursor = 0;
  const worker = async () => {
    while (cursor < toCheck.length) {
      const t = toCheck[cursor++];
      try {
        const detail = await readThread(t.id, { turnLimit: 1 });
        const dt = detail?.thread;
        if (!dt || typeof dt !== "object" || dt.id !== t.id) {
          kept.add(t.id);
          continue;
        }
        const detailLive =
          LIVE_SESSION_STATES.includes(dt.session?.status ?? "") ||
          Boolean(dt.activeRunId) ||
          dt.latestTurn?.state === "running" ||
          dt.hasPendingApprovals === true ||
          dt.hasPendingUserInput === true;
        if (!dt.archivedAt && detailLive) {
          kept.add(t.id);
        }
      } catch (e) {
        // 404 means the thread was deleted; any other error fails closed so we never over-admit.
        if (e instanceof T3Error && e.status === 404) continue;
        kept.add(t.id);
      }
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, toCheck.length) }, () => worker());
  await Promise.all(workers);

  return live.filter((t) => kept.has(t.id)).map((t) => t.id);
}
