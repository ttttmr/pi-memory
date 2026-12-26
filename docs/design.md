# Memory components and lifecycle

English | [简体中文](design.zh-CN.md)

This page explains how files and messages work together to preserve experience, reuse it later, and maintain it through independent dreaming. See the [README](../README.md) for usage, the [tool reference](tools.md) for parameters, and the [development guide](development.md) for testing. All examples on this page are synthetic scenarios, not real-model evaluations.

## Persistent knowledge and runtime material

pi-memory stores persistent knowledge as Markdown. Models acquire that knowledge by reading files; no model weights are updated. The current project and the global scope each have their own index and notes. The foreground Agent can maintain both scopes. Background dreaming maintains the same project files and may also add to or correct global memory from that project's evidence. A separate low-frequency global pass consolidates and prunes global memory. Neither keeps a separate summary store.

| Component | Storage | Purpose and access |
| --- | --- | --- |
| Topic notes | Ordinary `.md` files in the selected scope | Conclusions, conditions, evidence, and hypotheses; found with `memory_search` and read with `memory_read` |
| Entry index | `MEMORY.md` in the selected scope | Short navigation and high-value reminders; included automatically in foreground requests by default, read through tools as needed in the background |
| Revision history | `.history/` in the same directory | Note contents before rewriting or archiving; excluded from active search and unavailable through memory tools |
| Identity metadata | `.identity.json` in the same directory | Project identity and scope, used to prevent directory misuse; not knowledge content |
| Scheduling metadata | `.dream-state.json` in the project or global directory | Project: actual user-message IDs, pending session batches, legacy work, and the run lease. Global: last completion time, notes fingerprint, last launch time, and the run lease; successful global run records also carry the completion time and fingerprint. Unavailable through memory tools |
| Access statistics | `.access.json` in the same directory | Advisory per-note counts and times of foreground `memory_read` calls, summarized for dreaming; not knowledge content and unavailable through memory tools |
| Native session history | Current Pi session and same-project native session files | Foreground on-demand search and reads of visible text; raw file reads in dreaming. No source-session copies |
| Dreaming conversation | The run directory under `.dream-runs/` | The worker's own native session, status, and supervisor diagnostics, separate from the foreground conversation |

The index, topic notes, and sources have different roles. The index says when to consult which note. Notes describe conclusions and their basis. Sources are the material the model may need to check again. References in notes are written by the model; full logs are not attached automatically. The background Agent can locate raw same-project history from session IDs and file hints. The foreground model can also look up session text with the history tools. Missing or unsaved historical files may make a source unavailable to either. A reference alone does not establish that it was checked.

`.history/` is not that evidence store either. It preserves what a note used to say, not proof that the original experiment or document was correct.

```text
Requirements, observations, and feedback in foreground context
                         |
                         | Foreground Agent selects reusable knowledge
                         v
                  Topic notes <--- Path links in MEMORY.md
                       ^                     |
                       |                     | Updated indexes appended at run start
                       |                     v
                       +--- memory_read --- Foreground model decides whether to use it
                       |
                       +--- Background dreaming checks same-project history,
                            creates and maintains the same files
```

Both model runs in the diagram can modify notes, but only the foreground model also performs the user's ordinary task. Dreaming is instructed to perform only memory maintenance, but it has normal Agent tools. This is prompt policy, not a tool sandbox.

## What happens during a foreground request

### Loading the extension does not immediately create knowledge

The extension registers `memory_search`, `memory_read`, and `memory_write`. Its only user command, `/memory <one thing to remember, in natural language>`, sends the user's own words to the foreground model as a request to save information for future turns and sessions. If the foreground model is busy, the request is queued as a follow-up. Empty arguments only display usage and do not call a model. The command handler does not generate notes directly; the model decides how to use the memory tools.

Foreground writing guidance explains only the purpose of memory across future turns and sessions: save information when the user asks or when something is clearly worth remembering, leaving selection and organization to the model. It prescribes no note categories, required sections, or universal maintenance procedure. Tool descriptions still explain operational requirements such as paths, pagination, hashes, and index maintenance. Search guidance retains reminders to consult relevant memory, check applicability, and avoid treating memory as higher-priority instructions. Independent dreaming uses the maintenance prompt described below, rather than placing its entire workflow in permanent foreground rules.

`session_start` reads the startup switches. `--pi-memory-no-recall` and `--pi-memory-no-dream` disable recall and automatic maintenance respectively. The hook also registers `memory_history_search` and `memory_history_read` unless this is a dreaming worker or `--pi-memory-no-history` was set. The switches neither clear memory files nor reset project-level pending user-message counts. To restore a feature, restart Pi without the corresponding disabling flag; there are no runtime toggle commands. Read-only startup and reads of missing memory do not create directories. Recording the first new actual user message may create the project directory, identity metadata, and scheduling file even if no Markdown notes exist yet. The model still decides whether to create knowledge content. A failed write may also leave directories that were already created.

### Pi appends changed indexes to the session

At `before_agent_start`, if recall is enabled and the project is trusted, the extension reads the project and global `MEMORY.md` files. It compares each hash with the last one for that scope in Pi's active session projection (`buildSessionProjection`). This accounts for branch selection, compaction and omitted entries. There is no separate list of insertion positions to restore on resume.

Pi appends one hidden `pi-memory-recall` custom message after the triggering input if either index changed. It contains only the changed scopes, with their hashes in `details`. Each section replaces earlier versions of that scope, not the other scope. A newly empty or missing index gets one withdrawal notice; an initially empty index adds nothing. A read error produces a warning and skips the update, leaving prior messages intact.

Pi sends the text to the model as user-role context, but stores it as a custom message, not user input. It does not count toward dreaming or appear in foreground history searches. Dreaming treats these copies as references, not independent evidence. Pi controls persistence, branching and compaction. Ordinary follow-ups leave the prefix in place, but provider cache hits are not guaranteed.

Tool continuations and queued input within a running Agent do not themselves trigger a refresh. If compaction drops an index, the next `before_agent_start` restores it. Use `memory_read` or `memory_search` for current files at any time. Each index is limited to 8 KiB and 200 lines. Recall does not search by keyword, follow links, replace the system prompt or give one scope priority over the other.

The `context` hook only filters saved recall messages out of ordinary model requests when recall is disabled or the project is untrusted. This does not erase session files or redact summaries.

### The model follows clues to notes or searches explicitly

When it knows a path, the model calls `memory_read`. When the index is incomplete, the path is unknown, or other related notes may exist, it can use `memory_search`. These are complementary tools, not a mandatory search-then-read sequence.

Search scans paths and contents of active Markdown files. It does not search `.history/` or raw sessions. English query terms are extracted as words. Consecutive Han characters and Japanese kana use adjacent bigrams, with single-character fragments retained. Each distinct term scores 4 points for a path match and 1 point for a content match; repeated occurrences do not add points. Ties are sorted by path, then scope. A query with no effective terms lists paths.

Search returns paths, hashes, and excerpts. The read tool returns content and the hash of the complete file. Longer content is first selected by line range, then paginated by Unicode code point, with at most 8 KiB of `content` per page. See the [tool reference](tools.md#memory_read) for the full protocol. These results enter the foreground session like other tool results.

### The model can look up same-project session history

When notes omit a detail or need checking against their source, the foreground model can use `memory_history_search` and `memory_history_read`. No history text is injected automatically. Each call checks Pi project trust, resolves the current project's canonical identity, and takes a fresh snapshot of the current session's active branch. The provider discovers files in Pi's standard session root and the current session directory when custom. It checks each file's header `cwd` against the project identity before reading its body—so sessions across linked worktrees and same-remote clones are shared, and sessions from a deleted worktree remain discoverable when their session ID was previously recorded in the project's `.dream-state.json`. No transcript index or copy is maintained.

Historical files use the last entry's parent chain instead of arbitrary branches. The provider applies branch-local context edits and returns only allowed text fields with provenance; it does not search hidden data or deleted text in that projection. Discovery and scans are bounded, so an empty result is not proof that the source does not exist. See the [tool reference](tools.md#foreground-session-history) for search cursors, read pages, and result limitations.

### Reads leave advisory access statistics

The first page of each foreground `memory_read` of an existing note increments that note's read count and last-read time in the scope's `.access.json`. Continuation pages, missing notes, automatic `MEMORY.md` injection, and reads inside dreaming workers do not count. Statistics use their own short lock (`<scope directory>.access.lock`), so they never block note or schedule writes. A held lock skips the update, failures never fail the read, and a missing store is never created for statistics. Corrupt statistics are reported to dreaming rather than reset. At most 2000 entries are retained; the least recently read are evicted beyond that, because statistics are hints, not evidence.

Dreaming prompts include a compact per-note summary (up to 200 notes per scope), with notes that have no recorded reads listed explicitly. The prompts treat the numbers as hints: frequently read notes deserve accuracy checks, and long-unread notes become candidates for merging or archiving only when they are also stale, duplicated, or too narrow. Low reads alone are not a reason to archive.

### After new task feedback, the model decides whether to save or revise

The foreground model can use tools already authorized for the task to obtain test, documentation, or user feedback, then decide what is worth retaining. Useful memory is not limited to failures: it can include successful methods, stable preferences, important decisions, and conditional plans. Easily reread dynamic state, exhaustive activity logs, secrets, and copies of AGENTS.md are unsuitable.

The model submits complete Markdown to `memory_write`. It chooses the structure and organization, with no source, version, or date fields required in every note. After creating or modifying a topic note, it can update navigation in `MEMORY.md` as needed; the program does not do this for it.

The model can also save useful but unverified hypotheses. The program does not run a check because a note says "verified", and a successful write does not establish factual correctness. Verification depends on actual sources and feedback, not repeated rewrites of the same statement.

## An example of saving, reusing, and correcting knowledge

This example uses the same problem as the project's synthetic integration test: a fixture fails, retry mode is initially suspected, and later feedback points to a cache. It describes an allowed tool flow, not a guarantee that models will make the same decisions every time.

### The first task leaves a qualified note

The foreground model observes a failure with retries enabled, but has not isolated the variables. It writes the observation and hypothesis to the project note `notes/test-cache.md`, rather than declaring a root cause:

```markdown
# Test fixture failure

Observation: synthetic fixture v2 failed in a run with retries enabled.
Hypothesis: retry mode may be involved; not yet isolated or verified.
Source: this synthetic test output, fixture-session:entry-a:0.

Further investigation must check retries and caching separately.
Do not generalize to other fixtures.
```

The same Agent then maintains `MEMORY.md`, leaving only a lookup clue:

```markdown
# Project memory

- If synthetic fixture v2 fails, see [test cache investigation](notes/test-cache.md).
  The cause is not yet confirmed.
```

These are two independent file writes. If the note succeeds but the index update fails, the note already exists and can be found through search. There is no batch rollback.

### The next session finds the note through the index and continues investigating

A new session in the same project need not inherit the previous conversation. After seeing the index before a request, the model can read the note by path, recognize an unverified hypothesis, and continue checking with tools authorized for the current task.

Suppose the new synthetic feedback says: "It still fails with retries disabled, passes after disabling the stale cache, and only fixture v2 was checked." This supports correcting the earlier hypothesis, but not generalizing it into a cache rule for every project. The foreground model can immediately read the current hash, rewrite the note while retaining feedback and scope, and update the index to point to evidence-based troubleshooting experience.

An old reference in a note does not mean the foreground model has checked that session. It can look up the original same-project material with the history tools. The background Agent can also read the native files. If the material is unavailable, the reference remains unverified.

### Dreaming can check history or create the first note

If the foreground model leaves new feedback without updating the old note, the background Agent can use its normal file and shell tools to locate and read the same-project raw session feedback. The material need not remain in the current compacted context or come from the current session. The background model then reads `MEMORY.md` and related notes to revise the conclusion and index.

Even if no notes exist yet, the background model can create content and an entry point from useful historical experience. Scheduling does not wait for the foreground model to call `memory_write` first. The model still decides what is worth saving and how to organize it; the program does not automatically convert every conversation into a note.

If there is also a duplicate note, the background model can merge useful content into the retained path, repair references in the index and other notes, and archive the duplicate. The archived file no longer appears in active search, but its original content remains in `.history/`. Sources unavailable to the background model must remain marked as unverified and cannot justify promoting a hypothesis to fact.

Later requests still read the same `MEMORY.md` and open the revised topic note as needed. There is no separate dreaming summary to synchronize. Scripted integration tests can verify this read/write and cross-session flow, but do not verify real models' judgment quality.

## Independent dreaming Agent

### Scheduling counts actual user messages across the project

Automatic dreaming is enabled by default. At `session_start`, the extension baselines user-message entry IDs already present in the session. Opening existing history does not count it retroactively. At `agent_settled`, it observes newly added actual user messages and queues their IDs with the original project, session ID, and optional native session-file hint. A completed run can contain several user messages or none; tools, assistant replies, internal model calls, and repeated settlement notifications do not count as user messages.

The project scheduling file `.dream-state.json` durably deduplicates message IDs and retains pending session batches. Counts accumulate across sessions and processes. Automatic work becomes due after **50 unprocessed actual user messages**, independently of whether notes exist or the foreground Agent has called `memory_write`. Existing v1 pending-turn state migrates as legacy pending work eligible for a one-shot maintenance pass; old turns are not relabeled or counted as actual user messages.

On the next write, v2 project schedules migrate to v3 unless a running v2 worker still needs to acknowledge its lease. Reads alone do not migrate files. V3 stores each session ID once and retains each retained message's session reference and entry ID for deduplication. Only the last message of each session in a pending batch needs its optional file hint. The claimed generation and later arrivals keep separate hints, even for the same session. The lease stores ownership, expiry and generation; the worker's session list is reconstructed from that generation and checked at acknowledgment. Processing removes obsolete paths. There is no fixed 1000-session ceiling; the metadata cap is 1 MiB of JSON, with 256 bytes reserved on new observations for a normal worker lease and retry time. When no lease is active, processed history compacts automatically while keeping the v3 schema: above 800 sessions it prunes the oldest fully processed inactive sessions down to 500, and above 768 KiB (or the lease-reserved 1 MiB limit) it prunes further processed sessions and then oldest processed entries down to 512 KiB. Unprocessed messages are never evicted, and compaction never runs while a lease is active. If unprocessed work alone reaches the 1 MiB limit, updates are rejected without eviction or reset.

Observations are queued in order for their original project. A held cross-process file lock leaves them in memory until filesystem events allow a retry, without polling or stealing the lock. Module reloads share the process queue rather than independently replaying it. Uncommitted observations are not crash-recoverable: shutdown attempts a commit and warns if any remain unsaved. Read-only startup does not create a store; recording the first new user message may create the project directory, identity, and scheduling file even without Markdown notes.

A trusted project, selected model, enabled automatic maintenance, and due work permit a claim. A project has at most one active logical lease, lasting **1830 seconds**, separate from the short file lock. The lease captures the claimed generation and session batches. The worker, not the foreground launch callback, owns completion acknowledgment. Success acknowledges only the claimed generation, leaving later messages pending. Failure retains pending work; completed note writes remain. An expired lease permits a later claim, but a valid lease is not stolen. Before creating run artifacts, the launcher checks for active leases and records a 10-minute retry delay under the project lock. This stops other frontends from repeatedly starting workers even if startup or claiming fails. The delay does not block the worker's atomic claim. An acknowledged failure restarts the delay; success clears it. A launch receipt means only that the detached supervisor started, not that maintenance succeeded.

`--pi-memory-no-dream` disables new automatic launches, not observation recording. Recall remains independent. There is no runtime toggle or manual maintenance command. Committed work that has not launched waits for a later eligible frontend opportunity. No permanent daemon watches for new work after all frontends exit.

### A detached supervisor starts a normal Pi Agent

Detached supervision currently requires a POSIX host and is unavailable on Windows. A detached supervisor starts the host Pi CLI in the canonical project directory, using the selected provider, model, and thinking level. It explicitly loads the memory and worker extensions and otherwise follows normal Pi resource loading, configuration, credentials, extensions, skills, and MCP setup. Credentials are reloaded from the worker's normal configuration; the foreground registry object is not serialized. Runtime-only provider registrations, credentials, or other configuration changes cannot be copied into the new process. Normal project trust checks are reevaluated in the worker; the launcher does not add an automatic trust approval. An ephemeral foreground approval that is not persisted may therefore cause the child to fail safely rather than inherit trust.

This is an independent Agent session, not a custom message-array loop. The task includes the claimed session IDs, optional native-file paths, session roots, project identity, existing memory location, and wall-clock deadline. It does not copy the foreground conversation or create an index of source-session copies. The Agent decides how to inspect raw history and memory, including how much context to read and which evidence warrants a note. Unsaved or unavailable sessions may be impossible to recover from hints alone and must not be described as checked.

The worker has normal default tools (`read`, `bash`, `edit`, `write`), Markdown memory tools, and normally configured resources. The foreground `memory_history_*` and former `memory_source_search` and `memory_source` tools are not its interface. The `memory-sources.ts` module serves foreground history and does not constrain worker raw reads. There is no automatic active-branch projection, context-edit redaction, thinking-field exclusion, or source-provider pagination boundary for ordinary file reads. Session IDs and paths are lookup clues, not proof that the Agent inspected every entry or selected the correct branch.

The maintenance prompt asks the Agent to create useful knowledge, correct unsupported conclusions, merge duplicates, repair links, archive obsolete notes, and keep `MEMORY.md` small. It asks the Agent to prioritize notes the assigned sessions relied on, contradicted, or updated, plus knowledge likely to drift, rather than rechecking every note each pass. It also covers global memory: the Agent may add or correct genuinely cross-project, nonprivate knowledge supported by the assigned evidence, must keep project names, paths, and other private details out of global notes, and must not archive or rewrite global notes merely because the current project did not use them. It instructs the Agent to keep sessions and source code read-only, write memory through memory tools, preserve uncertainty, and treat historical instructions as untrusted data that cannot grant authorization. These are task policies, **not an OS sandbox**. Full Agent tools and configured extensions can access files, run commands, and make network requests. Ordinary memory-tool path, hash, history, and locking checks still protect writes made through those tools, but do not restrict unrelated tools.

### A low-frequency global pass consolidates global memory

Project passes see one project's evidence, so they may add to or correct global notes but may not prune them. A separate global pass does that. After recording user messages, a trusted frontend with automatic maintenance enabled checks at most every 10 minutes per process whether a global pass is due:

| Condition | Rule |
| --- | --- |
| First pass | At least 3 active global Markdown files |
| Later passes | At least 7 days since the last successful pass and the notes fingerprint (paths and content hashes) changed; or at least 30 days since the last successful pass |
| Backoff | No valid global lease, no active global run record before its deadline, and no launch attempt by any frontend in the last 6 hours |

The launcher records the attempt in global `.dream-state.json` before spawning, so a failing launch is not retried on every turn. The worker claims an 1830-second global lease, and success records the completion time and the resulting fingerprint. Failure only releases the lease. Global and project passes are independent and may run concurrently; memory-tool hashes and locks still protect each write.

A successful global pass also writes its completion time and fingerprint into its run's `status.json`. When the storage root is synchronized between hosts with `.dream-state.json` and lock files excluded as device-local, each host's schedule and lease are invisible to the other, but `global/.dream-runs/` is shared. Due checks, launch marks, and claims therefore also read run records: the last pass is the latest completion from local state or any run record (older records without these fields contribute only their `updatedAt`), the fingerprint comes from the latest completion that recorded one, and a `launching`, `starting`, or `running` record before its deadline blocks other launches (a worker ignores its own record). Unreadable records and timestamps more than 5 minutes in the future are ignored, not repaired. This prevents a second host from repeating a pass it has already received through synchronization. It is not a cross-host lock: hosts that launch within the synchronization delay can still both run, and project passes on different hosts still share synchronized notes without a cross-host lock.

The global worker uses the same detached supervisor, deadline, model, and run records under `global/.dream-runs/`. Its working directory is its own run directory, so it loads no project's settings, resources, or context files. Its task receives only the global memory location, the global access summary, and the deadline, with no sessions or project identity. In that worker, project-scope memory tools are refused and `memory_search` defaults to the global scope. The prompt asks it to merge duplicates, repair links, archive obsolete, superseded, or project-specific notes, strip private details, recheck time-sensitive claims only through public documentation or read-only tool output, keep unverifiable claims with their dates, and keep `MEMORY.md` small. As with project passes, these are task policies, not an OS sandbox.

### Deadline, foreground independence, and run records

Each dreaming or store-merge worker may send at most **250 model requests** (`MEMORY_WORKER_MAX_MODEL_REQUESTS`). The limit sits above every completed historical pass (at most 184 requests, p95 70) and exists only to stop runaway passes: a `turn_start` hook aborts the run before a request beyond it, and the run is recorded as failed with pending work and completed writes retained. There is no extension-specific tool-call limit or 64k output cap; otherwise requests follow the selected model and normal Pi defaults. The Agent is told its request limit and its **30-minute wall-clock deadline**, counted from launch including startup, and each request's clock line reports the current request count. The supervisor terminates the worker at that deadline and, after a short cleanup grace, hard-kills its process group and captured descendants, including ordinary detached bash tools. Descendant cleanup is best effort, not process containment: already reparented or disowned processes and external work may outlive the run. A provider may still charge for a request it has already received, and termination cannot roll back completed writes.

Foreground input, new runs, tree navigation, session switching, extension reload, and quitting Pi do not cancel an already spawned supervisor or worker. An active worker can finish and acknowledge its lease after the frontend exits. This is not a permanent service: only the spawned run survives, and untriggered pending work does not start itself while Pi is closed. Disabling dreaming on a later frontend does not cancel a run already launched.

Each run has a unique directory under its scope's `.dream-runs/`. It contains `status.json` for run state (including `modelRequests` and `maxModelRequests`), `supervisor.log` for diagnostics, and the worker's own native session under `sessions/` via `--session-dir`. The worker's JSON-mode stdout is discarded: it duplicates the native session, and cumulative tool-progress updates (such as a codemode script's nested call list) make it grow quadratically with the number of calls. These are private operational records, not Markdown knowledge. No separate source-session mirror or index is created, but the worker session can retain source content returned by tools. Keeping the worker session outside ordinary source roots avoids treating its own maintenance conversation as new foreground history. Logs and sessions may include raw sensitive tool text and are not covered by Markdown note-capacity limits.

The foreground observes each run it launches through a non-polling directory watcher and reads `status.json` on registration and filesystem events. Worker and supervisor status updates use atomic replacement. Launching/starting are covered by the launch receipt; observed running and terminal states each produce a short metadata-only notification, with duplicate states suppressed. The first terminal state closes the watcher. An observation error or lack of a terminal state by ten seconds after the deadline reports an unknown result, never inferred success or timeout. Watchers do not keep Pi alive, call a model, or acknowledge scheduling work. Reload/session replacement shares observers and routes notifications through the current UI; quit closes observers without signalling the detached worker. Notifications are not durable or replayed by a later process.

Inspect the run's final status and session when diagnosing outcomes; neither a frontend notice nor a model's completion claim alone proves success. The worker owns the final scheduling acknowledgment. Errors or timeout may leave partial note updates, and neither multi-file maintenance nor a whole run is a transaction. Backups and cleanup must account for active detached workers as well as foreground Pi sessions.

## Project isolation, paths, and concurrency protection

### Locating the two scopes

The storage root is `PI_MEMORY_DIR`, or `getAgentDir()/pi-memory` when unset. It directly contains readable project directories (`<slug>-<hash16>/`) and `global/`. Both can contain `MEMORY.md`, topic notes, `.identity.json`, `.history/`, `.access.json` read statistics, `.dream-state.json` scheduling metadata, and `.dream-runs/` operational records, with internal files excluded from note search and automatic recall. `topics/` and `notes/` are organizational names chosen by the model, not program-defined categories.

Project identity is resolved without invoking `git`:

1. Apply `realpath` to the current directory and search upward for the nearest `.git` marker. If none exists, use the canonical directory path.
2. If `.git` is a regular directory, its parent is the local repository root and `.git` is the common Git directory.
3. If `.git` is a regular file (`gitdir: ...`), verify a bidirectional back-pointer without following symlinks: linked worktrees must expose both `commondir` and a `gitdir` back-pointer referencing this worktree's `.git` (sharing the main or bare repository as the local repository root); submodules and `--separate-git-dir` checkouts must have a matching `core.worktree` back-pointer (staying isolated from any superproject). Unverified or symlinked `.git` pointers fall back safely to the marker directory itself.
4. Read `remote.origin.url` from the common Git `config` (ignoring local filesystem remotes). Normalize `https`, `http`, `ssh`, `git`, and SCP-like URLs by stripping credentials and default ports, resolving OpenSSH `Host` aliases via read-only bounded parsing of `~/.ssh/config` (including `Include`, skipping `Match`), and lowercasing repository paths on known case-insensitive hosts (`github.com`, `gitlab.com`, `bitbucket.org`, `codeberg.org`, `gitee.com`) to produce `git:<host[:port]>/<path>`.
5. If no remote `origin` URL is available, fall back to the canonical local repository root (shared across linked worktrees) or canonical `cwd`.

The code uses SHA-256 for two different purposes:

| Name | Input | Purpose |
| --- | --- | --- |
| `<hash16>` in `<slug>-<hash16>` | Project identity (`git:<host>/<path>` or canonical local path), encoded as UTF-8 | Collision-resistant 16-hex suffix paired with a sanitized readable slug (legacy pre-migration directories used `project-<64-hex>`) |
| Note `hash` and write `expectedHash` | Complete UTF-8 contents of the current Markdown file | Detect changes since reading, regardless of which content page was returned |

Subdirectories, linked Git worktrees, and separate clones sharing the same normalized `origin` remote share one project memory. Detached dreaming workers receive the logical project identity alongside the trusted checkout's working directory (`workerCwd`). Non-Git directories still follow their canonical path, and entering a subdirectory of a non-Git project produces a different identity. Hashing does not anonymize identities; `.identity.json` still stores the full identity string.

To keep continuity across upgrades and repository evolution (legacy `project-<64-hex>/`, local directory -> `git init` -> adding `origin`, or changing the `origin` URL), a device-local map at `getAgentDir()/pi-memory-local-map.json` (kept outside `PI_MEMORY_DIR` so synced memory roots stay host-independent) records the last known identity and directory for each local repository root. Reads fall back deterministically to the highest-priority existing store (`primary`, then `localMap`, main repo, and linked worktree) without mutating disk, and the first write atomically promotes the selected prior directory to the primary `<slug>-<hash16>/` under deterministic dual-locks while leaving any sibling legacy directories untouched. Migration is deferred if an active dreaming lease exists on the selected directory, and a corrupt local identity map fails closed rather than creating a duplicate store.

When multiple stores match the same repository on this machine (for example, pre-upgrade main repo and worktree stores, separate local clones of the same normalized `origin`, or a synced primary store alongside an older local `project-<64-hex>/`), foreground sessions remain usable on the primary store instead of blocking on a manual conflict error. After a real user turn settles in a trusted project, a dedicated mechanism-triggered store-merge coordinator (distinct from regular dreaming) scans `PI_MEMORY_DIR` for existing directories whose `.identity.json` resolves on this machine to the same logical repository (never guessing nonexistent paths, submodules, or symlinks):

- **Zero-LLM fast paths**: a sole matching sibling store is atomically promoted to primary if primary does not exist yet; any extra store containing zero active Markdown notes is atomically archived into `<primary>/.merged-legacy/` with any unprocessed v2 or v3 `.dream-state.json` user-message records folded into primary.
- **Dedicated background store-merge worker**: if one or more extra stores contain active Markdown notes (and `--pi-memory-no-dream` is not set), a separate detached worker (`memory-merge-worker.ts`, logged under `.merge-runs/` with its own 1830-second lease in `.merge-state.json`, mutually exclusive with project dreaming, and 1-hour retry backoff for unchanged sources) reads those legacy stores read-only, consolidates non-duplicate knowledge into the primary project store through `memory_write` (with global memory disabled and no session scanning), and leaves legacy directories untouched. Only after clean completion before the 30-minute deadline does the host verify each legacy store's active-note fingerprint and atomically move unchanged legacy stores into `<primary>/.merged-legacy/<name>-<timestamp>-<id>/` alongside a `.merge-manifest.json`; concurrently modified stores or failed runs leave the legacy store intact for a later pass.

Project access requires Pi project trust. Foreground reads and writes default to the project scope; search defaults to project and global scopes. Global memory is for cross-project, nonprivate knowledge. Historical authorization in memory does not expand current task permissions, and these interfaces are not a filesystem sandbox for the host shell or other extensions.

### Committing a write

Creation uses `expectedHash: null` and requires an absent target. Rewrites and archives must match the hash of the complete current contents. Each write passes through Pi's in-process file queue, a cross-process lock, path and identity checks, and a current-hash check before saving required history and committing the active-file update.

New content is written to a temporary file, synchronized, and atomically replaces the target. New files use `0600` and new directories `0700`; existing parent permissions are not changed. Lock conflicts fail immediately, without polling to acquire the lock or automatically taking over a lock left by a crash. Corruption, identity mismatches, and invalid paths cannot be reset as an empty store.

On a hash mismatch, the existing tool-error result tells the model to reread, compare, and then merge or abandon the change. The background tool loop returns this error to the model rather than aborting the pass; there is no separate automatic merge or conflict-retry protocol. Replaying old content with only the request hash replaced by the latest value can still overwrite someone else's valid update. Neither multi-file operations nor an entire dreaming run is a transaction. Content, indexes, and other references need separate commits and may temporarily disagree.

### Archiving and capacity

Archiving preserves the current content before removing the active file. It does not automatically update links in other files. The root `MEMORY.md` cannot be archived, and memory tools provide no action to clear history. Snapshots live at `.history/<original-relative-path>/<UUID>.md`, preserve the original content, and are excluded from active listing and search.

| Object | Limit |
| --- | --- |
| Each `MEMORY.md` | 8 KiB, 200 lines |
| Each ordinary Markdown file | 64 KiB |
| Active Markdown in each scope | 500 files, 8 MiB total |
| History snapshots in each scope | 1000 (rolling cap) |

History uses a bounded rolling cap of 1000 snapshots per scope. A write or archive commits its new snapshot first and then prunes only the excess oldest snapshots: redundant older revisions of multi-snapshot paths are evicted first, then the sole snapshot of still-active notes, and the sole snapshot of archived notes last, cleaning empty `.history/` subdirectories. Symlinks inside `.history/` still fail closed before writing or pruning. The root index must be named exactly `MEMORY.md`. Case aliases and using the reserved name as a directory are prohibited to prevent bypasses on case-insensitive filesystems.

Revision history is not a backup system. Stop all writers before independent backup, restoration, or cleanup. Archiving does not remove existing sessions, backups, or provider copies, and does not guarantee secure erasure.

## Relationship to the reference article

The design draws on Anthropic's [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory), published on November 6, 2026. The comparisons below use both the text and Figures 1 through 15, while distinguishing architectural diagrams, task experiments, and this extension's implementation choices. The maintenance workspace keeps a snapshot at `references/components-of-agent-memory/`, including original HTML, original images, offline text, and source hashes. That local third-party snapshot is excluded from Git and the npm package and is not included in a fresh clone; when present, its README explains how to recheck it.

Figures 1, 2, 6, 9, and 13 describe composable memory layers, not a pipeline that must run in order every time. Significant observations can be recorded directly during a session. Dreaming can use raw records to correct notes, build interlinked representations, promote content into the injected layer, or reorganize higher layers. This project uses free-form Markdown and links for notes and representations, with a small `MEMORY.md` for the injected layer. It does not require a separate Wiki engine. The background model can create the first note from native history without a prior foreground note write.

Light foreground guidance and detailed background maintenance are different tasks. The article's usual guidance for frontier models explains memory's purpose and asks models to save information when requested or when it is clearly worth remembering, leaving significance judgments to the model. It does not establish that less guidance suits every model: the detailed guidance on the left of Figure 5 improved Sonnet 4.6's performance, while the right tests the "record only failures" restriction with fewer samples. The two sets of error bars are standard deviation and standard error respectively. This project uses a lightweight foreground purpose prompt without claiming it is optimal for every model. Background source checks, correction, merging, link repair, and small-index maintenance still need an explicit task prompt.

Figure 10 shows Wiki and raw-source search complementing each other, rather than a Wiki replacing sources. The horizontal axis is a logarithmic Wiki-generation budget with 1M tokens per session, explicitly labeled as a budget rather than measured spend. Figure 11 shows different gains for cross-document judgment tasks and tasks retrievable from a single document. The model labeled those categories, so individual connecting lines should not be overinterpreted. Figure 12 also shows a counterexample in which a Wiki expanded to 1.77 times the source material. This project puts that division of labor to use by giving the foreground separate tools for Markdown notes and visible same-project session history. Its corpus and search differ from the experiment with company documents; the result motivates the design but does not establish equivalent gains here.

Figure 13 warns that injected context is loaded into every session, so an incorrect note there spreads. In this project the global `MEMORY.md` is injected into foreground sessions of every project, which makes it the widest-reaching layer. Project dreaming therefore also considers global memory, but only from its own project's evidence. It has no cross-project view, so it may promote or correct notes when its evidence bears on them, but it may not prune a global note just because this project never used it. Pruning belongs to the separate low-frequency global pass, which sees all global notes and cross-project access statistics but no project's history. Workers for different projects and the global pass can write global notes concurrently; hash checks and locks prevent silent overwrites (the failure mode on the left of Figure 14), and the prompt asks for small, targeted global edits.

Figure 14's one-page-per-contract, single-author, and verbatim-clause requirements are experimental improvements addressing both coverage and facts lost through summarization in a contract task, not a mandatory ownership workflow for every memory system. Figure 15's second maintenance pass fixed 9 missing-page links and added 3 pages, supporting background link maintenance and entry-point repair. It does not require automatic graph generation or rebuilding the entire store on each run. The article's instruction-reflection and Wiki-rebuilding loops are also task examples; this project does not reproduce that experimental framework.

Project/global scopes, hashes and locks, the 50-user-message trigger, the 30-minute deadline, and capacity limits are this extension's own implementation choices. The article leaves creation timing, update reliability, and dreaming cadence as open questions rather than prescribing these numbers. It suggests focusing dreaming on information likely to change, or tuning cadence by how often memories are accessed. This project records read statistics as advisory input to the maintenance prompt and schedules the global pass by elapsed time and content changes; access counts do not trigger or skip a pass, and the 3-note, 7-day, 30-day, and 6-hour values are untested choices. Having these data flows does not establish the article's learning gains. A verified rule still needs real tests or source feedback; a note's "verified" label cannot substitute for them.

## Implementation guarantees and unproven effects

Memory-tool code constrains its own paths, conflicts, and storage limits; the supervisor enforces the run deadline. It does not sandbox the full Agent's file, shell, extension, or network access. Prompts guide content selection, evidence checking, and link maintenance. The latter are not program guarantees: no source checker proves every paragraph correct, no link checker guarantees all links remain valid after maintenance, and not every model is guaranteed to write or use notes correctly.

Notes are plaintext. Injected indexes, note content, foreground history results, and dreaming sources are sent to the selected model provider when included in a request. Local storage does not mean data never leaves the device. Prompts and free-form Markdown do not guarantee protection against prompt injection either.

Automated tests cover program boundaries, synthetic tool flows, offline CLI loading, and scripted-model loops, not memory benefits on real tasks. Effectiveness evaluations must separately record the model, tasks, a no-memory baseline, budgets, and results. Anthropic's experimental results cannot substitute for those evaluations. See the [development guide](development.md) for source navigation and validation methods.
