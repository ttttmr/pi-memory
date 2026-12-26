import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, readdir, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { createMemoryTestDirectory } from "../test/memory-fixtures.ts";
import {
  claimMemoryDream, finishMemoryDream, hasActiveMemoryDream, markProjectDreamLaunch, pendingMemoryScheduleMessages,
  readMemorySchedule, readMemoryScheduleSessionIds, recordMemoryTurn, recordMemoryTurns,
} from "./memory-schedule.ts";
import {
  createMemoryStoreHandle, listMemoryNotes, readMemoryNote, resolveMemoryProject, writeMemoryNote,
  type MemoryStoreHandle,
} from "./memory-store.ts";

async function recordFixtureTurns(handle: MemoryStoreHandle, count = 50, sessionId = "fixture-session") {
  for (let index = 0; index < count; index++) {
    await recordMemoryTurn(handle, { sessionId, entryId: `leaf-${index}` });
  }
}

function schedulePath(handle: MemoryStoreHandle): string { return join(handle.directory, ".dream-state.json"); }

async function runScheduleProcess(program: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", program], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let errors = "";
    child.stdout.on("data", (data) => { output += data; });
    child.stderr.on("data", (data) => { errors += data; });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(output.trim()) : reject(new Error(errors || output)));
  });
}

test("read-only missing schedule never creates storage; fifty user messages persist across handles and sessions without notes", async (ctx) => {
  const directory = await createMemoryTestDirectory(ctx);
  const root = join(directory, "memory");
  const handle = createMemoryStoreHandle(root, "/fixture-project", "project");
  assert.deepEqual(await readMemorySchedule(handle), { observedTurns: 0, processedTurns: 0, pendingTurns: 0, due: false });
  assert.deepEqual(await readdir(directory), []);
  await recordFixtureTurns(handle, 25, "session-a");
  const restored = createMemoryStoreHandle(root, "/fixture-project", "project");
  await recordFixtureTurns(restored, 25, "session-b");
  assert.deepEqual(await readMemorySchedule(handle), { observedTurns: 50, processedTurns: 0, pendingTurns: 50, due: true });
  assert.deepEqual(await listMemoryNotes(handle), []);
  assert.deepEqual((await readdir(handle.directory)).sort(), [".dream-state.json", ".identity.json"]);
  assert.equal((await stat(schedulePath(handle))).mode & 0o777, 0o600);
  await assert.rejects(readMemoryNote(handle, ".dream-state.json"), /Memory path/);
  const moduleUrl = new URL("./memory-schedule.ts", import.meta.url).href;
  const output = await runScheduleProcess(`import {readMemorySchedule} from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(await readMemorySchedule(${JSON.stringify(restored)})));`);
  assert.equal(JSON.parse(output).pendingTurns, 50);
});

test("replayed user messages are durably deduplicated across sessions, branches and processed batches", async (ctx) => {
  const root = await createMemoryTestDirectory(ctx);
  const handle = createMemoryStoreHandle(root, "/fixture-project", "project");
  await recordFixtureTurns(handle, 1, "a");
  await recordFixtureTurns(handle, 1, "b");
  const restored = createMemoryStoreHandle(root, "/fixture-project", "project");
  assert.equal((await recordMemoryTurn(restored, { sessionId: "a", entryId: "leaf-0" })).observedTurns, 2);
  assert.equal((await recordMemoryTurn(restored, { sessionId: "a", entryId: "leaf-1" })).observedTurns, 3);
  assert.equal((await recordMemoryTurn(restored, { sessionId: "b", entryId: "leaf-0" })).observedTurns, 3);
  assert.equal((await recordMemoryTurn(restored, { sessionId: "a", entryId: "leaf-0" })).observedTurns, 3);
  await recordFixtureTurns(handle, 50, "fill");
  const claim = await claimMemoryDream(handle, { ownerId: "runner" });
  assert.ok(claim);
  await finishMemoryDream(handle, claim, { success: true });
  assert.equal((await recordMemoryTurn(restored, { sessionId: "a", entryId: "leaf-0" })).pendingTurns, 0);
});

test("active dream lookup is read-only for missing, live, expired and released current leases", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const directory = await createMemoryTestDirectory(ctx);
  const handle = createMemoryStoreHandle(join(directory, "memory"), "/fixture-project", "project");
  assert.equal(await hasActiveMemoryDream(handle), false);
  assert.deepEqual(await readdir(directory), []);
  await recordFixtureTurns(handle);
  assert.equal(await hasActiveMemoryDream(handle), false);
  const claim = await claimMemoryDream(handle, { ownerId: "runner" });
  assert.ok(claim);
  const before = await readFile(schedulePath(handle), "utf8");
  assert.equal(await hasActiveMemoryDream(handle), true);
  assert.equal((await readMemorySchedule(handle)).due, true, "Due work and a live lease are independent facts");
  ctx.mock.timers.tick(1_829_999);
  assert.equal(await hasActiveMemoryDream(handle), true);
  ctx.mock.timers.tick(1);
  assert.equal(await hasActiveMemoryDream(handle), false);
  assert.equal(await readFile(schedulePath(handle), "utf8"), before, "Expired lease lookup never rewrites work");
  const replacement = await claimMemoryDream(handle, { ownerId: "next" });
  assert.ok(replacement);
  assert.equal(await hasActiveMemoryDream(handle), true);
  await finishMemoryDream(handle, replacement, { success: false });
  assert.equal(await hasActiveMemoryDream(handle), false);
  await assert.rejects(hasActiveMemoryDream({ ...handle, scope: "global" }), /only for project/);
});

test("active dream lookup respects both raw and migrated legacy leases without writing state", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const legacy = { observedTurns: 8, processedTurns: 0, sessions: [{ sessionId: "old", entryId: "leaf" }],
    claim: { ownerId: "old-runner", token: "00000000-0000-4000-8000-000000000000", generation: 8, expiresAt: 1_330_000 } };
  const raw = JSON.stringify(legacy);
  await writeFile(schedulePath(handle), raw);
  assert.equal(await hasActiveMemoryDream(handle), true);
  assert.equal(await readFile(schedulePath(handle), "utf8"), raw);
  await recordMemoryTurn(handle, { sessionId: "new", entryId: "user" });
  const migrated = await readFile(schedulePath(handle), "utf8");
  assert.equal(JSON.parse(migrated).version, 3);
  assert.equal(await hasActiveMemoryDream(handle), true);
  ctx.mock.timers.tick(330_000);
  assert.equal(await hasActiveMemoryDream(handle), false);
  assert.equal(await readFile(schedulePath(handle), "utf8"), migrated);
  await writeFile(schedulePath(handle), raw);
  assert.equal(await hasActiveMemoryDream(handle), false);
  assert.equal(await readFile(schedulePath(handle), "utf8"), raw);
  await writeFile(schedulePath(handle), "{invalid");
  await assert.rejects(hasActiveMemoryDream(handle));
  assert.equal(await readFile(schedulePath(handle), "utf8"), "{invalid");
});

test("automatic claims need fifty user messages; success acknowledges only its captured generation and sessions", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 49);
  assert.equal(await claimMemoryDream(handle, { ownerId: "runner" }), null);
  await recordMemoryTurn(handle, { sessionId: "fixture-session", entryId: "leaf-49", sessionFile: "/synthetic/session.jsonl" });
  const claim = await claimMemoryDream(handle, { ownerId: "runner" });
  assert.ok(claim);
  assert.equal(claim.generation, 50);
  assert.deepEqual(claim.sessions, [{ sessionId: "fixture-session", sessionFile: "/synthetic/session.jsonl" }]);
  await recordMemoryTurn(handle, { sessionId: "new-session", entryId: "new-leaf" });
  await finishMemoryDream(handle, claim, { success: true });
  assert.deepEqual(await readMemorySchedule(handle), { observedTurns: 51, processedTurns: 50, pendingTurns: 1, due: false });
  await recordFixtureTurns(handle, 49, "later-session");
  const next = await claimMemoryDream(handle, { ownerId: "runner" });
  assert.ok(next);
  assert.deepEqual(next.sessions, [{ sessionId: "new-session" }, { sessionId: "later-session" }]);
  await finishMemoryDream(handle, next, { success: true });
  assert.deepEqual(await readMemorySchedule(handle), { observedTurns: 100, processedTurns: 100, pendingTurns: 0, due: false });
  assert.equal((await readdir(handle.directory)).includes(".history"), false);
});

test("failure and cancellation retain all pending work; another runner never steals a current lease", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle);
  const claim = await claimMemoryDream(handle, { ownerId: "first" });
  assert.ok(claim);
  assert.equal(await claimMemoryDream(handle, { ownerId: "second" }), null);
  await finishMemoryDream(handle, claim, { success: false });
  assert.equal((await readMemorySchedule(handle)).pendingTurns, 50);
  const next = await claimMemoryDream(handle, { ownerId: "second" });
  assert.ok(next);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(finishMemoryDream(handle, next, { success: true }, controller.signal), { name: "AbortError" });
  assert.equal((await readMemorySchedule(handle)).pendingTurns, 50);
  await finishMemoryDream(handle, next, { success: false });
  const empty = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/empty-project", "project");
  assert.equal(await claimMemoryDream(empty, { ownerId: "runner" }), null);
  assert.equal((await readMemorySchedule(empty)).pendingTurns, 0);
});

test("queued turn records and concurrent same-process claims serialize on the note mutation queue", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await Promise.all(Array.from({ length: 50 }, (_, index) => recordMemoryTurn(handle, { sessionId: `session-${index}`, entryId: "leaf" })));
  const note = await withFileMutationQueue(handle.path, () => writeMemoryNote(handle, { path: "note.md", content: "fixture", expectedHash: null }));
  const claims = await Promise.all(["first", "second"].map((ownerId) => claimMemoryDream({ ...handle }, { ownerId })));
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal((await readMemoryNote(handle, "note.md"))?.hash, note.hash);
  assert.equal((await readMemorySchedule(handle)).observedTurns, 50);
});

test("competing process claims produce one owner, never duplicate work", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle);
  const moduleUrl = new URL("./memory-schedule.ts", import.meta.url).href;
  const results = await Promise.all(["first", "second"].map((ownerId) => runScheduleProcess(`
    import {claimMemoryDream} from ${JSON.stringify(moduleUrl)};
    try { console.log(JSON.stringify(await claimMemoryDream(${JSON.stringify(handle)}, {ownerId:${JSON.stringify(ownerId)}}))); }
    catch(error) { if (!error.message.includes("Memory store locked")) throw error; console.log("null"); }
  `)));
  const claims = results.map((output) => JSON.parse(output));
  assert.equal(claims.filter(Boolean).length, 1);
  await finishMemoryDream(handle, claims.find(Boolean), { success: true });
  assert.equal((await readMemorySchedule(handle)).pendingTurns, 0);
});

test("expired logical lease recovers using fake time, but never steals a filesystem lock", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle);
  const original = await claimMemoryDream(handle, { ownerId: "old" });
  assert.ok(original);
  assert.equal(original.expiresAt, 2_830_000);
  ctx.mock.timers.tick(1_800_000);
  assert.equal(await claimMemoryDream(handle, { ownerId: "new" }), null, "Lease covers the entire thirty-minute worker timeout");
  ctx.mock.timers.tick(29_999);
  assert.equal(await claimMemoryDream(handle, { ownerId: "new" }), null);
  ctx.mock.timers.tick(1);
  await mkdir(`${handle.directory}.lock`);
  await assert.rejects(claimMemoryDream(handle, { ownerId: "new" }), /Memory store locked/);
  assert.deepEqual(await readdir(`${handle.directory}.lock`), []);
  await rmdir(`${handle.directory}.lock`);
  const replacement = await claimMemoryDream(handle, { ownerId: "new" });
  assert.ok(replacement);
  assert.notEqual(replacement.token, original.token);
  const before = await readFile(schedulePath(handle), "utf8");
  await assert.rejects(finishMemoryDream(handle, original, { success: true }), /ownership mismatch/);
  assert.equal(await readFile(schedulePath(handle), "utf8"), before);
  await finishMemoryDream(handle, replacement, { success: true });
  await assert.rejects(finishMemoryDream(handle, original, { success: true }), /ownership mismatch/);
  assert.equal((await readMemorySchedule(handle)).processedTurns, 50);
});

test("claim owner, token, generation and expiry must all match before acknowledging work", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle);
  const claim = await claimMemoryDream(handle, { ownerId: "runner" });
  assert.ok(claim);
  const before = await readFile(schedulePath(handle), "utf8");
  for (const forged of [{ ...claim, ownerId: "other" }, { ...claim, token: "00000000-0000-4000-8000-000000000000" },
    { ...claim, generation: 49 }, { ...claim, expiresAt: claim.expiresAt + 1 }]) {
    await assert.rejects(finishMemoryDream(handle, forged, { success: true }), /ownership mismatch/);
    assert.equal(await readFile(schedulePath(handle), "utf8"), before);
  }
  await finishMemoryDream(handle, claim, { success: false });
});

test("corrupt JSON, unknown state fields and invalid counters fail closed without resetting evidence", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const valid = JSON.parse(await readFile(schedulePath(handle), "utf8"));
  const corrupt = ["{invalid", "null", "[]", "{}", JSON.stringify({ ...valid, unexpected: true }),
    JSON.stringify({ ...valid, processedTurns: 2 }), JSON.stringify({ ...valid, observedTurns: -1 }),
    JSON.stringify({ ...valid, observedTurns: 1.5 }), JSON.stringify({ ...valid, claim: {} }),
    JSON.stringify({ ...valid, messages: [] }),
    JSON.stringify({ ...valid, messages: [...valid.messages, ...valid.messages] }),
    JSON.stringify({ ...valid, messages: [{ sessionId: "a", entryId: "b", unexpected: true }] })];
  for (const content of corrupt) {
    await writeFile(schedulePath(handle), content);
    await assert.rejects(readMemorySchedule(handle));
    await assert.rejects(recordMemoryTurn(handle, { sessionId: "next", entryId: "leaf" }));
    await assert.rejects(claimMemoryDream(handle, { ownerId: "runner" }));
    assert.equal(await readFile(schedulePath(handle), "utf8"), content);
  }
  await writeFile(schedulePath(handle), JSON.stringify(valid));
  const identity = join(handle.directory, ".identity.json");
  await writeFile(identity, JSON.stringify({ identity: "/other", scope: "project" }));
  await assert.rejects(readMemorySchedule(handle), /identity/);
  await assert.rejects(recordMemoryTurn(handle, { sessionId: "next", entryId: "leaf" }), /identity/);
  assert.equal(await readFile(schedulePath(handle), "utf8"), JSON.stringify(valid));
});

test("symlinked schedule, identity and directories are refused without touching their targets", async (ctx) => {
  const root = await createMemoryTestDirectory(ctx);
  const handle = createMemoryStoreHandle(root, "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const outside = join(root, "outside.json");
  await writeFile(outside, "fixture outside evidence");
  await unlink(schedulePath(handle));
  await symlink(outside, schedulePath(handle));
  await assert.rejects(readMemorySchedule(handle));
  await assert.rejects(recordMemoryTurn(handle, { sessionId: "next", entryId: "leaf" }));
  assert.equal(await readFile(outside, "utf8"), "fixture outside evidence");
  await unlink(schedulePath(handle));
  await unlink(join(handle.directory, ".identity.json"));
  await symlink(outside, join(handle.directory, ".identity.json"));
  await assert.rejects(readMemorySchedule(handle), /identity/);
  const linked = createMemoryStoreHandle(root, "/linked-project", "project");
  await symlink(handle.directory, linked.directory);
  await assert.rejects(readMemorySchedule(linked), /unsafe/);
  await assert.rejects(recordMemoryTurn(linked, { sessionId: "next", entryId: "leaf" }), /unsafe/);
  const rootAlias = join(root, "alias");
  await symlink(root, rootAlias);
  await assert.rejects(readMemorySchedule(createMemoryStoreHandle(rootAlias, "/project", "project")), /unsafe/);
});

test("pending schedules scale past 1000 sessions and reject explicitly at the 1 MiB byte bound without discarding pending work", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const manyPending = { version: 2, observedTurns: 1000, processedTurns: 0,
    messages: Array.from({ length: 1000 }, (_, index) => ({ sessionId: `session-${index}`, entryId: "leaf" })), legacy: null, claim: null };
  await writeFile(schedulePath(handle), JSON.stringify(manyPending));
  const afterOverflow = await recordMemoryTurn(handle, { sessionId: "session-1000", entryId: "leaf" });
  assert.equal(afterOverflow.observedTurns, 1001);
  assert.equal(afterOverflow.pendingTurns, 1001);
  assert.equal((await readMemoryScheduleSessionIds(handle)).size, 1001);
  assert.equal((await recordMemoryTurn(handle, { sessionId: "session-0", entryId: "updated" })).observedTurns, 1002);
  const large = { version: 2, observedTurns: 150, processedTurns: 0, messages: Array.from({ length: 150 }, (_, index) =>
    ({ sessionId: `session-${index}-${"s".repeat(3400)}`, entryId: "e".repeat(3400) })), legacy: null, claim: null };
  assert.ok(Buffer.byteLength(JSON.stringify(large)) < 1024 * 1024);
  await writeFile(schedulePath(handle), JSON.stringify(large));
  const largeBefore = await readFile(schedulePath(handle), "utf8");
  // Add enough valid identifiers to cross the aggregate byte bound, not the per-identifier bound.
  let rejected = false;
  for (let index = 0; index < 5; index++) {
    const prior = await readFile(schedulePath(handle), "utf8");
    try { await recordMemoryTurn(handle, { sessionId: `${index}-${"s".repeat(4090)}`, entryId: "e".repeat(4096) }); }
    catch (error) {
      assert.match(String(error), /1 MiB/);
      assert.equal(await readFile(schedulePath(handle), "utf8"), prior);
      rejected = true;
      break;
    }
  }
  assert.ok(rejected);
  assert.ok(largeBefore.length > 1_000_000);
  await writeFile(schedulePath(handle), "x".repeat(1024 * 1024 + 1));
  await assert.rejects(readMemorySchedule(handle), /limit/);
});

test("invalid inputs and global handles never create storage; pre-aborted turns remain unobserved", async (ctx) => {
  const directory = await createMemoryTestDirectory(ctx);
  const root = join(directory, "memory");
  const handle = createMemoryStoreHandle(root, "/fixture-project", "project");
  for (const turn of [{ sessionId: "", entryId: "leaf" }, { sessionId: "session", entryId: "\uD800" },
    { sessionId: "s".repeat(4097), entryId: "leaf" }]) {
    await assert.rejects(recordMemoryTurn(handle, turn), /sessionId and entryId/);
  }
  await assert.rejects(claimMemoryDream(handle, { ownerId: "" }), /ownerId/);
  const global = createMemoryStoreHandle(root, "/fixture-project", "global");
  await assert.rejects(readMemorySchedule(global), /only for project/);
  await assert.rejects(recordMemoryTurn(global, { sessionId: "session", entryId: "leaf" }), /only for project/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(recordMemoryTurn(handle, { sessionId: "session", entryId: "leaf" }, controller.signal), { name: "AbortError" });
  assert.deepEqual(await readdir(directory), []);
});

test("legacy completed-turn work migrates explicitly without counting it as user messages or stealing its lease", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const legacy = { observedTurns: 12, processedTurns: 8,
    sessions: [{ sessionId: "old-session", entryId: "assistant-leaf" }],
    claim: { ownerId: "old-runner", token: "00000000-0000-4000-8000-000000000000", generation: 12, expiresAt: 1_330_000 } };
  const original = JSON.stringify(legacy);
  await writeFile(schedulePath(handle), original);
  assert.deepEqual(await readMemorySchedule(handle), {
    observedTurns: 0, processedTurns: 0, pendingTurns: 0, due: true, legacyPendingTurns: 4,
  });
  assert.equal(await readFile(schedulePath(handle), "utf8"), original, "Read-only migration does not mutate storage");
  assert.equal(await claimMemoryDream(handle, { ownerId: "new-runner" }), null);
  await recordMemoryTurn(handle, { sessionId: "new-session", entryId: "user-1", sessionFile: "/synthetic/new.jsonl" });
  ctx.mock.timers.tick(330_000);
  const claim = await claimMemoryDream(handle, { ownerId: "new-runner" });
  assert.ok(claim);
  assert.equal(claim.generation, 1);
  assert.deepEqual(claim.sessions, [{ sessionId: "old-session" }, { sessionId: "new-session", sessionFile: "/synthetic/new.jsonl" }]);
  await finishMemoryDream(handle, claim, { success: false });
  assert.equal((await readMemorySchedule(handle)).legacyPendingTurns, 4);
  const retry = await claimMemoryDream(handle, { ownerId: "new-runner" });
  assert.ok(retry);
  await recordMemoryTurn(handle, { sessionId: "new-session", entryId: "user-2" });
  await finishMemoryDream(handle, retry, { success: true });
  assert.deepEqual(await readMemorySchedule(handle), { observedTurns: 2, processedTurns: 1, pendingTurns: 1, due: false });
  const persisted = JSON.parse(await readFile(schedulePath(handle), "utf8"));
  assert.equal(persisted.version, 3);
  assert.equal(persisted.legacy, null);
  assert.equal(persisted.messages.length, 2, "Processed user IDs remain available for durable deduplication");
});

test("fully processed legacy state is not due and corrupt legacy evidence is refused intact", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const legacy = { observedTurns: 8, processedTurns: 8, sessions: [{ sessionId: "old", entryId: "leaf" }], claim: null };
  await writeFile(schedulePath(handle), JSON.stringify(legacy));
  assert.deepEqual(await readMemorySchedule(handle), { observedTurns: 0, processedTurns: 0, pendingTurns: 0, due: false });
  assert.equal(await claimMemoryDream(handle, { ownerId: "runner" }), null);
  for (const invalid of [{ ...legacy, processedTurns: 9 }, { ...legacy, sessions: [] },
    { ...legacy, claim: { ownerId: "old", token: "invalid", generation: 8, expiresAt: 0 } }]) {
    const content = JSON.stringify(invalid);
    await writeFile(schedulePath(handle), content);
    await assert.rejects(recordMemoryTurn(handle, { sessionId: "new", entryId: "user" }), /corrupt/);
    assert.equal(await readFile(schedulePath(handle), "utf8"), content);
  }
});

test("native worktree project resolution leaves the Git marker and project files untouched", async (ctx) => {
  const directory = await createMemoryTestDirectory(ctx);
  const worktree = join(directory, "fixture-worktree");
  await mkdir(join(worktree, "src"), { recursive: true });
  const marker = "gitdir: /synthetic/main/.git/worktrees/fixture\n";
  await writeFile(join(worktree, ".git"), marker);
  await writeFile(join(worktree, "src", "fixture.ts"), "// fixture\n");
  const project = await resolveMemoryProject(join(worktree, "src"));
  const handle = createMemoryStoreHandle(join(directory, "memory"), project, "project");
  await recordFixtureTurns(handle);
  assert.equal(project, worktree);
  assert.equal(await readFile(join(worktree, ".git"), "utf8"), marker);
  assert.equal(await readFile(join(worktree, "src", "fixture.ts"), "utf8"), "// fixture\n");
  assert.deepEqual((await readdir(worktree)).sort(), [".git", "src"]);
});

test("near-full v2 schedule migrates without duplicating lease paths or forgetting processed IDs", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const messages = Array.from({ length: 4500 }, (_, i) => ({
    sessionId: "session-" + (i % 35), entryId: "entry-" + i, sessionFile: "/synthetic/" + "p".repeat(140) + "/" + (i % 35),
  }));
  const state = { version: 2, observedTurns: messages.length, processedTurns: messages.length - 64, messages, legacy: null, claim: null };
  const target = 1024 * 1024 - 26;
  const padding = target - Buffer.byteLength(JSON.stringify(state));
  assert.ok(padding > 0);
  for (let i = 0; i < padding; i += 3000) messages[i / 3000]!.sessionFile += "x".repeat(Math.min(3000, padding - i));
  const original = JSON.stringify(state);
  assert.equal(Buffer.byteLength(original), target);
  await writeFile(schedulePath(handle), original);
  assert.equal((await readMemorySchedule(handle)).pendingTurns, 64);
  assert.equal(await readFile(schedulePath(handle), "utf8"), original);
  const claim = await claimMemoryDream(handle, { ownerId: "runner" });
  assert.ok(claim);
  assert.equal(claim.sessions.length, 35);
  const saved = await readFile(schedulePath(handle), "utf8");
  assert.ok(saved.length < target / 2);
  assert.equal(JSON.parse(saved).version, 3);
  assert.equal(JSON.parse(saved).claim.sessions, undefined);
  assert.equal(saved.split("/synthetic/").length - 1, 35);
  const first = claim.sessions[0]!;
  await recordMemoryTurn(handle, { sessionId: first.sessionId, entryId: "later", sessionFile: "/later.jsonl" });
  await assert.rejects(finishMemoryDream(handle, { ...claim, sessions: [] }, { success: true }), /ownership mismatch/);
  await finishMemoryDream(handle, claim, { success: true });
  assert.equal((await recordMemoryTurn(handle, messages[0]!)).pendingTurns, 1);
  assert.ok(!(await readFile(schedulePath(handle), "utf8")).includes("/synthetic/"));
  await recordFixtureTurns(handle, 49, "other");
  const next = await claimMemoryDream(handle, { ownerId: "next" });
  assert.deepEqual(next?.sessions[0], { sessionId: first.sessionId, sessionFile: "/later.jsonl" });
});

test("project launch backoff survives new observations, expires, and clears after a successful retry", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle);
  assert.deepEqual(await Promise.all([markProjectDreamLaunch(handle), markProjectDreamLaunch({ ...handle })]), [true, false]);
  await recordMemoryTurn(handle, { sessionId: "next", entryId: "a" });
  ctx.mock.timers.tick(599_999);
  assert.equal(await markProjectDreamLaunch(handle), false);
  assert.equal((await readMemorySchedule(handle)).pendingTurns, 51);
  ctx.mock.timers.tick(1);
  assert.equal(await markProjectDreamLaunch(handle), true);
  const claim = await claimMemoryDream(handle, { ownerId: "worker" });
  assert.ok(claim, "The frontend launch mark must not block the worker");
  ctx.mock.timers.tick(600_000);
  assert.equal(await markProjectDreamLaunch(handle), false, "Lease outlives launch mark");
  await finishMemoryDream(handle, claim, { success: false });
  assert.equal(await markProjectDreamLaunch(handle), false);
  ctx.mock.timers.tick(600_000);
  assert.equal(await markProjectDreamLaunch(handle), true);
  const retry = await claimMemoryDream(handle, { ownerId: "retry" });
  assert.ok(retry);
  await recordFixtureTurns(handle, 50, "future");
  await finishMemoryDream(handle, retry, { success: true });
  assert.equal(await markProjectDreamLaunch(handle), true, "Newly due work need not wait after success");
});

test("a v2 worker retains a readable lease during upgrade and corrupt schedules are never migrated", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const claim = { ownerId: "v2", token: "00000000-0000-4000-8000-000000000000", generation: 50,
    expiresAt: Date.now() + 1_830_000, sessions: [{ sessionId: "old", sessionFile: "/old" }] };
  const messages = Array.from({ length: 50 }, (_, i) => ({ ...claim.sessions[0], entryId: String(i) }));
  const v2 = { version: 2, observedTurns: 50, processedTurns: 0, messages, legacy: null, claim };
  const file = schedulePath(handle);
  await writeFile(file, JSON.stringify(v2));
  await recordMemoryTurn(handle, { sessionId: "old", entryId: "later", sessionFile: "/new" });
  const live = JSON.parse(await readFile(file, "utf8"));
  assert.equal(live.version, 2);
  assert.deepEqual(live.claim, claim);
  assert.equal(await claimMemoryDream(handle, { ownerId: "other" }), null);
  await finishMemoryDream(handle, claim, { success: true });
  const v3 = JSON.parse(await readFile(file, "utf8"));
  assert.equal(v3.version, 3);
  assert.equal(v3.processedTurns, 50);
  assert.equal(v3.messages.at(-1)[2], "/new");
  for (const invalid of [
    { ...v2, messages: [{ ...messages[0], extra: true }, ...messages.slice(1)] },
    { ...v2, messages: [messages[1], ...messages.slice(1)] },
    { ...v3, retryAfter: -1 }, { ...v3, sessionIds: ["old", "old"] }, { ...v3, sessionIds: [] },
    { ...v3, messages: [[0, "0", 1], ...v3.messages.slice(1)] }, { ...v3, claim },
    { ...v3, messages: [v3.messages[1], ...v3.messages.slice(1)] },
  ]) {
    const raw = JSON.stringify(invalid);
    await writeFile(file, raw);
    await assert.rejects(recordMemoryTurn(handle, { sessionId: "s", entryId: "t" }), /corrupt/);
    assert.equal(await readFile(file, "utf8"), raw);
  }
});

test("unprocessed observations leave enough space for a standard worker lease at the v3 byte limit, then compact on finish", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const file = schedulePath(handle);
  const state = { version: 3, retryAfter: 0, observedTurns: 260, processedTurns: 0, sessionIds: ["s"],
    messages: Array.from({ length: 260 }, (_, i) => [0, String(i) + "x".repeat(4000)]), legacy: null, claim: null };
  const padding = 1024 * 1024 - 257 - Buffer.byteLength(JSON.stringify(state));
  for (let i = 0; i < padding; i += 80) state.messages[i / 80]![1] += "x".repeat(Math.min(80, padding - i));
  const raw = JSON.stringify(state) + "\n";
  assert.equal(Buffer.byteLength(raw), 1024 * 1024 - 256);
  await writeFile(file, raw);
  await assert.rejects(recordMemoryTurn(handle, { sessionId: "s", entryId: "t" }), /reserved/);
  assert.equal(await readFile(file, "utf8"), raw);
  assert.equal(await markProjectDreamLaunch(handle), true);
  const claim = await claimMemoryDream(handle, { ownerId: "a".repeat(36) });
  assert.ok(claim);
  await finishMemoryDream(handle, claim, { success: true });
  assert.equal((await readMemorySchedule(handle)).pendingTurns, 0);
  assert.ok(Buffer.byteLength(await readFile(file, "utf8")) <= 512 * 1024, "Processed history compacts below byte target after finish");
});

test("processed schedule history compacts oldest inactive sessions while preserving pending messages, active session dedup, and live leases", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const file = schedulePath(handle);

  // Build a v3 schedule at 1000 sessions: session-0 is a long-lived session with an old processed message
  // AND a pending message; sessions 1..992 are fully processed; sessions 993..999 have pending messages.
  const sessionIds = Array.from({ length: 1000 }, (_, i) => `session-${i}`);
  const messages: [number, string, string?][] = [];
  messages.push([0, "old-long-lived-entry"]);
  for (let i = 1; i <= 992; i++) messages.push([i, `done-${i}`]);
  const processedTurns = messages.length;
  messages.push([0, "pending-long-lived", "/synthetic/long-lived.jsonl"]);
  for (let i = 993; i < 1000; i++) messages.push([i, `pending-${i}`, `/synthetic/s-${i}.jsonl`]);

  const fullV3 = {
    version: 3, retryAfter: 0, observedTurns: messages.length, processedTurns,
    sessionIds, messages, legacy: null, claim: null,
  };
  await writeFile(file, JSON.stringify(fullV3));

  // Recording a 1001st session compacts oldest fully processed sessions down to 500 while keeping v3 schema
  // and preserving every pending message plus the long-lived session's early deduplication ID.
  const snap = await recordMemoryTurn(handle, { sessionId: "session-1000", entryId: "new-entry", sessionFile: "/synthetic/s-1000.jsonl" });
  assert.equal(snap.pendingTurns, 9);
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.equal(persisted.version, 3);
  assert.equal(persisted.sessionIds.length, 500);
  assert.equal(persisted.messages.length, persisted.observedTurns);
  const pending = pendingMemoryScheduleMessages(persisted);
  assert.equal(pending.length, 9);
  assert.deepEqual(pending[0], { sessionId: "session-0", entryId: "pending-long-lived", sessionFile: "/synthetic/long-lived.jsonl" });
  assert.deepEqual(pending.at(-1), { sessionId: "session-1000", entryId: "new-entry", sessionFile: "/synthetic/s-1000.jsonl" });

  // Oldest fully processed session was evicted; recent processed sessions and session-0 remain known.
  const knownIds = await readMemoryScheduleSessionIds(handle);
  assert.equal(knownIds.has("session-1"), false);
  assert.equal(knownIds.has("session-992"), true);
  assert.equal(knownIds.has("session-0"), true);
  // Early deduplication ID of the still-active long-lived session was NOT evicted.
  assert.equal((await recordMemoryTurn(handle, { sessionId: "session-0", entryId: "old-long-lived-entry" })).pendingTurns, 9);

  // Active lease must block compaction until finish, even past 800 sessions.
  const leaseSessionIds = Array.from({ length: 850 }, (_, i) => `lease-s-${i}`);
  const leaseMessages: [number, string][] = leaseSessionIds.map((_, i) => [i, `m-${i}`]);
  await writeFile(file, JSON.stringify({
    version: 3, retryAfter: 0, observedTurns: 850, processedTurns: 800,
    sessionIds: leaseSessionIds, messages: leaseMessages, legacy: null, claim: null,
  }));
  const claim = await claimMemoryDream(handle, { ownerId: "worker" });
  assert.ok(claim);
  assert.equal(claim.sessions.length, 50);
  // Claim compacted before capturing generation, bringing sessions to 500; now push 350 new sessions during the live lease.
  for (let i = 0; i < 350; i++) {
    await recordMemoryTurn(handle, { sessionId: `during-lease-${i}`, entryId: "e" });
  }
  const duringLease = JSON.parse(await readFile(file, "utf8"));
  assert.equal(duringLease.sessionIds.length, 850, "Live lease prevents compaction from shifting generation indices");
  assert.equal(duringLease.claim.generation, claim.generation);
  await finishMemoryDream(handle, claim, { success: true });
  const afterFinish = JSON.parse(await readFile(file, "utf8"));
  assert.equal(afterFinish.sessionIds.length, 500, "Compaction runs after the lease is acknowledged");
  assert.equal(afterFinish.observedTurns - afterFinish.processedTurns, 350, "All messages received during the lease remain pending");
});

test("processed history compacts by byte budget for single-session bloat and recordMemoryTurns folds past 1000 sessions", async (ctx) => {
  const handle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-project", "project");
  await recordFixtureTurns(handle, 1);
  const file = schedulePath(handle);

  // Single active session with 210 huge processed entries (> 800 KiB) plus 2 pending entries.
  const messages: [number, string, string?][] = [
    ...Array.from({ length: 210 }, (_, i): [number, string] => [0, `p-${i}-` + "x".repeat(4000)]),
    [0, "pending-1", "/synthetic/p.jsonl"],
    [0, "pending-2", "/synthetic/p.jsonl"],
  ];
  await writeFile(file, JSON.stringify({
    version: 3, retryAfter: 0, observedTurns: messages.length, processedTurns: 210,
    sessionIds: ["solo"], messages, legacy: null, claim: null,
  }));
  const snap = await recordMemoryTurn(handle, { sessionId: "solo", entryId: "pending-3", sessionFile: "/synthetic/p.jsonl" });
  assert.equal(snap.pendingTurns, 3);
  const compactedRaw = await readFile(file, "utf8");
  assert.ok(Buffer.byteLength(compactedRaw) <= 512 * 1024, "Single-session processed entries slice down under 512 KiB");
  const pending = pendingMemoryScheduleMessages(JSON.parse(compactedRaw));
  assert.deepEqual(pending.map((m) => m.entryId), ["pending-1", "pending-2", "pending-3"]);

  // recordMemoryTurns folds >1000 sessions cleanly and stops gracefully at the 1 MiB byte bound.
  const foldHandle = createMemoryStoreHandle(await createMemoryTestDirectory(ctx), "/fixture-fold", "project");
  const batch = Array.from({ length: 1050 }, (_, i) => ({ sessionId: `fold-${i}`, entryId: "leaf" }));
  assert.equal(await recordMemoryTurns(foldHandle, batch), 1050);
  assert.equal((await readMemorySchedule(foldHandle)).pendingTurns, 1050);
  assert.equal((await readMemoryScheduleSessionIds(foldHandle)).size, 1050);

  const hugeTurns = Array.from({ length: 300 }, (_, i) => ({ sessionId: `huge-${i}-${"s".repeat(2000)}`, entryId: `e-${i}-${"e".repeat(2000)}` }));
  const added = await recordMemoryTurns(foldHandle, hugeTurns);
  assert.ok(added > 0 && added < hugeTurns.length, "Batch fold stops cleanly at the 1 MiB byte limit without throwing");
  assert.ok(Buffer.byteLength(await readFile(schedulePath(foldHandle), "utf8")) <= 1024 * 1024 - 256);
});
