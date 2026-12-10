import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Model requests one background worker may send. Historical completed dreams used at most 184
 * (p95 70), so 250 stops only runaway passes while the 30-minute deadline still bounds wall time.
 */
export const MEMORY_WORKER_MAX_MODEL_REQUESTS = 250;

/** Counts turns (one model request each) and aborts the run before a request beyond the limit. */
export class MemoryWorkerRequestLimit {
  readonly max: number;
  requests = 0;
  exceeded = false;

  constructor(max = MEMORY_WORKER_MAX_MODEL_REQUESTS) {
    if (!Number.isSafeInteger(max) || max < 1) throw new Error("Memory worker model-request limit must be a positive integer");
    this.max = max;
  }

  /** Count one model request; false means the request would exceed the limit and the run must stop. */
  admit(): boolean {
    if (this.requests >= this.max) {
      this.exceeded = true;
      return false;
    }
    this.requests += 1;
    return true;
  }

  /** Short clock line for the worker context, so the Agent can plan within the remaining requests. */
  describe(): string {
    return `model request ${this.requests} of ${this.max}`;
  }
}

/** Register the turn counter; turn_start fires before each turn's single model request. */
export function installMemoryWorkerRequestLimit(pi: ExtensionAPI, limit: MemoryWorkerRequestLimit): void {
  pi.on("turn_start", (_event, ctx) => {
    if (!limit.admit()) ctx.abort();
  });
}
