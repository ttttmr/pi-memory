import assert from "node:assert/strict";
import test from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { memoryToolResult } from "./memory-tool-result.ts";
import {
  renderMemoryHistoryReadCall, renderMemoryHistoryReadResult, renderMemoryHistorySearchCall,
  renderMemoryHistorySearchResult, renderMemoryReadCall, renderMemoryReadResult, renderMemorySearchCall,
  renderMemorySearchResult, renderMemoryWriteCall, renderMemoryWriteResult,
} from "./memory-tool-render.ts";

const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const hash = "a".repeat(64);

function context(overrides: { args?: unknown; expanded?: boolean; isError?: boolean; lastComponent?: Component } = {}) {
  return {
    args: overrides.args ?? {}, expanded: overrides.expanded ?? false, isError: overrides.isError ?? false,
    lastComponent: overrides.lastComponent, keyHint: (_id: string, description: string) => `<key> ${description}`,
  };
}

function lines(component: Component): string[] {
  return component.render(200).map((line) => line.trimEnd());
}

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }] };
}

test("memory_search shows the query and a compact note list instead of raw JSON", () => {
  assert.deepEqual(lines(renderMemorySearchCall({ query: "dream  lease", scope: "global", limit: 5 }, plainTheme, context())),
    ["memory_search \"dream lease\" [global] limit 5"]);
  assert.deepEqual(lines(renderMemorySearchCall({}, plainTheme, context())), ["memory_search list notes"]);

  const hits = Array.from({ length: 7 }, (_, index) => ({
    scope: index === 0 ? "global" : "project", path: `topics/note-${index}.md`, hash, score: 1, excerpt: `# Note ${index}\nbody`,
  }));
  const collapsed = lines(renderMemorySearchResult(memoryToolResult(hits), { expanded: false, isPartial: false }, plainTheme, context()));
  assert.equal(collapsed[0], "7 notes");
  assert.equal(collapsed[1], "  topics/note-0.md [global]");
  assert.equal(collapsed[2], "    # Note 0 body");
  assert.equal(collapsed.length, 12);
  assert.equal(collapsed.at(-1), "… 2 notes more (<key> to expand)");
  assert.ok(!collapsed.join("\n").includes(hash), "hashes stay in the model-facing JSON");

  const expanded = lines(renderMemorySearchResult(memoryToolResult(hits), { expanded: true, isPartial: false }, plainTheme, context()));
  assert.ok(expanded.includes("  topics/note-6.md"));
  assert.ok(expanded.includes("    body"));

  const truncated = memoryToolResult({ results: hits.slice(0, 1), outputTruncated: true });
  assert.equal(lines(renderMemorySearchResult(truncated, { expanded: false, isPartial: false }, plainTheme, context()))[0],
    "1 note (output truncated)");
  assert.deepEqual(lines(renderMemorySearchResult(memoryToolResult([]), { expanded: false, isPartial: false }, plainTheme, context())),
    ["No matching notes"]);
});

test("memory_read shows the path, page range and a short body preview", () => {
  assert.deepEqual(lines(renderMemoryReadCall({ path: "topics/a.md", scope: "global", offset: 10, limit: 5, startCharacter: 42 }, plainTheme, context())),
    ["memory_read topics/a.md:10-14 from char 42 [global]"]);
  assert.deepEqual(lines(renderMemoryReadCall({}, plainTheme, context())), ["memory_read MEMORY.md"]);

  const content = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join("\n");
  const page = memoryToolResult({ path: "topics/a.md", content, hash, offset: 1, totalLines: 9, startCharacter: 0, nextCharacter: null, hasMore: false });
  const collapsed = lines(renderMemoryReadResult(page, { expanded: false, isPartial: false }, plainTheme, context()));
  assert.deepEqual(collapsed, ["9 lines · hash aaaaaaaa", "line 1", "line 2", "line 3", "line 4", "line 5", "line 6",
    "… 3 lines more (<key> to expand)"]);
  const expanded = lines(renderMemoryReadResult(page, { expanded: true, isPartial: false }, plainTheme, context()));
  assert.equal(expanded.length, 10);
  assert.equal(expanded.at(-1), "line 9");

  const partial = memoryToolResult({ path: "topics/a.md", content: "a\nb", hash, offset: 4, totalLines: 20, startCharacter: 0, nextCharacter: 3, hasMore: true });
  assert.equal(lines(renderMemoryReadResult(partial, { expanded: false, isPartial: false }, plainTheme, context()))[0],
    "lines 4-5 of 20 · hash aaaaaaaa · continues at char 3");
  const missing = memoryToolResult({ path: "topics/none.md", exists: false, hash: null });
  assert.deepEqual(lines(renderMemoryReadResult(missing, { expanded: false, isPartial: false }, plainTheme, context())), ["Note does not exist"]);
});

test("memory_write summarizes the change and shows the written Markdown only when expanded", () => {
  const args = { path: "topics/new.md", content: "# Title\n\nBody\n", expectedHash: null };
  assert.deepEqual(lines(renderMemoryWriteCall(args, plainTheme, context({ args }))), ["memory_write create topics/new.md (3 lines)"]);
  assert.deepEqual(lines(renderMemoryWriteCall(args, plainTheme, context({ args, expanded: true }))),
    ["memory_write create topics/new.md (3 lines)", "# Title", "", "Body"]);
  const update = { ...args, expectedHash: hash, scope: "global" as const };
  assert.deepEqual(lines(renderMemoryWriteCall(update, plainTheme, context({ args: update }))),
    ["memory_write update topics/new.md [global] (3 lines)"]);
  const archive = { action: "archive" as const, path: "topics/old.md", expectedHash: hash };
  assert.deepEqual(lines(renderMemoryWriteCall(archive, plainTheme, context({ args: archive }))), ["memory_write archive topics/old.md"]);
  // Arguments may still be streaming when the call row first renders.
  assert.deepEqual(lines(renderMemoryWriteCall({ path: "topics/new.md", content: "# T" }, plainTheme, context())),
    ["memory_write write topics/new.md (1 line)"]);
  assert.deepEqual(lines(renderMemoryWriteCall({}, plainTheme, context())), ["memory_write write …"]);

  const receipt = memoryToolResult({ scope: "project", action: "upsert", path: "topics/new.md", hash, sourceHint: "Current source session x" });
  assert.deepEqual(lines(renderMemoryWriteResult(receipt, { expanded: false, isPartial: false }, plainTheme, context({ args }))),
    ["✓ Created · hash aaaaaaaa"]);
  assert.deepEqual(lines(renderMemoryWriteResult(receipt, { expanded: false, isPartial: false }, plainTheme, context({ args: update }))),
    ["✓ Updated · hash aaaaaaaa"]);
  const archived = memoryToolResult({ scope: "project", action: "archive", path: "topics/old.md", hash });
  assert.deepEqual(lines(renderMemoryWriteResult(archived, { expanded: false, isPartial: false }, plainTheme, context({ args: archive }))),
    ["✓ Archived · hash aaaaaaaa"]);
});

test("history tools show source labels, paging and warnings compactly", () => {
  const session = "01234567-89ab-cdef-0123-456789abcdef";
  assert.deepEqual(lines(renderMemoryHistorySearchCall({ query: "lease", sessionId: session, offset: 30 }, plainTheme, context())),
    ["memory_history_search \"lease\" session 01234567 offset 30"]);
  assert.deepEqual(lines(renderMemoryHistoryReadCall({ id: `${session}:entry1:0`, startCharacter: 100 }, plainTheme, context())),
    ["memory_history_read 01234567:entry1:0 from char 100"]);

  const source = { id: `${session}:entry1:0`, sessionId: session, entryId: "entry1", role: "user", timestamp: "2026-12-01T08:30:15.000Z",
    hash, contextEdited: false, evidence: "original", duplicateKey: hash };
  const page = memoryToolResult({ sources: [{ ...source, preview: "first line\nsecond line" }, { ...source, evidence: "context-edited", contextEdited: true, preview: "" }],
    nextOffset: 64, partial: true, warnings: ["Skipped unreadable session file"] });
  assert.deepEqual(lines(renderMemoryHistorySearchResult(page, { expanded: false, isPartial: false }, plainTheme, context())), [
    "2 sources · more at offset 64 · partial scan",
    "! Skipped unreadable session file",
    "  user · 2026-12-01 08:30 · 01234567",
    "    first line second line",
    "  user · 2026-12-01 08:30 · 01234567 [context-edited]",
  ]);
  const empty = memoryToolResult({ sources: [], nextOffset: null });
  assert.deepEqual(lines(renderMemoryHistorySearchResult(empty, { expanded: false, isPartial: false }, plainTheme, context())), ["No matching sources"]);

  const read = memoryToolResult({ ...source, text: "hello\nworld", startCharacter: 0, nextCharacter: 11 });
  assert.deepEqual(lines(renderMemoryHistoryReadResult(read, { expanded: false, isPartial: false }, plainTheme, context())),
    ["user · 2026-12-01 08:30 · 01234567 · 11 chars · continues at char 11", "hello", "world"]);
});

test("terminal escape sequences and control characters in notes, history and errors are not emitted", () => {
  const hostile = "safe\u001b[31mred\u001b[0m\u001b]52;c;aGk=\u0007 \u001b]8;;https://x\u001b\\link\u001b]8;;\u001b\\\r\u0000end\u009b";
  const outputs = [
    renderMemoryReadResult(memoryToolResult({ path: "a.md", content: hostile, hash, offset: 1, totalLines: 1, nextCharacter: null, hasMore: false }),
      { expanded: true, isPartial: false }, plainTheme, context()),
    renderMemorySearchResult(memoryToolResult([{ scope: "project", path: `x${hostile}.md`, hash, score: 1, excerpt: hostile }]),
      { expanded: false, isPartial: false }, plainTheme, context()),
    renderMemoryHistorySearchResult(memoryToolResult({ sources: [{ role: "user", preview: hostile }], nextOffset: null, warnings: [hostile] }),
      { expanded: true, isPartial: false }, plainTheme, context()),
    renderMemoryWriteResult(errorResult(hostile), { expanded: true, isPartial: false }, plainTheme, context({ isError: true })),
    renderMemoryReadResult(errorResult(hostile), { expanded: true, isPartial: false }, plainTheme, context()),
    renderMemoryWriteCall({ path: "a.md", content: hostile, expectedHash: null }, plainTheme, context({ expanded: true })),
    renderMemorySearchCall({ query: hostile }, plainTheme, context()),
  ];
  for (const output of outputs) {
    const text = lines(output).join("\n");
    assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/, text);
    assert.match(text, /safered linkend/);
  }
});

test("errors, unknown result shapes and component reuse are handled", () => {
  const error = errorResult("Memory write conflict: expected hash does not match\nsecond\nthird\nfourth");
  assert.deepEqual(lines(renderMemoryWriteResult(error, { expanded: false, isPartial: false }, plainTheme, context({ isError: true }))), [
    "✗ Memory write conflict: expected hash does not match", "second", "third", "… 1 line more (<key> to expand)",
  ]);
  assert.deepEqual(lines(renderMemoryReadResult(errorResult("not json"), { expanded: false, isPartial: false }, plainTheme, context())), ["not json"]);
  assert.deepEqual(lines(renderMemorySearchResult(memoryToolResult({ other: true }), { expanded: false, isPartial: false }, plainTheme, context())),
    ["{", "  \"other\": true", "}"]);

  const previous = new Text("old", 0, 0);
  const reused = renderMemoryReadCall({ path: "MEMORY.md" }, plainTheme, context({ lastComponent: previous }));
  assert.equal(reused, previous);
  assert.deepEqual(lines(reused), ["memory_read MEMORY.md"]);
});
