import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createMemoryTestDirectory, memoryTestContent } from "../test/memory-fixtures.ts";
import {
  GLOBAL_DREAM_MAX_INTERVAL_MS, GLOBAL_DREAM_MIN_INTERVAL_MS, GLOBAL_DREAM_RETRY_MS,
  claimGlobalMemoryDream, finishGlobalMemoryDream, hasActiveGlobalMemoryDream, isGlobalMemoryDreamDue,
  markGlobalMemoryDreamLaunch,
} from "./memory-global-schedule.ts";
import {
  createMemoryStoreHandle, listMemoryNotes, memoryNotesFingerprint, mutateMemoryScheduleData, writeMemoryNote,
} from "./memory-store.ts";

async function globalStore(ctx: Parameters<typeof createMemoryTestDirectory>[0], notes = 3) {
  const directory = await createMemoryTestDirectory(ctx);
  const handle = createMemoryStoreHandle(join(directory, "memory"), "global", "global");
  for (let index = 0; index < notes; index++) {
    await writeMemoryNote(handle, { path: `tools/n${index}.md`, content: memoryTestContent, expectedHash: null });
  }
  return { directory, handle };
}

async function setLastCompleted(handle: ReturnType<typeof createMemoryStoreHandle>, at: number) {
  await mutateMemoryScheduleData(handle, (data) => ({ data: { ...(data as object), lastCompletedAt: at }, result: undefined }));
}

/** Simulate a run record that file synchronization copied from another host. */
async function writeRunStatus(handle: ReturnType<typeof createMemoryStoreHandle>, run: string, status: unknown) {
  const directory = join(handle.directory, ".dream-runs", run);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "status.json"), typeof status === "string" ? status : JSON.stringify(status));
}

test("global schedule rejects project handles", async (ctx) => {
  const directory = await createMemoryTestDirectory(ctx);
  const project = createMemoryStoreHandle(join(directory, "memory"), join(directory, "project"), "project");
  await assert.rejects(isGlobalMemoryDreamDue(project), /only for global memory/);
});

test("the first global pass waits for enough notes", async (ctx) => {
  assert.equal(await isGlobalMemoryDreamDue((await globalStore(ctx, 2)).handle), false);
  assert.equal(await isGlobalMemoryDreamDue((await globalStore(ctx, 3)).handle), true);
});

test("a launch mark backs off other frontends until the retry window passes", async (ctx) => {
  const { handle } = await globalStore(ctx);
  const now = Date.now();
  assert.equal(await markGlobalMemoryDreamLaunch(handle, now), true);
  assert.equal(await markGlobalMemoryDreamLaunch(handle, now + 1000), false);
  assert.equal(await isGlobalMemoryDreamDue(handle, now + 1000), false);
  assert.equal(await isGlobalMemoryDreamDue(handle, now + GLOBAL_DREAM_RETRY_MS), true);
});

test("success records a fingerprint; later passes need a change and a week, or a month", async (ctx) => {
  const { handle } = await globalStore(ctx);
  const claim = await claimGlobalMemoryDream(handle, { ownerId: "global-worker" });
  assert.ok(claim);
  assert.equal(await hasActiveGlobalMemoryDream(handle), true);
  assert.equal(await claimGlobalMemoryDream(handle, { ownerId: "other" }), null, "A valid lease is not stolen");
  await finishGlobalMemoryDream(handle, claim, { success: true });
  assert.equal(await hasActiveGlobalMemoryDream(handle), false);
  const now = Date.now();
  assert.equal(await isGlobalMemoryDreamDue(handle, now), false, "Recently completed");
  assert.equal(await claimGlobalMemoryDream(handle, { ownerId: "again" }), null, "No second pass within a week");
  const weekAgo = now - GLOBAL_DREAM_MIN_INTERVAL_MS;
  await setLastCompleted(handle, weekAgo);
  assert.equal(await isGlobalMemoryDreamDue(handle, now), false, "Unchanged notes wait for the monthly recheck");
  await writeMemoryNote(handle, { path: "tools/new.md", content: memoryTestContent, expectedHash: null });
  assert.equal(await isGlobalMemoryDreamDue(handle, now), true, "Changed notes are due after a week");
  await setLastCompleted(handle, now - GLOBAL_DREAM_MAX_INTERVAL_MS);
  assert.equal(await isGlobalMemoryDreamDue(handle, now), true);
});

test("an expired global lease can be reclaimed while an active lease cannot", async (ctx) => {
  const { handle } = await globalStore(ctx);
  const first = await claimGlobalMemoryDream(handle, { ownerId: "worker-1" });
  assert.ok(first);
  assert.equal(await isGlobalMemoryDreamDue(handle), false);
  assert.equal(await claimGlobalMemoryDream(handle, { ownerId: "worker-2" }), null);
  await mutateMemoryScheduleData(handle, (data) => ({
    data: { ...(data as object), claim: { ...first, expiresAt: Date.now() - 1 } },
    result: undefined,
  }));
  assert.equal(await hasActiveGlobalMemoryDream(handle), false);
  assert.equal(await isGlobalMemoryDreamDue(handle), true);
  const second = await claimGlobalMemoryDream(handle, { ownerId: "worker-2" });
  assert.ok(second);
  assert.notEqual(second.token, first.token);
});

test("failure releases the lease without recording completion", async (ctx) => {
  const { handle } = await globalStore(ctx);
  const claim = await claimGlobalMemoryDream(handle, { ownerId: "global-worker" });
  assert.ok(claim);
  await finishGlobalMemoryDream(handle, claim, { success: false });
  assert.equal(await isGlobalMemoryDreamDue(handle), true);
  await assert.rejects(finishGlobalMemoryDream(handle, claim, { success: true }), /ownership mismatch/);
});

test("corrupt global state is not reset", async (ctx) => {
  const { handle } = await globalStore(ctx);
  await mutateMemoryScheduleData(handle, () => ({ data: { version: 1, kind: "global", extra: true }, result: undefined }));
  await assert.rejects(isGlobalMemoryDreamDue(handle), /corrupt/);
});

test("a synchronized completion from another host suppresses a duplicate pass", async (ctx) => {
  const { handle } = await globalStore(ctx);
  const now = Date.now();
  const fingerprint = memoryNotesFingerprint(await listMemoryNotes(handle));
  await writeRunStatus(handle, "run-peer", { state: "completed", updatedAt: new Date(now - 1000).toISOString(),
    completedAt: now - 1000, fingerprint });
  assert.equal(await isGlobalMemoryDreamDue(handle, now), false, "Another host just maintained the same notes");
  assert.equal(await markGlobalMemoryDreamLaunch(handle, now), false);
  assert.equal(await claimGlobalMemoryDream(handle, { ownerId: "late-worker" }), null);
  const nextWeek = now + GLOBAL_DREAM_MIN_INTERVAL_MS;
  assert.equal(await isGlobalMemoryDreamDue(handle, nextWeek), false, "Unchanged since the peer pass");
  await writeMemoryNote(handle, { path: "tools/new.md", content: memoryTestContent, expectedHash: null });
  assert.equal(await isGlobalMemoryDreamDue(handle, nextWeek), true, "Changed notes are due a week after the peer pass");
});

test("the latest completion wins across local state and run records", async (ctx) => {
  const { handle } = await globalStore(ctx);
  const now = Date.now();
  const claim = await claimGlobalMemoryDream(handle, { ownerId: "local-worker" });
  assert.ok(claim);
  const completion = await finishGlobalMemoryDream(handle, claim, { success: true });
  assert.ok(completion);
  assert.equal(completion.fingerprint, memoryNotesFingerprint(await listMemoryNotes(handle)));
  await setLastCompleted(handle, now - GLOBAL_DREAM_MIN_INTERVAL_MS);
  await writeMemoryNote(handle, { path: "tools/new.md", content: memoryTestContent, expectedHash: null });
  assert.equal(await isGlobalMemoryDreamDue(handle, now), true, "Local state alone would be due");
  // A legacy record without completedAt or fingerprint still contributes its completion time.
  await writeRunStatus(handle, "run-legacy", { state: "completed", updatedAt: new Date(now - 60_000).toISOString() });
  assert.equal(await isGlobalMemoryDreamDue(handle, now), false);
  assert.equal(await isGlobalMemoryDreamDue(handle, now + GLOBAL_DREAM_MIN_INTERVAL_MS), true,
    "Notes changed after the latest recorded fingerprint");
});

test("an active run record blocks other launches until its deadline, except for the run's own claim", async (ctx) => {
  const { handle } = await globalStore(ctx);
  const now = Date.now();
  await writeRunStatus(handle, "run-active", { state: "running", deadline: now + 60_000 });
  assert.equal(await isGlobalMemoryDreamDue(handle, now), false);
  assert.equal(await markGlobalMemoryDreamLaunch(handle, now), false);
  assert.equal(await claimGlobalMemoryDream(handle, { ownerId: "other" }), null);
  assert.equal(await isGlobalMemoryDreamDue(handle, now + 60_001), true, "An expired run record is ignored");
  const own = await claimGlobalMemoryDream(handle, { ownerId: "own", runDirectory: join(handle.directory, ".dream-runs", "run-active") });
  assert.ok(own, "A worker does not block on its own starting/running record");
});

test("implausible or unreadable run records are ignored, not repaired", async (ctx) => {
  const { handle } = await globalStore(ctx);
  const now = Date.now();
  await writeRunStatus(handle, "run-garbage", "{not json");
  await writeRunStatus(handle, "run-array", []);
  await writeRunStatus(handle, "run-future-completion", { state: "completed", completedAt: now + GLOBAL_DREAM_MIN_INTERVAL_MS });
  await writeRunStatus(handle, "run-future-deadline", { state: "running", deadline: now + GLOBAL_DREAM_MAX_INTERVAL_MS });
  await writeRunStatus(handle, "run-failed", { state: "failed", updatedAt: new Date(now).toISOString() });
  await mkdir(join(handle.directory, ".dream-runs", "run-empty"));
  assert.equal(await isGlobalMemoryDreamDue(handle, now), true);
});
