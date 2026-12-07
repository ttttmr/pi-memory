import type { KeybindingHints, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";

// TUI renderers for the memory tools. They read the JSON text returned to the model, so sessions recorded
// before renderers existed display the same way, and never put note bodies into tool details.

type RenderResult = { content: readonly { type: string; text?: string }[] };
/** The subset of Pi's tool render context these renderers use. */
type RenderContext = Pick<KeybindingHints, "keyHint"> & {
  args: unknown; lastComponent: Component | undefined; isError: boolean; expanded: boolean;
};
type JsonRecord = Record<string, unknown>;

const COLLAPSED_PREVIEW_LINES = 6;
const COLLAPSED_LIST_ITEMS = 5;
const COLLAPSED_LINE_CHARS = 160;

function textComponent(context: RenderContext, text: string): Component {
  const previous = context.lastComponent;
  if (previous instanceof Text) {
    previous.setText(text);
    return previous;
  }
  return new Text(text, 0, 0);
}

// Note bodies, session history and errors are untrusted text, and JSON escapes such as \u001b decode to raw
// control characters. Drop terminal escape sequences and other controls (keeping newlines and tabs) before display.
const TERMINAL_ESCAPE_SEQUENCES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]/g;
const CONTROL_CHARACTERS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

export function sanitizeDisplayText(text: string): string {
  return text.replace(TERMINAL_ESCAPE_SEQUENCES, "").replace(CONTROL_CHARACTERS, "");
}

function sanitizeValue<T>(value: T): T {
  if (typeof value === "string") return sanitizeDisplayText(value) as T;
  if (Array.isArray(value)) return value.map(sanitizeValue) as T;
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeValue(item)])) as T;
  return value;
}

function resultText(result: RenderResult): string {
  return sanitizeDisplayText(result.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n"));
}

function parseResult(result: RenderResult): unknown {
  try {
    return sanitizeValue(JSON.parse(resultText(result)));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: JsonRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

function singleLine(text: string, maxChars = COLLAPSED_LINE_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join("")}…` : flat;
}

function shortHash(hash: unknown): string {
  return typeof hash === "string" && hash ? hash.slice(0, 8) : "";
}

function shortTimestamp(timestamp: unknown): string {
  if (typeof timestamp !== "string") return "";
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(timestamp);
  return match ? `${match[1]} ${match[2]}` : timestamp;
}

function lineCount(text: string): number {
  return text === "" ? 0 : text.replace(/\n$/, "").split("\n").length;
}

function header(theme: Theme, toolName: string): string {
  return theme.fg("toolTitle", theme.bold(toolName));
}

function scopeSuffix(theme: Theme, scope: unknown, defaultScope = "project"): string {
  return typeof scope === "string" && scope !== defaultScope ? theme.fg("warning", ` [${scope}]`) : "";
}

function quoted(theme: Theme, text: string): string {
  return theme.fg("accent", `"${singleLine(text, 80)}"`);
}

function expandHint(theme: Theme, context: RenderContext, hidden: number, unit: string): string {
  return `\n${theme.fg("muted", `… ${plural(hidden, unit)} more (`)}${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

/** Plain body preview: a few lines while collapsed, the whole body when expanded. */
function bodyPreview(theme: Theme, context: RenderContext, body: string, expanded: boolean): string {
  if (!body) return "";
  const lines = body.replace(/\r/g, "").replace(/\t/g, "   ").replace(/\n$/, "").split("\n");
  const shown = expanded ? lines : lines.slice(0, COLLAPSED_PREVIEW_LINES);
  let text = shown.map((line) => `\n${theme.fg("toolOutput", line)}`).join("");
  if (shown.length < lines.length) text += expandHint(theme, context, lines.length - shown.length, "line");
  return text;
}

function renderError(theme: Theme, context: RenderContext, result: RenderResult, expanded: boolean): Component {
  const lines = resultText(result).trim().split("\n");
  const shown = expanded ? lines : lines.slice(0, 3);
  let text = shown.map((line, index) => theme.fg("error", index === 0 ? `✗ ${line}` : line)).join("\n");
  if (shown.length < lines.length) text += expandHint(theme, context, lines.length - shown.length, "line");
  return textComponent(context, text);
}

/** Unknown shapes, such as results from a newer or older extension version, fall back to their raw text. */
function renderRaw(theme: Theme, context: RenderContext, result: RenderResult, expanded: boolean): Component {
  return textComponent(context, bodyPreview(theme, context, resultText(result), expanded).replace(/^\n/, ""));
}

function renderList(
  theme: Theme, context: RenderContext, expanded: boolean, summary: string, items: string[], unit: string,
): Component {
  const shown = expanded ? items : items.slice(0, COLLAPSED_LIST_ITEMS);
  let text = summary + shown.map((item) => `\n${item}`).join("");
  if (shown.length < items.length) text += expandHint(theme, context, items.length - shown.length, unit);
  return textComponent(context, text);
}

export interface MemorySearchRenderArgs { query?: string; scope?: string; limit?: number }

export function renderMemorySearchCall(rawArgs: MemorySearchRenderArgs, theme: Theme, context: RenderContext): Component {
  const args = sanitizeValue(rawArgs);
  const query = args?.query?.trim();
  let text = `${header(theme, "memory_search")} ${query ? quoted(theme, query) : theme.fg("muted", "list notes")}`;
  text += scopeSuffix(theme, args?.scope, "all");
  if (args?.limit !== undefined) text += theme.fg("dim", ` limit ${args.limit}`);
  return textComponent(context, text);
}

export function renderMemorySearchResult(
  result: RenderResult, { expanded }: ToolRenderResultOptions, theme: Theme, context: RenderContext,
): Component {
  if (context.isError) return renderError(theme, context, result, expanded);
  const value = parseResult(result);
  const hits = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.results) ? value.results : undefined;
  if (!hits) return renderRaw(theme, context, result, expanded);
  if (!hits.length) return textComponent(context, theme.fg("muted", "No matching notes"));
  const truncated = isRecord(value) && value.outputTruncated === true;
  const summary = theme.fg("success", plural(hits.length, "note")) + (truncated ? theme.fg("warning", " (output truncated)") : "");
  const items = hits.filter(isRecord).map((hit) => {
    let line = `  ${theme.fg("accent", stringField(hit, "path") ?? "?")}${scopeSuffix(theme, hit.scope)}`;
    const excerpt = stringField(hit, "excerpt");
    if (excerpt) {
      line += expanded ?
        excerpt.split("\n").map((excerptLine) => `\n    ${theme.fg("dim", excerptLine)}`).join("") :
        `\n    ${theme.fg("dim", singleLine(excerpt))}`;
    }
    return line;
  });
  return renderList(theme, context, expanded, summary, items, "note");
}

export interface MemoryReadRenderArgs { path?: string; scope?: string; offset?: number; limit?: number; startCharacter?: number }

export function renderMemoryReadCall(rawArgs: MemoryReadRenderArgs, theme: Theme, context: RenderContext): Component {
  const args = sanitizeValue(rawArgs);
  let text = `${header(theme, "memory_read")} ${theme.fg("accent", args?.path || "MEMORY.md")}`;
  if (args?.offset !== undefined || args?.limit !== undefined) {
    const start = args.offset ?? 1;
    text += theme.fg("warning", args.limit !== undefined ? `:${start}-${start + args.limit - 1}` : `:${start}`);
  }
  if (args?.startCharacter) text += theme.fg("dim", ` from char ${args.startCharacter}`);
  text += scopeSuffix(theme, args?.scope);
  return textComponent(context, text);
}

export function renderMemoryReadResult(
  result: RenderResult, { expanded }: ToolRenderResultOptions, theme: Theme, context: RenderContext,
): Component {
  if (context.isError) return renderError(theme, context, result, expanded);
  const value = parseResult(result);
  if (!isRecord(value)) return renderRaw(theme, context, result, expanded);
  if (value.exists === false) return textComponent(context, theme.fg("warning", "Note does not exist"));
  const content = stringField(value, "content");
  if (content === undefined) return renderRaw(theme, context, result, expanded);
  const offset = numberField(value, "offset") ?? 1;
  const totalLines = numberField(value, "totalLines");
  const shownLines = lineCount(content);
  const parts = [shownLines && totalLines !== undefined && (offset > 1 || shownLines < totalLines) ?
    `lines ${offset}-${offset + shownLines - 1} of ${totalLines}` : plural(totalLines ?? shownLines, "line")];
  const hash = shortHash(value.hash);
  if (hash) parts.push(`hash ${hash}`);
  let text = theme.fg("success", parts[0]) + theme.fg("dim", parts.slice(1).map((part) => ` · ${part}`).join(""));
  const nextCharacter = numberField(value, "nextCharacter");
  if (nextCharacter !== undefined) text += theme.fg("warning", ` · continues at char ${nextCharacter}`);
  else if (value.hasMore === true) text += theme.fg("warning", " · more lines");
  return textComponent(context, text + bodyPreview(theme, context, content, expanded));
}

export interface MemoryWriteRenderArgs { action?: string; path?: string; content?: string; expectedHash?: string | null; scope?: string }

function writeVerb(args: MemoryWriteRenderArgs | undefined): string {
  if (args?.action === "archive") return "archive";
  // expectedHash is often streamed after the content, so stay neutral until it arrives.
  if (args?.expectedHash === undefined) return "write";
  return args.expectedHash === null ? "create" : "update";
}

export function renderMemoryWriteCall(
  rawArgs: MemoryWriteRenderArgs, theme: Theme, context: RenderContext,
): Component {
  const args = sanitizeValue(rawArgs);
  const verb = writeVerb(args);
  let text = `${header(theme, "memory_write")} ${theme.fg(verb === "archive" ? "warning" : "muted", verb)} ` +
    theme.fg("accent", args?.path || "…") + scopeSuffix(theme, args?.scope);
  const content = verb === "archive" ? "" : args?.content ?? "";
  if (content) text += theme.fg("dim", ` (${plural(lineCount(content), "line")})`);
  if (context.expanded && content) text += bodyPreview(theme, context, content, true);
  return textComponent(context, text);
}

export function renderMemoryWriteResult(
  result: RenderResult, { expanded }: ToolRenderResultOptions, theme: Theme, context: RenderContext,
): Component {
  if (context.isError) return renderError(theme, context, result, expanded);
  const value = parseResult(result);
  if (!isRecord(value) || !stringField(value, "path")) return renderRaw(theme, context, result, expanded);
  const args = context.args as MemoryWriteRenderArgs | undefined;
  const done = value.action === "archive" ? "Archived" : args?.expectedHash === null ? "Created" : "Updated";
  const hash = shortHash(value.hash);
  return textComponent(context, theme.fg("success", `✓ ${done}`) + (hash ? theme.fg("dim", ` · hash ${hash}`) : ""));
}

export interface MemoryHistorySearchRenderArgs { query?: string; sessionId?: string; offset?: number; limit?: number }

export function renderMemoryHistorySearchCall(
  rawArgs: MemoryHistorySearchRenderArgs, theme: Theme, context: RenderContext,
): Component {
  const args = sanitizeValue(rawArgs);
  const query = args?.query?.trim();
  let text = `${header(theme, "memory_history_search")} ${query ? quoted(theme, query) : theme.fg("muted", "…")}`;
  if (args?.sessionId) text += theme.fg("dim", ` session ${args.sessionId.slice(0, 8)}`);
  if (args?.offset) text += theme.fg("dim", ` offset ${args.offset}`);
  if (args?.limit !== undefined) text += theme.fg("dim", ` limit ${args.limit}`);
  return textComponent(context, text);
}

function sourceLabel(theme: Theme, source: JsonRecord): string {
  const parts = [stringField(source, "role"), shortTimestamp(source.timestamp), stringField(source, "sessionId")?.slice(0, 8)]
    .filter((part): part is string => Boolean(part));
  let text = theme.fg("accent", parts.join(" · "));
  if (source.evidence === "context-edited" || source.contextEdited === true) text += theme.fg("warning", " [context-edited]");
  return text;
}

export function renderMemoryHistorySearchResult(
  result: RenderResult, { expanded }: ToolRenderResultOptions, theme: Theme, context: RenderContext,
): Component {
  if (context.isError) return renderError(theme, context, result, expanded);
  const value = parseResult(result);
  const sources = isRecord(value) && Array.isArray(value.sources) ? value.sources.filter(isRecord) : undefined;
  if (!isRecord(value) || !sources) return renderRaw(theme, context, result, expanded);
  let summary = sources.length ? theme.fg("success", plural(sources.length, "source")) : theme.fg("muted", "No matching sources");
  const notes: string[] = [];
  if (value.nextOffset !== null && value.nextOffset !== undefined) notes.push(`more at offset ${String(value.nextOffset)}`);
  if (value.partial === true) notes.push("partial scan");
  if (value.truncated === true || value.outputTruncated === true) notes.push("truncated");
  if (notes.length) summary += theme.fg("warning", ` · ${notes.join(" · ")}`);
  const warnings = Array.isArray(value.warnings) ? value.warnings.filter((warning) => typeof warning === "string") : [];
  for (const warning of warnings) summary += `\n${theme.fg("warning", `! ${expanded ? warning : singleLine(warning)}`)}`;
  const items = sources.map((source) => {
    const preview = stringField(source, "preview") ?? "";
    const body = expanded ?
      preview.split("\n").map((line) => `\n    ${theme.fg("dim", line)}`).join("") :
      `\n    ${theme.fg("dim", singleLine(preview))}`;
    return `  ${sourceLabel(theme, source)}${preview ? body : ""}`;
  });
  return renderList(theme, context, expanded, summary, items, "source");
}

export interface MemoryHistoryReadRenderArgs { id?: string; startCharacter?: number }

export function renderMemoryHistoryReadCall(rawArgs: MemoryHistoryReadRenderArgs, theme: Theme, context: RenderContext): Component {
  const args = sanitizeValue(rawArgs);
  // Source IDs are `<session>:<entry>:<part>`; shorten the session UUID but keep the entry for lookup.
  const [session, ...rest] = (args?.id ?? "").split(":");
  const id = rest.length ? [session.slice(0, 8), ...rest].join(":") : session;
  let text = `${header(theme, "memory_history_read")} ${theme.fg("accent", id || "…")}`;
  if (args?.startCharacter) text += theme.fg("dim", ` from char ${args.startCharacter}`);
  return textComponent(context, text);
}

export function renderMemoryHistoryReadResult(
  result: RenderResult, { expanded }: ToolRenderResultOptions, theme: Theme, context: RenderContext,
): Component {
  if (context.isError) return renderError(theme, context, result, expanded);
  const value = parseResult(result);
  const body = isRecord(value) ? stringField(value, "text") : undefined;
  if (!isRecord(value) || body === undefined) return renderRaw(theme, context, result, expanded);
  let text = `${sourceLabel(theme, value)}${theme.fg("dim", ` · ${plural(Array.from(body).length, "char")}`)}`;
  const nextCharacter = numberField(value, "nextCharacter");
  if (nextCharacter !== undefined) text += theme.fg("warning", ` · continues at char ${nextCharacter}`);
  return textComponent(context, text + bodyPreview(theme, context, body, expanded));
}
