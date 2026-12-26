import { randomUUID } from "node:crypto";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import {
  MAX_MEMORY_SCHEDULE_BYTES, mutateMemoryScheduleData, readMemoryScheduleData, type MemoryStoreHandle,
} from "./memory-store.ts";

const DREAM_USER_MESSAGE_THRESHOLD = 50;
// Cover the thirty-minute worker timeout plus setup and cleanup.
const DREAM_LEASE_MILLISECONDS = 1_830_000;
// Includes a UUID owner, token, generation, expiry and the launch backoff timestamp.
const DREAM_LEASE_RESERVE_BYTES = 256;
const DREAM_RETRY_MS = 10 * 60 * 1000;
// Compact only fully processed history while no lease is active, keeping v3 files bounded and
// preserving recent deduplication IDs and deleted-worktree session discovery.
const SCHEDULE_COMPACT_SESSION_TRIGGER = 800;
const SCHEDULE_COMPACT_SESSION_TARGET = 500;
const SCHEDULE_COMPACT_BYTES_TRIGGER = 768 * 1024;
const SCHEDULE_COMPACT_BYTES_TARGET = 512 * 1024;

/** Project-wide counters count actual user messages, not completed assistant turns. */
export interface MemoryScheduleSnapshot {
  observedTurns: number;
  processedTurns: number;
  pendingTurns: number;
  due: boolean;
  legacyPendingTurns?: number;
}

/** A captured session reference is host-provided, never a model-selected source path. */
export interface MemoryDreamSession {
  sessionId: string;
  sessionFile?: string;
}

/** A dream claim leases its captured user-message generation and session batch. */
export interface MemoryDreamClaim {
  ownerId: string;
  token: string;
  generation: number;
  expiresAt: number;
  sessions: MemoryDreamSession[];
}

type DreamLease = Omit<MemoryDreamClaim, "sessions">;
interface LegacyScheduleState {
  observedTurns: number;
  processedTurns: number;
  sessions: { sessionId: string; entryId: string }[];
  claim: DreamLease | null;
}
interface MemoryScheduleState {
  retryAfter: number;
  observedTurns: number;
  processedTurns: number;
  messages: (MemoryDreamSession & { entryId: string })[];
  legacy: LegacyScheduleState | null;
  claim: MemoryDreamClaim | null;
}

/** Record an actual user message once by session/entry ID, including old branch replays. */
export async function recordMemoryTurn(
  handle: MemoryStoreHandle,
  turn: MemoryDreamSession & { entryId: string },
  signal?: AbortSignal,
): Promise<MemoryScheduleSnapshot> {
  requireProjectSchedule(handle);
  if (!isSessionReference(turn, ["entryId"]) || !isScheduleIdentifier(turn.entryId)) {
    throw new Error("Memory schedule user message requires valid sessionId and entryId strings (at most 4096 characters) and optional sessionFile");
  }
  return mutateMemorySchedule(handle, (state, context) => {
    let added = false;
    if (!state.messages.some((message) => message.sessionId === turn.sessionId && message.entryId === turn.entryId)) {
      if (!Number.isSafeInteger(state.observedTurns + 1)) throw new Error("Memory schedule user message counter capacity reached");
      state.messages.push({ ...turn });
      state.observedTurns++;
      added = true;
      context.reserveLeaseSpace();
    }
    if (state.claim === null) compactProcessedMemorySchedule(state, added ? DREAM_LEASE_RESERVE_BYTES : 0);
    return scheduleSnapshot(state);
  }, signal);
}

/**
 * Batch-fold multiple validated user messages in a single lock/write cycle (used when archiving
 * legacy stores). Compacts processed history when safe and stops cleanly at byte/counter capacity
 * without discarding pending messages.
 */
export async function recordMemoryTurns(
  handle: MemoryStoreHandle,
  turns: readonly (MemoryDreamSession & { entryId: string })[],
  signal?: AbortSignal,
): Promise<number> {
  requireProjectSchedule(handle);
  if (!turns.length) return 0;
  return mutateMemorySchedule(handle, (state, context) => {
    const seen = new Set(state.messages.map((message) => JSON.stringify([message.sessionId, message.entryId])));
    const candidates: (MemoryDreamSession & { entryId: string })[] = [];
    for (const turn of turns) {
      if (!isSessionReference(turn, ["entryId"]) || !isScheduleIdentifier(turn.entryId)) continue;
      const key = JSON.stringify([turn.sessionId, turn.entryId]);
      if (seen.has(key)) continue;
      if (!Number.isSafeInteger(state.observedTurns + candidates.length + 1)) break;
      seen.add(key);
      candidates.push({ ...turn });
    }
    if (!candidates.length) return 0;
    if (state.claim === null) compactProcessedMemorySchedule(state, DREAM_LEASE_RESERVE_BYTES);
    const hardLimit = MAX_MEMORY_SCHEDULE_BYTES - DREAM_LEASE_RESERVE_BYTES;
    const baseMessages = state.messages;
    const baseObserved = state.observedTurns;
    const tryAppend = (count: number): MemoryScheduleState => {
      const next: MemoryScheduleState = {
        ...state,
        observedTurns: baseObserved + count,
        messages: [...baseMessages, ...candidates.slice(0, count)],
      };
      if (next.claim === null) compactProcessedMemorySchedule(next, DREAM_LEASE_RESERVE_BYTES);
      return next;
    };
    let chosen = tryAppend(candidates.length);
    let added = candidates.length;
    if (encodedScheduleBytes(chosen) > hardLimit) {
      let low = 1;
      let high = candidates.length - 1;
      let bestCount = 0;
      let bestState = state;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const probe = tryAppend(mid);
        if (encodedScheduleBytes(probe) <= hardLimit) {
          bestCount = mid;
          bestState = probe;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      if (bestCount === 0) return 0;
      chosen = bestState;
      added = bestCount;
    }
    state.observedTurns = chosen.observedTurns;
    state.processedTurns = chosen.processedTurns;
    state.messages = chosen.messages;
    context.reserveLeaseSpace();
    return added;
  }, signal);
}

/** Read pending work without creating a library, migrating on disk, or modifying leases. */
export async function readMemorySchedule(handle: MemoryStoreHandle): Promise<MemoryScheduleSnapshot> {
  requireProjectSchedule(handle);
  return scheduleSnapshot(parseMemorySchedule(await readMemoryScheduleData(handle)));
}

/** Read observed project session IDs (including preserved legacy records) without creating storage. */
export async function readMemoryScheduleSessionIds(handle: MemoryStoreHandle): Promise<Set<string>> {
  requireProjectSchedule(handle);
  const state = parseMemorySchedule(await readMemoryScheduleData(handle));
  const ids = new Set<string>();
  if (state.legacy) {
    for (const session of state.legacy.sessions) ids.add(session.sessionId);
  }
  for (const message of state.messages) ids.add(message.sessionId);
  return ids;
}

/** Read a live current or legacy lease without creating storage or modifying expired work. */
export async function hasActiveMemoryDream(handle: MemoryStoreHandle): Promise<boolean> {
  requireProjectSchedule(handle);
  const state = parseMemorySchedule(await readMemoryScheduleData(handle));
  const now = Date.now();
  return Boolean((state.claim && state.claim.expiresAt > now) ||
    (state.legacy?.claim && state.legacy.claim.expiresAt > now));
}

/** Reserve one automatic launch across frontends. This is not a lease: only the worker claims work. */
export async function markProjectDreamLaunch(handle: MemoryStoreHandle): Promise<boolean> {
  requireProjectSchedule(handle);
  return mutateMemorySchedule(handle, async (state, context) => {
    const now = Date.now();
    if (!scheduleSnapshot(state).due || state.retryAfter > now || (state.claim && state.claim.expiresAt > now) ||
        (state.legacy?.claim && state.legacy.claim.expiresAt > now) || await context.hasActiveMerge()) return false;
    state.retryAfter = now + DREAM_RETRY_MS;
    return true;
  });
}

function dreamBatchSessions(state: MemoryScheduleState, generation: number): MemoryDreamSession[] {
  const sessions = new Map<string, MemoryDreamSession>();
  if (state.legacy && state.legacy.observedTurns > state.legacy.processedTurns) {
    for (const session of state.legacy.sessions) sessions.set(session.sessionId, { sessionId: session.sessionId });
  }
  for (const message of state.messages.slice(state.processedTurns, generation)) {
    sessions.set(message.sessionId, { sessionId: message.sessionId, ...(message.sessionFile ? { sessionFile: message.sessionFile } : {}) });
  }
  return [...sessions.values()];
}

/** Atomically lease fifty pending user messages (or explicitly preserved legacy work). */
export async function claimMemoryDream(
  handle: MemoryStoreHandle,
  options: { ownerId: string },
  signal?: AbortSignal,
): Promise<MemoryDreamClaim | null> {
  requireProjectSchedule(handle);
  if (!options || !isScheduleIdentifier(options.ownerId)) throw new Error("Memory schedule claim requires a valid ownerId");
  return mutateMemorySchedule(handle, async (state, context) => {
    const now = Date.now();
    if ((state.claim && state.claim.expiresAt > now) || (state.legacy?.claim && state.legacy.claim.expiresAt > now)) return null;
    if (await context.hasActiveMerge()) return null;
    if (!scheduleSnapshot(state).due) return null;
    state.claim = null;
    compactProcessedMemorySchedule(state, 0);
    const claim: MemoryDreamClaim = {
      ownerId: options.ownerId, token: randomUUID(), generation: state.observedTurns,
      expiresAt: now + DREAM_LEASE_MILLISECONDS, sessions: dreamBatchSessions(state, state.observedTurns),
    };
    state.claim = claim;
    return structuredClone(claim);
  }, signal);
}

/** Success consumes only the captured batch; failure keeps every message and legacy reference. */
export async function finishMemoryDream(
  handle: MemoryStoreHandle,
  claim: MemoryDreamClaim,
  outcome: { success: boolean },
  signal?: AbortSignal,
): Promise<void> {
  requireProjectSchedule(handle);
  if (!isMemoryDreamClaim(claim) || !outcome || typeof outcome.success !== "boolean") {
    throw new Error("Memory schedule finish requires a valid claim and boolean success");
  }
  await mutateMemorySchedule(handle, (state) => {
    if (!state.claim || state.claim.ownerId !== claim.ownerId || state.claim.token !== claim.token ||
        state.claim.generation !== claim.generation || state.claim.expiresAt !== claim.expiresAt ||
        state.claim.sessions.length !== claim.sessions.length || state.claim.sessions.some((session, index) =>
          session.sessionId !== claim.sessions[index]?.sessionId || session.sessionFile !== claim.sessions[index]?.sessionFile)) {
      throw new Error("Memory schedule claim ownership mismatch; another runner's work was not changed");
    }
    if (outcome.success) {
      state.processedTurns = Math.max(state.processedTurns, claim.generation);
      state.legacy = null;
      state.retryAfter = 0;
    } else {
      state.retryAfter = Date.now() + DREAM_RETRY_MS;
    }
    state.claim = null;
    compactProcessedMemorySchedule(state, 0);
  }, signal);
}

function requireProjectSchedule(handle: MemoryStoreHandle): void {
  if (handle.scope !== "project") throw new Error("Memory schedule is available only for project memory");
}

function scheduleSnapshot(state: MemoryScheduleState): MemoryScheduleSnapshot {
  const pendingTurns = state.observedTurns - state.processedTurns;
  const legacyPendingTurns = state.legacy ? state.legacy.observedTurns - state.legacy.processedTurns : 0;
  return {
    observedTurns: state.observedTurns, processedTurns: state.processedTurns, pendingTurns,
    due: pendingTurns >= DREAM_USER_MESSAGE_THRESHOLD || legacyPendingTurns > 0,
    ...(legacyPendingTurns ? { legacyPendingTurns } : {}),
  };
}

function mutateMemorySchedule<T>(
  handle: MemoryStoreHandle,
  mutation: (
    state: MemoryScheduleState,
    context: { hasActiveMerge: () => Promise<boolean>; reserveLeaseSpace: () => void },
  ) => Promise<T> | T,
  signal?: AbortSignal,
): Promise<T> {
  return withFileMutationQueue(handle.path, () => mutateMemoryScheduleData(handle, async (data, context) => {
    const state = parseMemorySchedule(data);
    // A running v2 worker must still be able to read and acknowledge its lease after a frontend upgrade.
    const oldClaim = data && typeof data === "object" && "version" in data && data.version === 2 ? state.claim : null;
    let reserveLease = false;
    const result = await mutation(state, {
      ...context,
      reserveLeaseSpace: () => { reserveLease = true; },
    });
    if (oldClaim && oldClaim === state.claim && oldClaim.expiresAt > Date.now()) {
      const { retryAfter, ...v2 } = state;
      return { data: { version: 2, ...v2 }, result };
    }
    const reserveBytes = reserveLease ? DREAM_LEASE_RESERVE_BYTES : 0;
    return { data: encodeMemorySchedule(state), result, reserveBytes };
  }, signal));
}

function emptyMemorySchedule(): MemoryScheduleState {
  return { retryAfter: 0, observedTurns: 0, processedTurns: 0, messages: [], legacy: null, claim: null };
}

function encodedScheduleBytes(state: MemoryScheduleState): number {
  return Buffer.byteLength(JSON.stringify(encodeMemorySchedule(state)) + "\n");
}

function applyProcessedSessionEviction(
  state: MemoryScheduleState,
  removedSessions: ReadonlySet<string>,
): MemoryScheduleState {
  if (!removedSessions.size || state.processedTurns === 0) return state;
  const kept: MemoryScheduleState["messages"] = [];
  let removed = 0;
  for (let index = 0; index < state.messages.length; index++) {
    const message = state.messages[index]!;
    if (index < state.processedTurns && removedSessions.has(message.sessionId)) {
      removed++;
      continue;
    }
    kept.push(message);
  }
  if (!removed) return state;
  return {
    ...state,
    observedTurns: state.observedTurns - removed,
    processedTurns: state.processedTurns - removed,
    messages: kept,
  };
}

function applyProcessedMessageSlice(state: MemoryScheduleState, dropCount: number): MemoryScheduleState {
  const drop = Math.min(dropCount, state.processedTurns);
  if (drop <= 0) return state;
  return {
    ...state,
    observedTurns: state.observedTurns - drop,
    processedTurns: state.processedTurns - drop,
    messages: state.messages.slice(drop),
  };
}

/**
 * Prune oldest fully processed history when no lease is active, keeping v3 storage bounded without
 * discarding any unprocessed user messages. Shifts observedTurns and processedTurns equally so
 * pendingTurns, due status, and the v3 schema invariant (messages.length === observedTurns) hold.
 */
function compactProcessedMemorySchedule(state: MemoryScheduleState, reserveBytes: number): void {
  if (state.claim !== null || state.processedTurns === 0) return;

  const lastIndexBySession = new Map<string, number>();
  const pendingSessions = new Set<string>();
  for (let index = 0; index < state.messages.length; index++) {
    const sessionId = state.messages[index]!.sessionId;
    lastIndexBySession.set(sessionId, index);
    if (index >= state.processedTurns) pendingSessions.add(sessionId);
  }

  const evictableSessions = [...lastIndexBySession.entries()]
    .filter(([sessionId]) => !pendingSessions.has(sessionId))
    .sort((first, second) => first[1] - second[1])
    .map(([sessionId]) => sessionId);

  let working: MemoryScheduleState = state;
  let evictedSessionCount = 0;
  if (lastIndexBySession.size > SCHEDULE_COMPACT_SESSION_TRIGGER && evictableSessions.length > 0) {
    const need = Math.min(lastIndexBySession.size - SCHEDULE_COMPACT_SESSION_TARGET, evictableSessions.length);
    working = applyProcessedSessionEviction(working, new Set(evictableSessions.slice(0, need)));
    evictedSessionCount = need;
  }

  const hardLimit = MAX_MEMORY_SCHEDULE_BYTES - reserveBytes;
  const triggerBytes = Math.min(SCHEDULE_COMPACT_BYTES_TRIGGER, hardLimit);
  if (encodedScheduleBytes(working) > triggerBytes) {
    const targetBytes = Math.min(SCHEDULE_COMPACT_BYTES_TARGET, hardLimit);
    const remainingEvictable = evictableSessions.slice(evictedSessionCount);
    if (remainingEvictable.length > 0) {
      let low = 1;
      let high = remainingEvictable.length;
      let best = remainingEvictable.length;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const probe = applyProcessedSessionEviction(working, new Set(remainingEvictable.slice(0, mid)));
        if (encodedScheduleBytes(probe) <= targetBytes) {
          best = mid;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }
      working = applyProcessedSessionEviction(working, new Set(remainingEvictable.slice(0, best)));
    }
    if (working.processedTurns > 0 && encodedScheduleBytes(working) > targetBytes) {
      let low = 1;
      let high = working.processedTurns;
      let best = working.processedTurns;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2);
        const probe = applyProcessedMessageSlice(working, mid);
        if (encodedScheduleBytes(probe) <= targetBytes) {
          best = mid;
          high = mid - 1;
        } else {
          low = mid + 1;
        }
      }
      working = applyProcessedMessageSlice(working, best);
    }
  }

  if (working !== state) {
    state.observedTurns = working.observedTurns;
    state.processedTurns = working.processedTurns;
    state.messages = working.messages;
  }
}

// Keep one path on the last message of each session in a batch, matching dreamBatchSessions.
// Messages arriving during a lease must not change the original worker's captured paths.
function encodeMemorySchedule(state: MemoryScheduleState) {
  const sessionIds = new Map<string, number>();
  const messages: [number, string, string?][] = [];
  const last = new Map<string, number>();
  for (const [index, message] of state.messages.entries()) {
    if (index === state.claim?.generation) last.clear();
    const { sessionId, entryId, sessionFile } = message;
    if (!sessionIds.has(sessionId)) sessionIds.set(sessionId, sessionIds.size);
    const row: [number, string, string?] = [sessionIds.get(sessionId)!, entryId];
    messages.push(row);
    if (index < state.processedTurns) continue;
    const previous = last.get(sessionId);
    if (previous !== undefined) messages[previous]!.length = 2;
    if (sessionFile) row.push(sessionFile);
    last.set(sessionId, index);
  }
  const { claim, ...rest } = state;
  const lease = claim && { ownerId: claim.ownerId, token: claim.token, generation: claim.generation, expiresAt: claim.expiresAt };
  return { version: 3, ...rest, sessionIds: [...sessionIds.keys()], messages, claim: lease };
}

/** Decode archived schedules through the same validation as live project schedules, without writing either. */
export function pendingMemoryScheduleMessages(data: unknown): MemoryScheduleState["messages"] {
  const state = parseMemorySchedule(data);
  return state.messages.slice(state.processedTurns);
}

function parseMemorySchedule(data: unknown): MemoryScheduleState {
  if (data === null) return emptyMemorySchedule();
  if (isLegacySchedule(data)) return { ...emptyMemorySchedule(), legacy: structuredClone(data) };
  const keys = ["version", "observedTurns", "processedTurns", "messages", "legacy", "claim"];
  const compact = hasScheduleKeys(data, [...keys, "sessionIds", "retryAfter"]) && data.version === 3;
  if (!(compact || (hasScheduleKeys(data, keys) && data.version === 2)) ||
      !isScheduleCounter(data.observedTurns) || !isScheduleCounter(data.processedTurns) ||
      data.processedTurns > data.observedTurns || !Array.isArray(data.messages) || data.messages.length !== data.observedTurns ||
      (data.legacy !== null && !isLegacySchedule(data.legacy))) {
    throw new Error("Memory schedule state is corrupt or has unknown fields; repair explicitly without discarding pending work");
  }
  const state: MemoryScheduleState = { ...emptyMemorySchedule(), observedTurns: data.observedTurns,
    processedTurns: data.processedTurns, legacy: data.legacy };
  let sessionIds: string[] | undefined;
  if (compact) {
    if (!Array.isArray(data.sessionIds) || !data.sessionIds.every(isScheduleIdentifier) ||
        new Set(data.sessionIds).size !== data.sessionIds.length || !isScheduleCounter(data.retryAfter)) {
      throw new Error("Memory schedule session table or retry time is corrupt");
    }
    sessionIds = data.sessionIds;
    state.retryAfter = data.retryAfter;
  }
  const seen = new Map<string, Set<string>>();
  for (const row of data.messages) {
    let message: MemoryScheduleState["messages"][number];
    if (sessionIds) {
      if (!Array.isArray(row) || (row.length !== 2 && row.length !== 3) || !isScheduleCounter(row[0]) ||
          row[0] >= sessionIds.length || !isScheduleIdentifier(row[1]) || (row.length === 3 && !isScheduleIdentifier(row[2]))) {
        throw new Error("Memory schedule compact user message state is corrupt");
      }
      message = { sessionId: sessionIds[row[0]]!, entryId: row[1], ...(row.length === 3 ? { sessionFile: row[2] } : {}) };
    } else {
      if (!isSessionReference(row, ["entryId"]) || !isScheduleIdentifier(row.entryId)) {
        throw new Error("Memory schedule user message state is corrupt; repair explicitly without discarding pending work");
      }
      message = { ...row, entryId: row.entryId };
    }
    const entries = seen.get(message.sessionId) ?? new Set<string>();
    if (entries.has(message.entryId)) throw new Error("Memory schedule duplicate user message state is corrupt");
    entries.add(message.entryId);
    seen.set(message.sessionId, entries);
    state.messages.push(message);
  }
  if (sessionIds && seen.size !== sessionIds.length) {
    throw new Error("Memory schedule session count is invalid");
  }
  if (data.claim !== null) {
    if (compact && isDreamLease(data.claim)) {
      state.claim = { ...data.claim, sessions: dreamBatchSessions(state, data.claim.generation) };
    } else if (!compact && isMemoryDreamClaim(data.claim)) {
      state.claim = data.claim;
    }
    if (!state.claim || state.claim.generation > state.observedTurns || state.claim.generation < state.processedTurns) {
      throw new Error("Memory schedule claim is corrupt; repair explicitly without discarding pending work");
    }
  }
  return state;
}

function isLegacySchedule(data: unknown): data is LegacyScheduleState {
  if (!hasScheduleKeys(data, ["observedTurns", "processedTurns", "sessions", "claim"]) ||
      !isScheduleCounter(data.observedTurns) || !isScheduleCounter(data.processedTurns) ||
      data.processedTurns > data.observedTurns || !Array.isArray(data.sessions) ||
      data.sessions.length > data.observedTurns ||
      (data.observedTurns > 0 && data.sessions.length === 0) ||
      (data.claim !== null && (!isDreamLease(data.claim) || data.claim.generation > data.observedTurns || data.claim.generation < data.processedTurns))) return false;
  const seen = new Set<string>();
  for (const session of data.sessions) {
    if (!hasScheduleKeys(session, ["sessionId", "entryId"]) || !isScheduleIdentifier(session.sessionId) ||
        !isScheduleIdentifier(session.entryId) || seen.has(session.sessionId)) return false;
    seen.add(session.sessionId);
  }
  return true;
}

function hasScheduleKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isSessionReference(value: unknown, extraKeys: string[] = []): value is MemoryDreamSession & Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const keys = ["sessionId", ...extraKeys, ...(Object.hasOwn(value, "sessionFile") ? ["sessionFile"] : [])];
  return hasScheduleKeys(value, keys) && isScheduleIdentifier(value.sessionId) &&
    (!Object.hasOwn(value, "sessionFile") || isScheduleIdentifier(value.sessionFile));
}

function isScheduleIdentifier(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 4096 &&
    !value.includes("\0") && Buffer.from(value).toString("utf8") === value;
}

function isScheduleCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDreamLease(value: unknown): value is DreamLease {
  return hasScheduleKeys(value, ["ownerId", "token", "generation", "expiresAt"]) && validClaimFields(value);
}

function validClaimFields(value: Record<string, unknown>): boolean {
  return isScheduleIdentifier(value.ownerId) && typeof value.token === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.token) &&
    isScheduleCounter(value.generation) && isScheduleCounter(value.expiresAt);
}

function isMemoryDreamClaim(value: unknown): value is MemoryDreamClaim {
  if (!hasScheduleKeys(value, ["ownerId", "token", "generation", "expiresAt", "sessions"]) || !validClaimFields(value) ||
      !Array.isArray(value.sessions)) return false;
  const seen = new Set<string>();
  for (const session of value.sessions) {
    if (!isSessionReference(session) || seen.has(session.sessionId)) return false;
    seen.add(session.sessionId);
  }
  return true;
}
