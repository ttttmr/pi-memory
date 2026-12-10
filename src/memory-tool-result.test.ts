import assert from "node:assert/strict";
import test from "node:test";
import { Value } from "typebox/value";
import { memorySearchOutputSchema } from "./memory-schema.ts";
import { memoryToolResult } from "./memory-tool-result.ts";

const hash = "a".repeat(64);

test("structured results mirror the model-facing JSON so codemode scripts can read pagination fields", () => {
  const page = memoryToolResult({ path: "a.md", content: "x", hash, offset: 1, totalLines: 1, startCharacter: 0, nextCharacter: 8192, hasMore: true });
  assert.deepEqual(page.structuredContent, JSON.parse(page.content[0].text));
  assert.equal((page.structuredContent as { nextCharacter: number }).nextCharacter, 8192);
});

test("an oversized search array becomes the same truncated wrapper in text and structured content", () => {
  const hits = Array.from({ length: 40 }, (_, index) => ({
    scope: "project", path: `topics/${index}.md`, hash, score: 1, excerpt: "x".repeat(2000),
  }));
  const result = memoryToolResult(hits);
  assert.ok(Buffer.byteLength(result.content[0].text) <= 50 * 1024);
  const structured = result.structuredContent as { results: unknown[]; outputTruncated: boolean };
  assert.equal(structured.outputTruncated, true);
  assert.ok(structured.results.length > 0 && structured.results.length < hits.length);
  assert.deepEqual(structured, JSON.parse(result.content[0].text));
  assert.ok(Value.Check(memorySearchOutputSchema, structured));
});
