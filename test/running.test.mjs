// Running-thread resolution under V2: verify synthetic shell "ready" threads against thread detail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRunningThreadIds, runningThreadIds } from "../dist/desk/running.js";
import { T3Error } from "../dist/client.js";
import { shellFromV2, detailFromV2 } from "../dist/v2.js";
import { NOW, MIN, iso, v2Thread, v2Shell, v2Run, v2Session, v2Detail } from "./v2-fixtures.mjs";

const mkThread = (id, status, opts = {}) => ({
  id,
  projectId: "p1",
  title: `thread ${id}`,
  createdAt: iso(60 * MIN),
  updatedAt: opts.updatedAt ?? iso(10 * MIN),
  archivedAt: opts.archivedAt ?? null,
  session: status === null ? null : { threadId: id, status, ...(opts.synthetic ? { synthetic: true } : {}) },
});

const mkDetail = (id, status, opts = {}) => ({
  snapshotSequence: 1,
  thread: {
    ...mkThread(id, status, { archivedAt: opts.archivedAt }),
    messages: [],
    activities: [],
  },
});

test("non-synthetic live threads are kept with zero detail calls", async () => {
  const calls = [];
  const client = {
    async thread(id, opts) {
      calls.push({ id, opts });
      return mkDetail(id, "stopped");
    },
  };
  const shell = {
    threads: [
      mkThread("t-run", "running"),
      mkThread("t-start", "starting"),
      mkThread("t-v1-ready", "ready"),
      mkThread("t-int", "interrupted"),
      mkThread("t-stop", "stopped"),
      mkThread("t-arch", "ready", { archivedAt: iso(MIN), synthetic: true }),
    ],
  };
  const ids = await resolveRunningThreadIds(client, shell);
  assert.deepEqual(ids, ["t-run", "t-start", "t-v1-ready", "t-int"]);
  assert.equal(calls.length, 0);
});

test("synthetic ready threads are verified via thread({ turnLimit: 1 }): stopped/error/null/archived/404 excluded, live kept", async () => {
  const calls = [];
  const responses = {
    "s-stopped": () => mkDetail("s-stopped", "stopped"),
    "s-error": () => mkDetail("s-error", "error"),
    "s-null": () => mkDetail("s-null", null),
    "s-archived": () => mkDetail("s-archived", "ready", { archivedAt: iso(MIN) }),
    "s-404": () => { throw new T3Error("not found", { status: 404 }); },
    "s-ready": () => mkDetail("s-ready", "ready"),
    "s-running": () => mkDetail("s-running", "running"),
  };
  const client = {
    async thread(id, opts) {
      calls.push({ id, opts });
      return responses[id]();
    },
  };
  const shell = {
    threads: [
      mkThread("active-1", "running"),
      ...Object.keys(responses).map((id) => mkThread(id, "ready", { synthetic: true })),
    ],
  };
  const ids = await resolveRunningThreadIds(client, shell);
  assert.deepEqual(ids, ["active-1", "s-ready", "s-running"]);
  assert.equal(calls.length, Object.keys(responses).length);
  assert.ok(calls.every((c) => c.opts?.turnLimit === 1));
});

test("transient thread detail errors fail closed (thread stays counted as running)", async () => {
  const client = {
    async thread(id) {
      if (id === "s-500") throw new T3Error("server error", { status: 500 });
      if (id === "s-net") throw new Error("socket hang up");
      return mkDetail(id, "stopped");
    },
  };
  const shell = {
    threads: [
      mkThread("s-500", "ready", { synthetic: true }),
      mkThread("s-net", "ready", { synthetic: true }),
      mkThread("s-ok", "ready", { synthetic: true }),
    ],
  };
  const ids = await resolveRunningThreadIds(client, shell);
  assert.deepEqual(ids, ["s-500", "s-net"]);
});

test("missing client.thread falls back to runningThreadIds (fail closed)", async () => {
  const shell = {
    threads: [
      mkThread("a", "running"),
      mkThread("b", "ready", { synthetic: true }),
    ],
  };
  const ids = await resolveRunningThreadIds({}, shell);
  assert.deepEqual(ids, runningThreadIds(shell));
});

test("verification respects bounded concurrency and fails closed past maxVerify cap", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const verified = [];
  const client = {
    async thread(id) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      verified.push(id);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      return mkDetail(id, "stopped");
    },
  };
  const shell = {
    threads: [
      mkThread("old-1", "ready", { synthetic: true, updatedAt: iso(25 * MIN) }),
      mkThread("mid-1", "ready", { synthetic: true, updatedAt: iso(15 * MIN) }),
      mkThread("new-1", "ready", { synthetic: true, updatedAt: iso(2 * MIN) }),
      mkThread("new-2", "ready", { synthetic: true, updatedAt: iso(4 * MIN) }),
      mkThread("new-3", "ready", { synthetic: true, updatedAt: iso(6 * MIN) }),
    ],
  };
  const ids = await resolveRunningThreadIds(client, shell, { concurrency: 2, maxVerify: 3 });
  assert.ok(maxInFlight <= 2, `maxInFlight ${maxInFlight} must not exceed 2`);
  assert.deepEqual(verified.sort(), ["new-1", "new-2", "new-3"]);
  // The 2 oldest threads beyond maxVerify=3 stay conservatively counted (fail closed).
  assert.deepEqual(ids, ["old-1", "mid-1"]);
});

test("V2 shell + detail end-to-end: detached thread within 30 min is excluded while live idle session stays counted", async () => {
  const shell = shellFromV2(
    v2Shell([
      v2Thread({ id: "t-run", status: "running", activeRunId: "r1", latestRunId: "r1" }),
      v2Thread({ id: "t-detached", status: "completed", latestRunId: "r2", latestRunCompletedAt: iso(5 * MIN) }),
      v2Thread({ id: "t-idle-live", status: "completed", latestRunId: "r3", latestRunCompletedAt: iso(5 * MIN) }),
    ]),
    { now: NOW },
  );
  // Raw shell heuristic still marks both recent completed threads as ready.
  assert.deepEqual(runningThreadIds(shell).sort(), ["t-detached", "t-idle-live", "t-run"]);

  const details = {
    "t-detached": detailFromV2(v2Detail({ thread: { id: "t-detached" }, runs: [v2Run({ id: "r2" })], providerSessions: [] }), {}),
    "t-idle-live": detailFromV2(
      v2Detail({ thread: { id: "t-idle-live" }, runs: [v2Run({ id: "r3" })], providerSessions: [v2Session({ status: "ready" })] }),
      {},
    ),
  };
  const client = {
    async thread(id) {
      return details[id];
    },
  };
  const ids = await resolveRunningThreadIds(client, shell);
  assert.deepEqual(ids.sort(), ["t-idle-live", "t-run"]);
});
