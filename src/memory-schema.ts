import { Type, type Static } from "typebox";

/** Project memory is isolated; global memory is explicitly shared across projects. */
export type MemoryScope = "project" | "global";

/** Markdown writes require an exact previous content hash, or null for create-only writes. */
export const memoryWriteSchema = Type.Object({
  action: Type.Optional(Type.Enum(["upsert", "archive"])),
  path: Type.String({ minLength: 1, maxLength: 240, description: "Relative Markdown path, such as MEMORY.md or topics/testing.md. No hidden components or traversal." }),
  content: Type.Optional(Type.String({ maxLength: 65536, description: "Complete Markdown content for upsert; omit or pass an empty string for archive. At most 64 KiB UTF-8. MEMORY.md is limited to 8 KiB and 200 lines." })),
  expectedHash: Type.Union([Type.String({ pattern: "^[a-f0-9]{64}$" }), Type.Null()]),
  scope: Type.Optional(Type.Enum(["project", "global"])),
}, { additionalProperties: false });

/** Memory write tool input uses complete Markdown for upsert; archive accepts omitted or empty content. */
export type MemoryWriteInput = Static<typeof memoryWriteSchema>;

// Output schemas describe the `structuredContent` that codemode scripts receive instead of JSON text.
// Property descriptions are omitted so codemode renders each type compactly; objects stay open to
// extra fields because results spread store and source metadata.
const memorySearchHitSchema = Type.Object({
  scope: Type.Enum(["project", "global"]), path: Type.String(), hash: Type.String(), score: Type.Number(), excerpt: Type.String(),
});

/** memory_search: a hit array, or a wrapper when the array was cut to fit the output budget. */
export const memorySearchOutputSchema = Type.Union([
  Type.Array(memorySearchHitSchema),
  Type.Object({ results: Type.Array(memorySearchHitSchema), outputTruncated: Type.Literal(true), hint: Type.String() }),
]);

/** memory_read: one page of an existing note, or a missing-note receipt. */
export const memoryReadOutputSchema = Type.Union([
  Type.Object({
    path: Type.String(), content: Type.String(), hash: Type.String(), offset: Type.Number(), totalLines: Type.Number(),
    startCharacter: Type.Number(), nextCharacter: Type.Union([Type.Number(), Type.Null()]), hasMore: Type.Boolean(),
  }),
  Type.Object({ path: Type.String(), exists: Type.Literal(false), hash: Type.Null() }),
]);

/** memory_write: a receipt without the written content. */
export const memoryWriteOutputSchema = Type.Object({
  scope: Type.Enum(["project", "global"]), action: Type.Enum(["upsert", "archive"]), path: Type.String(), hash: Type.String(), sourceHint: Type.String(),
});

const memorySourceMetadataSchema = {
  id: Type.String(), sessionId: Type.String(), entryId: Type.String(), role: Type.String(), timestamp: Type.String(),
  hash: Type.String(), evidence: Type.Enum(["original", "context-edited"]), contextEdited: Type.Boolean(),
};

/** memory_history_search: a page of source previews with an opaque scan cursor. */
export const memoryHistorySearchOutputSchema = Type.Object({
  sources: Type.Array(Type.Object({ ...memorySourceMetadataSchema, preview: Type.String() })),
  nextOffset: Type.Union([Type.Number(), Type.Null()]),
  partial: Type.Optional(Type.Boolean()), truncated: Type.Optional(Type.Boolean()), warnings: Type.Optional(Type.Array(Type.String())),
});

/** memory_history_read: one page of a source's visible text. */
export const memoryHistoryReadOutputSchema = Type.Object({
  ...memorySourceMetadataSchema, text: Type.String(), startCharacter: Type.Number(), nextCharacter: Type.Union([Type.Number(), Type.Null()]),
});
