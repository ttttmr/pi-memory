import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  installMemoryWorkerRequestLimit, MEMORY_WORKER_MAX_MODEL_REQUESTS, MemoryWorkerRequestLimit,
} from "./memory-worker-limits.ts";

test("the default request limit leaves headroom above every historical completed dream (max 184)", () => {
  assert.equal(MEMORY_WORKER_MAX_MODEL_REQUESTS, 250);
  assert.equal(new MemoryWorkerRequestLimit().max, 250);
  for (const invalid of [0, -1, 1.5, Number.NaN]) assert.throws(() => new MemoryWorkerRequestLimit(invalid));
});

test("turn_start admits requests up to the limit and aborts the run before the next one", async () => {
  const limit = new MemoryWorkerRequestLimit(3);
  let handler: ((event: unknown, ctx: ExtensionContext) => unknown) | undefined;
  installMemoryWorkerRequestLimit({ on: (name: string, fn: typeof handler) => { assert.equal(name, "turn_start"); handler = fn; } } as unknown as ExtensionAPI, limit);
  let aborts = 0;
  const ctx = { abort: () => { aborts++; } } as unknown as ExtensionContext;
  for (let turn = 0; turn < 3; turn++) await handler!({ type: "turn_start", turnIndex: turn, timestamp: 0 }, ctx);
  assert.equal(aborts, 0);
  assert.equal(limit.requests, 3);
  assert.equal(limit.exceeded, false);
  assert.equal(limit.describe(), "model request 3 of 3");
  await handler!({ type: "turn_start", turnIndex: 3, timestamp: 0 }, ctx);
  assert.equal(aborts, 1);
  assert.equal(limit.requests, 3, "A refused request is not counted as sent");
  assert.equal(limit.exceeded, true);
});
