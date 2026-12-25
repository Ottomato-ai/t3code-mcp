// Durable thread ownership log (ownership.jsonl): append-only, never trimmed at HISTORY_LIMIT,
// sanitized against control/BiDi characters, and fail-safe on I/O errors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerPhase2 } from "../dist/tools/phase2.js";
import { LaunchDesk } from "../dist/desk/desk.js";
import { DeskStore } from "../dist/desk/store.js";
import { fakeClient, parse, tempDir, T0 } from "./helpers.mjs";

async function setup(t, opts = {}) {
  const dir = tempDir(t);
  const t3 = fakeClient(opts);
  const clock = { now: opts.now ?? T0 };
  const memory = { status: "ok", commitPercent: 50, blocks: false, detail: null, ...(opts.memory ?? {}) };
  const store = new DeskStore(dir);
  const desk = new LaunchDesk({
    store,
    cap: opts.cap ?? 2,
    readMemory: () => memory,
    now: () => clock.now,
    pollMs: 20,
    shellIntervalMs: 0,
  });
  const server = new McpServer({ name: "test", version: "0" });
  registerPhase2(server, () => t3, () => desk);
  const client = new Client({ name: "test-client", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(() => client.close());
  const call = async (name, args) => parse(await client.callTool({ name, arguments: args }));
  return { dir, t3, clock, store, desk, call };
}

function readOwnership(dir) {
  const file = join(dir, "ownership.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("DeskStore.logOwnership appends untrimmed ownership.jsonl lines beyond HISTORY_LIMIT (200)", (t) => {
  const dir = tempDir(t);
  const store = new DeskStore(dir);
  assert.equal(store.ownershipFile, join(dir, "ownership.jsonl"));
  for (let i = 0; i < 210; i++) {
    const ok = store.logOwnership({
      thread_id: `t-${i}`,
      project_id: "p1",
      project: "Scratch",
      workspace_root: "/tmp/scratch",
      title: `Task ${i}`,
      lane: "Lane A",
      provider: "claude",
      model: "claude-opus-4-6",
      runtime_mode: "full-access",
      queue_entry: `q-${i}`,
      owner_session_id: "sess-1",
      owner_agent_id: "gemini",
      handoff_id: `h-${i}`,
      report_protected: i === 0,
    });
    assert.equal(ok, true);
  }
  const rows = readOwnership(dir);
  assert.equal(rows.length, 210);
  assert.equal(rows[0].schema, "t3code-mcp.ownership/v1");
  assert.equal(rows[0].thread_id, "t-0");
  assert.equal(rows[0].report_protected, true);
  assert.equal(rows[209].thread_id, "t-209");
  assert.equal(rows[209].report_protected, false);
  assert.ok(Number.isFinite(Date.parse(rows[0].at)));
});

test("DeskStore.logOwnership strips control/BiDi characters and clamps oversized strings to keep NDJSON single-line", (t) => {
  const dir = tempDir(t);
  const store = new DeskStore(dir);
  const ok = store.logOwnership({
    thread_id: "t-hostile\n\r\u202E\u2028",
    project_id: "p1\x00\u2029",
    project: "Scratch\u200F",
    workspace_root: `/repo/${"w".repeat(1200)}`,
    title: `Title\nInjected\u2028\u2029\u202E${"t".repeat(400)}`,
    lane: `Lane\x07\u2028\u202E${"l".repeat(400)}`,
    provider: "claude\x1B",
    model: "model\r\n",
    runtime_mode: "full-access",
    queue_entry: "q-1",
    owner_session_id: `s-${"a".repeat(600)}\u202E`,
    owner_agent_id: `agent-${"b".repeat(100)}\x07`,
    handoff_id: `h-${"c".repeat(400)}\n`,
    report_protected: false,
  });
  assert.equal(ok, true);
  const raw = readFileSync(join(dir, "ownership.jsonl"), "utf8");
  assert.equal(raw.includes("\u2028"), false);
  assert.equal(raw.includes("\u2029"), false);
  const lines = raw.trim().split("\n");
  assert.equal(lines.length, 1);
  const row = JSON.parse(lines[0]);
  assert.equal(row.thread_id, "t-hostile");
  assert.equal(row.project_id, "p1");
  assert.equal(row.project, "Scratch");
  assert.equal(row.workspace_root.length, 1024);
  assert.equal(row.title.length, 256);
  assert.ok(!/[\r\n\u202E\x00-\x1F]/.test(row.title));
  assert.equal(row.lane.length, 256);
  assert.equal(row.owner_session_id.length, 512);
  assert.equal(row.owner_agent_id.length, 64);
  assert.equal(row.handoff_id.length, 256);
});

test("create_thread writes ownership.jsonl with optional owner metadata on launch, and omits it when queued or failed", async (t) => {
  const { dir, t3, clock, call } = await setup(t, { cap: 1 });
  // 1. Successful launch with explicit owner metadata
  const r = await call("create_thread", {
    projectId: "p1",
    message: "build feature",
    lane: "Lead Lane",
    owner_session_id: "gemini-direct-123",
    owner_agent_id: "gemini",
    handoff_id: "handoff-42",
    report_protected: true,
  });
  assert.equal(r.created, true);
  const rowsAfterFirst = readOwnership(dir);
  assert.equal(rowsAfterFirst.length, 1);
  assert.equal(rowsAfterFirst[0].schema, "t3code-mcp.ownership/v1");
  assert.equal(rowsAfterFirst[0].thread_id, r.threadId);
  assert.equal(rowsAfterFirst[0].project_id, "p1");
  assert.equal(rowsAfterFirst[0].project, "Scratch");
  assert.equal(rowsAfterFirst[0].workspace_root, "C:/scratch");
  assert.equal(rowsAfterFirst[0].lane, "Lead Lane");
  assert.equal(rowsAfterFirst[0].owner_session_id, "gemini-direct-123");
  assert.equal(rowsAfterFirst[0].owner_agent_id, "gemini");
  assert.equal(rowsAfterFirst[0].handoff_id, "handoff-42");
  assert.equal(rowsAfterFirst[0].report_protected, true);

  // 2. Queued launch (at cap) must NOT append to ownership.jsonl
  t3.state.running = [r.threadId];
  const queued = await call("create_thread", {
    projectId: "p1",
    message: "second task",
    lane: "Lead Lane",
    owner_session_id: "gemini-direct-123",
  });
  assert.equal(queued.queued, true);
  assert.equal(readOwnership(dir).length, 1);

  // 3. Failed thread.create must NOT append to ownership.jsonl.
  const failSetup = await setup(t, { cap: 2, dispatchError: new Error("boom") });
  const failed = await failSetup.call("create_thread", {
    projectId: "p1",
    message: "third task",
    lane: "Lead Lane",
  });
  assert.equal(failed.isError, true);
  assert.equal(readOwnership(failSetup.dir).length, 0);
});

test("create_thread still returns created: true if ownership.jsonl cannot be written", async (t) => {
  const { dir, store, call } = await setup(t, { cap: 2 });
  // Create a directory at ownership.jsonl so appendFileSync fails with EISDIR/EPERM.
  mkdirSync(join(dir, "ownership.jsonl"));
  const directOk = store.logOwnership({
    thread_id: "t-fail",
    project_id: "p1",
    project: "Scratch",
    workspace_root: null,
    title: "Fail",
    lane: "Lead Lane",
    provider: "claude",
    model: "claude-opus-4-6",
    runtime_mode: "full-access",
    queue_entry: "q-fail",
    owner_session_id: null,
    owner_agent_id: null,
    handoff_id: null,
    report_protected: false,
  });
  assert.equal(directOk, false);
  const r = await call("create_thread", {
    projectId: "p1",
    message: "still succeeds",
    lane: "Lead Lane",
  });
  assert.equal(r.created, true);
  assert.ok(typeof r.threadId === "string" && r.threadId.length > 0);
});
