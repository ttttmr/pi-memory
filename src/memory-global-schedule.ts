import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import {
  listMemoryNotes, memoryNotesFingerprint, mutateMemoryScheduleData, readMemoryScheduleData, type MemoryStoreHandle,
} from "./memory-store.ts";

/** The first global pass waits until global memory has some content to consolidate. */
export const GLOBAL_DREAM_MIN_NOTES = 3;
/** A changed global store is maintained at most weekly. */
export const GLOBAL_DREAM_MIN_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
/** An unchanged store is still rechecked monthly, because time-sensitive claims drift. */
export const GLOBAL_DREAM_MAX_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
/** A failed or unconfirmed launch is not retried by any frontend for six hours. */
export const GLOBAL_DREAM_RETRY_MS = 6 * 60 * 60 * 1000;
const GLOBAL_DREAM_LEASE_MILLISECONDS = 1_830_000;
/** Run records are bounded hints; a larger directory is scanned only up to this many entries. */
const GLOBAL_DREAM_RUN_SCAN_LIMIT = 1000;
/** Tolerated clock skew for run records that may come from another host through file synchronization. */
const GLOBAL_DREAM_RUN_CLOCK_SKEW_MS = 5 * 60 * 1000;
const GLOBAL_DREAM_ACTIVE_RUN_STATES = new Set(["launching", "starting", "running"]);

/** A global pass leases the whole global store; there is no session batch. */
export interface GlobalMemoryDreamClaim {
  ownerId: string;
  token: string;
  expiresAt: number;
}

interface GlobalMemoryDreamState {
  version: 1;
  kind: "global";
  lastCompletedAt: number | null;
  lastFingerprint: string | null;
  lastLaunchAt: number | null;
  claim: GlobalMemoryDreamClaim | null;
}

/**
 * Completed and active global runs visible in `global/.dream-runs/`. The directory may be synchronized
 * between hosts while `.dream-state.json` stays device-local, so these records let one host see
 * another host's pass. They are advisory: unreadable or implausible records are ignored, never repaired.
 */
interface GlobalMemoryDreamRunRecords {
  completions: { at: number; fingerprint: string | null }[];
  active: boolean;
}

/** The effective last pass combines device-local state with run records from any host. */
interface GlobalMemoryDreamCompletion {
  lastCompletedAt: number | null;
  lastFingerprint: string | null;
}

/**
 * Decide whether a global consolidation pass is due. Cheap time checks run before notes are listed.
 * Due: never maintained with enough notes; or changed since the last pass and a week has passed; or a month passed.
 * The last pass may have run on another host that shares `global/.dream-runs/` through file synchronization.
 */
export async function isGlobalMemoryDreamDue(handle: MemoryStoreHandle, now = Date.now()): Promise<boolean> {
  requireGlobalSchedule(handle);
  const state = parseGlobalMemoryDream(await readMemoryScheduleData(handle));
  const runs = await readGlobalMemoryDreamRunRecords(handle, now);
  if (!globalLaunchAllowed(state, runs, now)) return false;
  const completion = effectiveGlobalMemoryDreamCompletion(state, runs);
  const notes = await listMemoryNotes(handle);
  if (completion.lastCompletedAt === null) return notes.length >= GLOBAL_DREAM_MIN_NOTES;
  if (!notes.length) return false;
  if (now - completion.lastCompletedAt >= GLOBAL_DREAM_MAX_INTERVAL_MS) return true;
  return memoryNotesFingerprint(notes) !== completion.lastFingerprint;
}

/** Record a launch attempt so other frontends back off; false means another launch or lease won the race. */
export async function markGlobalMemoryDreamLaunch(handle: MemoryStoreHandle, now = Date.now(), signal?: AbortSignal): Promise<boolean> {
  requireGlobalSchedule(handle);
  const runs = await readGlobalMemoryDreamRunRecords(handle, now);
  return mutateGlobalMemoryDream(handle, (state) => {
    if (!globalLaunchAllowed(state, runs, now)) return false;
    state.lastLaunchAt = now;
    return true;
  }, signal);
}

/**
 * Lease the global store for one pass; null means a valid lease exists, another run is active,
 * or a pass (on this or a synchronized host) completed recently. `runDirectory` excludes the caller's own run record.
 */
export async function claimGlobalMemoryDream(
  handle: MemoryStoreHandle, options: { ownerId: string; runDirectory?: string }, signal?: AbortSignal,
): Promise<GlobalMemoryDreamClaim | null> {
  requireGlobalSchedule(handle);
  if (!options || typeof options.ownerId !== "string" || !options.ownerId || options.ownerId.length > 4096) {
    throw new Error("Global memory dream claim requires a valid ownerId");
  }
  const runs = await readGlobalMemoryDreamRunRecords(handle, Date.now(),
    options.runDirectory ? basename(options.runDirectory) : undefined);
  return mutateGlobalMemoryDream(handle, (state) => {
    const now = Date.now();
    if (state.claim && state.claim.expiresAt > now) return null;
    if (runs.active) return null;
    const { lastCompletedAt } = effectiveGlobalMemoryDreamCompletion(state, runs);
    if (lastCompletedAt !== null && now - lastCompletedAt < GLOBAL_DREAM_MIN_INTERVAL_MS) return null;
    const claim = { ownerId: options.ownerId, token: randomUUID(), expiresAt: now + GLOBAL_DREAM_LEASE_MILLISECONDS };
    state.claim = claim;
    return { ...claim };
  }, signal);
}

/**
 * Success records the completion time and the resulting notes fingerprint; failure only releases the lease.
 * The returned completion is written into the run's status.json so synchronized hosts can see it.
 */
export async function finishGlobalMemoryDream(
  handle: MemoryStoreHandle, claim: GlobalMemoryDreamClaim, outcome: { success: boolean }, signal?: AbortSignal,
): Promise<{ completedAt: number; fingerprint: string } | null> {
  requireGlobalSchedule(handle);
  // Fingerprint outside the store lock: a concurrent project write simply makes the next pass due sooner.
  const fingerprint = outcome?.success ? memoryNotesFingerprint(await listMemoryNotes(handle)) : null;
  return mutateGlobalMemoryDream(handle, (state) => {
    if (!state.claim || state.claim.ownerId !== claim.ownerId || state.claim.token !== claim.token ||
        state.claim.expiresAt !== claim.expiresAt) {
      throw new Error("Global memory dream claim ownership mismatch; another runner's work was not changed");
    }
    state.claim = null;
    if (!outcome.success || fingerprint === null) return null;
    state.lastCompletedAt = Date.now();
    state.lastFingerprint = fingerprint;
    return { completedAt: state.lastCompletedAt, fingerprint };
  }, signal);
}

/** Read whether a valid global lease exists, without creating storage. */
export async function hasActiveGlobalMemoryDream(handle: MemoryStoreHandle): Promise<boolean> {
  requireGlobalSchedule(handle);
  const state = parseGlobalMemoryDream(await readMemoryScheduleData(handle));
  return Boolean(state.claim && state.claim.expiresAt > Date.now());
}

function globalLaunchAllowed(state: GlobalMemoryDreamState, runs: GlobalMemoryDreamRunRecords, now: number): boolean {
  if (state.claim && state.claim.expiresAt > now) return false;
  if (runs.active) return false;
  if (state.lastLaunchAt !== null && now - state.lastLaunchAt < GLOBAL_DREAM_RETRY_MS) return false;
  const { lastCompletedAt } = effectiveGlobalMemoryDreamCompletion(state, runs);
  return lastCompletedAt === null || now - lastCompletedAt >= GLOBAL_DREAM_MIN_INTERVAL_MS;
}

/** Latest completion from any source; the fingerprint comes from the latest completion that recorded one. */
function effectiveGlobalMemoryDreamCompletion(
  state: GlobalMemoryDreamState, runs: GlobalMemoryDreamRunRecords,
): GlobalMemoryDreamCompletion {
  const completions = [...runs.completions];
  if (state.lastCompletedAt !== null) completions.push({ at: state.lastCompletedAt, fingerprint: state.lastFingerprint });
  let lastCompletedAt: number | null = null;
  let fingerprinted: { at: number; fingerprint: string } | null = null;
  for (const completion of completions) {
    if (lastCompletedAt === null || completion.at > lastCompletedAt) lastCompletedAt = completion.at;
    if (completion.fingerprint !== null && (!fingerprinted || completion.at >= fingerprinted.at)) {
      fingerprinted = { at: completion.at, fingerprint: completion.fingerprint };
    }
  }
  return { lastCompletedAt, lastFingerprint: fingerprinted?.fingerprint ?? null };
}

/**
 * Read global run status records without creating storage. Completed records written by this version carry
 * `completedAt` and `fingerprint`; older completed records contribute only their `updatedAt` time.
 * An active record counts only until its deadline, and records too far in the future are ignored as clock skew or damage.
 */
async function readGlobalMemoryDreamRunRecords(
  handle: MemoryStoreHandle, now: number, excludeRun?: string,
): Promise<GlobalMemoryDreamRunRecords> {
  const records: GlobalMemoryDreamRunRecords = { completions: [], active: false };
  const runsDirectory = join(handle.directory, ".dream-runs");
  let names: string[];
  try {
    names = (await readdir(runsDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && entry.name !== excludeRun).map((entry) => entry.name)
      .slice(0, GLOBAL_DREAM_RUN_SCAN_LIMIT);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return records;
    throw error;
  }
  const latestPlausible = now + GLOBAL_DREAM_RUN_CLOCK_SKEW_MS;
  for (const name of names) {
    let status: unknown;
    try {
      status = JSON.parse(await readFile(join(runsDirectory, name, "status.json"), "utf8"));
    } catch {
      continue;
    }
    if (typeof status !== "object" || status === null || Array.isArray(status)) continue;
    const record = status as Record<string, unknown>;
    if (record.state === "completed") {
      const fingerprint = typeof record.fingerprint === "string" && /^[a-f0-9]{64}$/.test(record.fingerprint)
        ? record.fingerprint : null;
      const at = isTimeOrNull(record.completedAt) && record.completedAt !== null ? record.completedAt
        : typeof record.updatedAt === "string" ? Date.parse(record.updatedAt) : Number.NaN;
      if (Number.isSafeInteger(at) && at >= 0 && at <= latestPlausible) records.completions.push({ at, fingerprint });
    } else if (typeof record.state === "string" && GLOBAL_DREAM_ACTIVE_RUN_STATES.has(record.state) &&
        isTimeOrNull(record.deadline) && record.deadline !== null && record.deadline > now &&
        record.deadline <= latestPlausible + GLOBAL_DREAM_LEASE_MILLISECONDS) {
      records.active = true;
    }
  }
  return records;
}

function requireGlobalSchedule(handle: MemoryStoreHandle): void {
  if (handle.scope !== "global") throw new Error("Global memory dream schedule is available only for global memory");
}

function mutateGlobalMemoryDream<T>(
  handle: MemoryStoreHandle, mutation: (state: GlobalMemoryDreamState) => T, signal?: AbortSignal,
): Promise<T> {
  return withFileMutationQueue(handle.path, () => mutateMemoryScheduleData(handle, (data) => {
    const state = parseGlobalMemoryDream(data);
    return { data: state, result: mutation(state) };
  }, signal));
}

function parseGlobalMemoryDream(data: unknown): GlobalMemoryDreamState {
  if (data === null) return { version: 1, kind: "global", lastCompletedAt: null, lastFingerprint: null, lastLaunchAt: null, claim: null };
  const keys = ["version", "kind", "lastCompletedAt", "lastFingerprint", "lastLaunchAt", "claim"];
  if (typeof data !== "object" || Array.isArray(data) || Object.keys(data).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(data, key))) {
    throw new Error("Global memory dream state is corrupt or has unknown fields; repair explicitly");
  }
  const state = data as Record<string, unknown>;
  const claim = state.claim as Record<string, unknown> | null;
  if (state.version !== 1 || state.kind !== "global" || !isTimeOrNull(state.lastCompletedAt) ||
      !isTimeOrNull(state.lastLaunchAt) ||
      (state.lastFingerprint !== null && (typeof state.lastFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(state.lastFingerprint))) ||
      (claim !== null && (typeof claim !== "object" || Array.isArray(claim) || Object.keys(claim).length !== 3 ||
        typeof claim.ownerId !== "string" || !claim.ownerId || typeof claim.token !== "string" ||
        !/^[a-f0-9-]{36}$/.test(claim.token) || !isTimeOrNull(claim.expiresAt) || claim.expiresAt === null))) {
    throw new Error("Global memory dream state is corrupt; repair explicitly");
  }
  return structuredClone(state) as unknown as GlobalMemoryDreamState;
}

function isTimeOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}
