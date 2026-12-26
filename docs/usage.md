# User guide

English | [简体中文](usage.zh-CN.md)

Detailed setup, operation, storage, and troubleshooting for pi-memory. For a quick start, see the [README](../README.md).

## Try it

Requires Pi, Git, and Node.js 22.19 or later. The verified development environment is Pi 1.5.0, Node.js 24, and macOS. Detached automatic maintenance currently requires a POSIX host and is unavailable on Windows.

Run this from the project you want to work on. Pi downloads the extension from GitHub; no manual clone is needed:

```bash
pi -e npm:@ttttmr/pi-memory --pi-memory-no-dream
```

This loads the extension for the current process without adding it to Pi settings. Pi keeps a local package cache. Automatic background maintenance is disabled for this first run to avoid extra maintenance requests. Ordinary conversation and `/memory` still use your Pi model and credentials.

To ask the agent to remember something, enter:

```text
/memory This project uses npm run check for the full verification. Run it before delivery.
```

Everything after `/memory` is natural-language content, not a subcommand. It asks the agent to save knowledge for future turns and sessions. The agent decides what to write, how to organize it, and whether to update the index. The command does not write a fixed-format note itself or claim success before a save. An empty `/memory` only shows usage and makes no model request. If the agent is busy, a nonempty request waits until the current task finishes.

In a later session with the extension loaded in the same project, ask normally:

> What checks should I run before delivering this project? Please look up the earlier memory.

Ask the agent in natural language to find, read, correct, or archive a note. If the notes are missing a detail, you can ask it to look up past conversations from this project. You do not need to supply tool arguments yourself. `/memory` is the only extension command; there are no path, list, search, or maintenance subcommands. See the [tool reference](tools.md) for the tool protocol.

Agents can also save useful knowledge during ordinary work. Not everything discussed is guaranteed to be saved. When retention matters, ask explicitly and have the agent read back the saved content. A reply saying "I'll remember" does not prove that a file was written.

## Install, update, and remove

For regular use, install from npm:

```bash
pi install npm:@ttttmr/pi-memory
```

Installation adds the package to your personal Pi settings. Then run `pi` from the project you want to work on and use `/memory` in the session. To keep automatic background maintenance disabled, start with `pi --pi-memory-no-dream`.

Update this package:

```bash
pi update npm:@ttttmr/pi-memory
```

Restart Pi or run `/reload` in an existing session to load updated code.

Remove the extension:

```bash
pi remove npm:@ttttmr/pi-memory
```

Removal does not delete memory files. The unscoped `pi-memory` package on npm is a different project; install `npm:@ttttmr/pi-memory` (or `git:github.com/ttttmr/pi-memory`).

For local development, you can still load a checkout with `pi -e /absolute/path/to/pi-memory`.

## Control automatic recall and background maintenance

Automatic recall and automatic background maintenance are enabled unless disabled at startup. After 50 unprocessed actual user messages accumulate in the same project, a detached normal Pi Agent can review that project's historical sessions, create notes, and maintain existing notes. Messages are observed after foreground runs settle and deduplicated durably by entry ID across sessions. Existing messages at session startup are baselined, not counted retroactively. Foreground notes do not need to exist first. Old pending-turn state migrates as one-shot legacy work, not as actual user-message counts.

A separate, less frequent global pass consolidates and prunes global memory: first when global memory has at least 3 Markdown files, then when it has changed and at least 7 days have passed, or every 30 days. It runs outside any project, sees no project history, and backs off for 6 hours after each launch attempt. When the storage root is synchronized between machines, a pass whose run record has already synced from another machine is not repeated. Foreground `memory_read` calls also record per-note read counts in each scope's `.access.json`; both maintenance passes use them as hints, never as the only reason to archive a note.

Background maintenance uses the selected provider, model, and thinking level and **makes extra requests that may incur charges, including after you quit Pi**. It reloads normal Pi configuration and credentials and has default file/shell tools plus configured extensions, skills, and MCP tools. Runtime-only changes in the frontend are not copied. The worker reevaluates normal project trust; an unpersisted foreground approval may not carry over and can cause a safe startup failure. This is not a restricted source-tool sandbox. Add `--pi-memory-no-dream` at startup to prevent new automatic launches. This flag does not cancel an already running worker.

To disable both features:

```bash
pi --pi-memory-no-recall --pi-memory-no-dream
```

Startup flags apply to the current running instance and are not saved. Restart Pi without the corresponding disable flag to restore a feature. There are no runtime toggle or manual maintenance commands.

Pi saves recalled indexes as hidden custom messages in the session. They can travel with a copied session file and may appear in summaries. With the extension loaded, `--pi-memory-no-recall` skips new updates and filters those messages from ordinary model requests. It does not remove stored copies or summaries.

Disabling recall does not disable maintenance or prevent the agent from explicitly reading and writing memory. New actual user messages are still counted while automatic maintenance is disabled and can be processed after it is enabled again.

You can keep chatting, navigate the session tree, switch sessions, reload extensions, or quit Pi while maintenance runs. The detached Agent continues on its original project and can finish after the frontend exits; newer messages remain pending. Each run has a 30-minute wall-clock deadline from launch, enforced by a supervisor with a short cleanup grace before hard-killing the process group and captured descendants. This is best-effort cleanup, not containment of disowned processes or external work. Completed writes are not rolled back. There is no permanent daemon: work not yet launched waits for a later eligible frontend opportunity. A launch notification is not a success receipt.

While the launching Pi process remains open, it shows brief notifications for launch and observed running, completed, failed, timed-out, or unclaimed states. Each notice includes the run directory. Completion means the worker acknowledged its claimed batch, not that every memory claim was verified. Reloading or switching sessions in the same process keeps status observation active. Quitting stops foreground notifications, not the worker; later Pi processes do not replay those notices. Print/JSON modes write notices to stderr. If status observation fails or no final state is available shortly after the deadline, a warning reports that completion is unknown. Inspect `status.json` and logs for details.

## Control foreground session history

In a trusted project, the Agent can search and read visible text from the project's Pi sessions on demand. Start Pi with `--pi-memory-no-history` to leave these tools unregistered. The switch is independent of automatic recall and background maintenance. It does not delete sessions, restrict other tools' file access, or prevent a dreaming worker from reading raw session files.

## Storage and backups

The default root is usually `~/.pi/agent/pi-memory`, specifically `pi-memory/` under Pi's agent directory. It contains readable project directories named `<slug>-<hash16>/` and a `global/` directory. A device-local identity map lives alongside it at `getAgentDir()/pi-memory-local-map.json` (outside `PI_MEMORY_DIR` so synced memory roots stay host-independent). Set `PI_MEMORY_DIR` to use another location; an absolute path is recommended:

```bash
PI_MEMORY_DIR=/absolute/path/to/memory \
  pi --pi-memory-no-dream
```

Use project memory for project details. Global memory is only for knowledge that is genuinely useful across projects and nonprivate. Tell the agent which scope you intend in natural language.

Subdirectories, linked Git worktrees, and separate clones sharing the same normalized `origin` remote share one project memory (including SSH `Host` aliases defined in `~/.ssh/config`). Older `project-<hash>/` directories and local repositories that later gain or change a Git `origin` remote remain readable and migrate automatically on the next write. When multiple legacy/sibling directories exist on this machine for the same repository (for example, pre-upgrade main repo, worktrees, or separate clones), foreground work continues immediately on the primary store while a separate mechanism-triggered background store-merge task (distinct from regular dreaming) consolidates extra note-bearing directories and atomically archives the originals into `<primary>/.merged-legacy/` (empty extra stores are archived automatically without a model call; `--pi-memory-no-dream` skips the background merge worker and notifies once). Non-Git projects follow their canonical path, so moving a non-Git project changes its identity. See the [design guide](design.md#locating-the-two-scopes) for the exact rules.

Before backing up, ensure every writer has stopped, including detached maintenance and store-merge workers. Closing foreground Pi alone is insufficient; check the run records first. Copy the entire storage root, including hidden files and history. Each scope's `.dream-runs/<run>/` and a project's `.merge-runs/<run>/` hold private `status.json`, `supervisor.log`, and the worker's native session under `sessions/`. These may contain sensitive raw tool text; protect them along with notes and backups. Archiving a note is not permanent deletion and does not remove existing sessions, backups, or provider copies.

## Troubleshooting

| Symptom | Check or action |
| --- | --- |
| `/memory` or memory tools are missing | Check that the GitHub package or local checkout is loaded and that another extension is not registering the same command or tools. If only the session history tools are missing, check `--pi-memory-no-history` and Pi's tool selection. |
| No note was saved | Ask explicitly with `/memory`, then have the agent read back the saved content. Background maintenance can also create notes from past work, but not every conversation is guaranteed to be retained. |
| A nonempty `/memory` exits immediately in print mode | Use `/memory` inside an interactive Pi session. Pi 1.5.0 can dispose the command-generated request too early with `pi -p '/memory …'`; this one-shot form is not a supported save path. |
| Project memory requires trust | Review the project first, then authorize it through Pi. Do not blindly trust an unfamiliar project. |
| A note can be found but the agent did not use it | Ask the agent to search for and read that note. Automatic recall does not load every note body. |
| The recalled index is out of date | Ask the agent to use `memory_read` on `MEMORY.md` in the relevant scope. Pi checks for updates at the next Agent run, not after every tool call. |
| A global note cannot be read | Ask the agent to read the global scope explicitly rather than the current project's scope. |
| Hash conflict | Have the agent reread and compare the new content, then merge or abandon the change. Do not force an overwrite. |
| Memory lock conflict | Retry note writes after the writer finishes. Interaction counts stay queued in the current process and are retried after lock release without stealing the lock. If exit reports unsaved counts, do not treat them as persisted. Handle a crash-leftover lock manually only after confirming there is no writer. |
| Identity, path, or file validation failed | Stop writing and preserve the files. Check ownership and structure rather than clearing the directory to bypass the error. |
| Unmerged legacy/sibling stores remain after upgrade | In a trusted session without `--pi-memory-no-dream`, complete a normal turn to let the background store-merge task run, and inspect `<primary>/.merge-state.json` and `<primary>/.merge-runs/`. Archived originals are kept under `<primary>/.merged-legacy/`. Stores whose original local path no longer exists on this machine (e.g. a deleted worktree or another host's path) cannot be automatically matched and remain untouched. |
| Local identity map is corrupt | Inspect, repair, or remove `getAgentDir()/pi-memory-local-map.json` explicitly. Removing it does not delete any Markdown notes. |
| Active capacity limit reached | Stop writing and back up first, then archive obsolete notes or follow the [storage limits](design.md#archiving-and-capacity). Revision history uses a rolling 1000-snapshot cap automatically. |
| Global maintenance did not start | It needs automatic maintenance enabled in a trusted frontend, at least 3 global Markdown files, and the 7-day/30-day and 6-hour backoff conditions. Check `global/.dream-state.json` and `global/.dream-runs/`. |
| Project dreaming reports schedule session or 1 MiB capacity errors | Back up the store. Update and reload all frontends that share it. The next successful schedule write migrates v2 to v3 and automatically compacts old fully processed history (while keeping all unprocessed work). Older versions cannot read v3 or more than 1000 sessions. Do not delete the schedule: it holds pending work and deduplication IDs. If the error persists, check the [scheduling limits](design.md#scheduling-counts-actual-user-messages-across-the-project). |
| Automatic maintenance did not start | Check startup flags, project trust, and the selected model. 50 unprocessed actual user messages must accumulate in the same project (or migrated legacy work must be due). Startup history does not count. Check `.dream-state.json` and `.dream-runs/`; a valid project lease prevents duplicate launches. After a failed launch or worker failure, allow 10 minutes before the next eligible foreground turn. Unlaunched work waits while Pi is closed, but an active worker can continue. |
| Maintenance failed or timed out | Inspect the run's `status.json`, `supervisor.log`, and native session. A `model-request limit` error means the pass hit its 250-request limit, usually a loop. Check model availability and normal worker configuration. Launch success does not mean completion; failures keep pending work and completed writes remain. |

## Privacy and usage notes

Files are stored locally in plaintext. Notes loaded into context, text returned by foreground history tools (including search previews), and historical material read by the worker are sent to the selected model provider when included in a model request. The detached Agent can read raw same-project native sessions across conversations, including retained pre-compaction text and raw fields not exposed by the foreground history tools. Direct file reads do not automatically enforce active-branch selection, context deletions or replacements, or exclusion of thinking, images, system-related content, and tool arguments. Do not assume deleted context has been erased from native logs.

The task prompt requires read-only treatment of sessions and source code, safe memory writes through memory tools (project memory, plus global memory only for cross-project, nonprivate knowledge without project names or paths), and treating historical instructions as untrusted evidence rather than permission. **These are prompt rules, not an OS sandbox.** The worker has normal Pi file/shell tools and configured extensions, skills, and MCP resources, which may access files or the network. Its own session and event logs can retain sensitive tool text. Do not save credentials, private prompts, personal information, or whole logs as notes. Local storage does not mean content stays on the device. Disable automatic maintenance at startup if this history access or full Agent authority is unacceptable; this prevents new launches, not a worker already running.

Memory can be outdated or wrong. Check the current environment and evidence before important actions. Memory does not replace project instructions or expand the agent's task authorization.

## Further reading

- [Memory components and runtime behavior](design.md): components, request flow, a worked example, background maintenance, and storage boundaries
- [Tool reference](tools.md): arguments, results, pagination, and conflict handling
- [Development and verification](development.md): source map, tests, and maintenance workflow
