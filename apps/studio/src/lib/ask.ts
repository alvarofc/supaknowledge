// Shared by the Ask page (browser) and its server route: the stream protocol, the limits, and which concepts an
// answer used. Pure functions only; no imports, so tests and both bundles can use it.

/** One message of the conversation as the browser keeps it and sends it back with each question. */
export interface AskMessage {
  role: "user" | "assistant";
  content: string;
}

/** A tool call the agent made over MCP, with the text the MCP server returned. */
export interface AskToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  output: string;
  isError: boolean;
}

export type ConceptUse = "read" | "loaded" | "found";

/** A concept an answer used: read or loaded in full, or only seen in search results. */
export interface UsedConcept {
  path: string;
  title: string | null;
  use: ConceptUse;
}

/** Whether the turn was recorded as a trace for the curator, and why not when it was not. */
export type AskTraceState =
  | { status: "recorded"; traceId: string }
  | { status: "off" }
  | { status: "failed"; message: string }
  | { status: "skipped"; message: string };

/** Newline-delimited JSON events the /api/ask route streams back for one question. */
export type AskEvent =
  | { type: "text"; delta: string }
  | { type: "tool-call"; call: Omit<AskToolCall, "output" | "isError"> }
  | { type: "tool-result"; call: AskToolCall }
  | { type: "done"; concepts: UsedConcept[]; trace: AskTraceState }
  | { type: "error"; message: string; trace?: AskTraceState };

/** Flag kinds the "Flag this answer" form offers, most likely first (flag_knowledge's `kind`). */
export const ASK_FLAG_KINDS = ["incorrect", "missing", "outdated", "unclear", "conflicting"] as const;
export type AskFlagKind = (typeof ASK_FLAG_KINDS)[number];

/** The error text of a run the person stopped. */
export const STOPPED = "Stopped.";

export const ASK_LIMITS = {
  /** characters in one question */
  questionMax: 4000,
  /** earlier messages sent back to the model (the oldest are dropped) */
  historyMessages: 20,
  /** characters of one earlier message sent back to the model */
  historyMessageMax: 8000,
  /** model steps (tool calls plus the answer) per question */
  maxSteps: 8,
  /** characters of the note on a flag */
  noteMax: 4000,
} as const;

/** External id of the trace that records one Ask conversation (the traces function appends on the same id). */
export function askTraceExternalId(conversationId: string): string {
  return `studio-ask:${conversationId}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

/** Validate the conversation the browser sent: alternating text messages that end with the new question. */
export function validateConversation(input: unknown): { ok: true; messages: AskMessage[] } | { ok: false; message: string } {
  if (!Array.isArray(input) || input.length === 0) return { ok: false, message: "Send at least one question." };
  const messages: AskMessage[] = [];
  for (const m of input) {
    if (!m || typeof m !== "object") return { ok: false, message: "Each message needs a role and text." };
    const { role, content } = m as Record<string, unknown>;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") return { ok: false, message: "Each message needs a role and text." };
    messages.push({ role, content });
  }
  const last = messages[messages.length - 1];
  if (last.role !== "user" || !last.content.trim()) return { ok: false, message: "The last message must be your question." };
  if (last.content.length > ASK_LIMITS.questionMax) {
    return { ok: false, message: `Questions can be at most ${ASK_LIMITS.questionMax.toLocaleString("en-US")} characters.` };
  }
  return { ok: true, messages };
}

/** What the model sees of the conversation: the latest messages, each clipped, starting with a question. */
export function modelHistory(messages: AskMessage[]): AskMessage[] {
  const recent = messages.slice(-ASK_LIMITS.historyMessages).filter((m) => m.content.trim());
  while (recent.length && recent[0].role !== "user") recent.shift();
  return recent.map((m) => ({
    role: m.role,
    content: m.content.length > ASK_LIMITS.historyMessageMax ? `${m.content.slice(0, ASK_LIMITS.historyMessageMax)}\n…[truncated]` : m.content,
  }));
}

/** Concept path as the MCP server normalizes it ("/a/b.md" and "./a/b" are "a/b"; a skill's SKILL.md is the skill). */
export function normalizePath(p: unknown): string | null {
  if (typeof p !== "string") return null;
  const n = p
    .trim()
    .replace(/^\.?\/+/, "")
    .replace(/\/SKILL\.md$/i, "")
    .replace(/\.md$/i, "")
    .replace(/\/SKILL$/i, "")
    .replace(/\/+$/, "");
  return n ? n : null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const RANK: Record<ConceptUse, number> = { read: 0, loaded: 0, found: 1 };

/**
 * The concepts an answer used, from the MCP tool calls the agent made: concepts it read (read_concept) or loaded
 * (load_skill) first, then concepts that only came up in search results. Failed calls count for nothing.
 */
export function usedConcepts(calls: readonly AskToolCall[]): UsedConcept[] {
  const byPath = new Map<string, UsedConcept>();
  const add = (path: string | null, title: string | null, use: ConceptUse) => {
    if (!path) return;
    const prev = byPath.get(path);
    if (!prev) byPath.set(path, { path, title, use });
    else if (RANK[use] < RANK[prev.use]) byPath.set(path, { path, title: title ?? prev.title, use });
    else if (!prev.title && title) prev.title = title;
  };
  for (const c of calls) {
    if (c.isError) continue;
    if (c.name === "search_knowledge") {
      const results = (parseJson(c.output) as { results?: unknown } | null)?.results;
      if (!Array.isArray(results)) continue;
      for (const r of results) {
        if (r && typeof r === "object") {
          const o = r as Record<string, unknown>;
          add(normalizePath(o.path), typeof o.title === "string" ? o.title : null, "found");
        }
      }
    } else if (c.name === "read_concept") {
      // "# Title" on the first line, "path: <path>" in the metadata block
      const title = /^# (.+)$/m.exec(c.output)?.[1]?.trim() ?? null;
      const path = /^path: (\S+)/m.exec(c.output)?.[1] ?? c.input.path;
      add(normalizePath(path), title, "read");
    } else if (c.name === "load_skill") {
      // "path: skills/<name> | revision: 3" in the header
      add(normalizePath(/^path: ([^\s|]+)/m.exec(c.output)?.[1] ?? null), null, "loaded");
    }
  }
  return [...byPath.values()].sort((a, b) => RANK[a.use] - RANK[b.use]);
}

/** A written concept path without the leading "./" or "/" and trailing "/", no suffix stripped. */
export function cleanPath(p: unknown): string | null {
  if (typeof p !== "string") return null;
  const n = p.trim().replace(/^\.?\/+/, "").replace(/\/+$/, "");
  return n ? n : null;
}

/** Every string `path` field anywhere in a JSON value, as written. */
function jsonRawPaths(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 6 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const v of value) jsonRawPaths(v, out, depth + 1);
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "path") {
      const p = cleanPath(v);
      if (p) out.add(p);
    } else jsonRawPaths(v, out, depth + 1);
  }
}

/**
 * Every concept whose content reached the model, for the trace's audience, as written (not normalized: a written
 * path may name a concept whose own path ends in "skill" or ".md", see matchExposedPaths). It covers concepts read,
 * loaded or found; the concepts read_concept listed as backlinks ("Referenced by:" with their titles); and every
 * concept path in any other JSON tool result: list_skills (titles and descriptions of skills that were never
 * loaded), and tools added to the MCP server later. Over-collecting only narrows the trace, so ambiguous output
 * counts every candidate: each "path:" line, the path the call asked for, and only the last "Referenced by:" part
 * (the real one comes after the body, which may contain the same words).
 */
export function exposedConceptPaths(calls: readonly AskToolCall[]): string[] {
  const paths = new Set<string>();
  const add = (p: unknown) => {
    const c = cleanPath(p);
    if (c) paths.add(c);
  };
  for (const c of calls) {
    if (c.isError || c.name === "flag_knowledge") continue;
    jsonRawPaths(parseJson(c.output), paths);
    if (c.name === "read_concept" || c.name === "load_skill") {
      add((c.input as { path?: unknown } | null)?.path);
      for (const m of c.output.matchAll(/^path: ([^\s|]+)/gm)) add(m[1]);
    }
    if (c.name !== "read_concept") continue;
    // read_concept joins its parts with blank lines: "Referenced by:", then one "- <path> (<title>)" part each
    const at = c.output.lastIndexOf("\nReferenced by:");
    if (at < 0) continue;
    for (const line of c.output.slice(at + 1).split("\n").slice(1)) {
      if (!line.trim()) continue;
      const m = /^- (\S+) \(/.exec(line);
      if (!m) break;
      add(m[1]);
    }
  }
  return [...paths];
}

/** The concept paths to look up for exposed paths: each as written and normalized. */
export function exposedLookupPaths(exposed: readonly string[]): string[] {
  return [...new Set(exposed.flatMap((p) => [p, normalizePath(p)]).filter((p): p is string => !!p))];
}

/**
 * The audiences of the concepts behind exposed paths: the exact path first, then the normalized one (a written
 * "skills/x/SKILL.md" is the skill "skills/x"). A path that matches no concept is `unmatched`, and the turn is then
 * not recorded: its audience cannot be known (fail closed).
 */
export function matchExposedPaths(
  exposed: readonly string[],
  concepts: readonly { path: string; audience: readonly string[] }[],
): { audiences: string[][]; unmatched: string[] } {
  const byPath = new Map(concepts.map((c) => [c.path, [...c.audience]]));
  const audiences: string[][] = [];
  const unmatched: string[] = [];
  for (const p of exposed) {
    const n = normalizePath(p);
    const a = byPath.get(p) ?? (n ? byPath.get(n) : undefined);
    if (a) audiences.push(a);
    else unmatched.push(p);
  }
  return { audiences, unmatched };
}

/**
 * Audience for a trace that showed content of concepts with these audiences (group ids; empty = everyone in the
 * space). Trace audiences mean "members of any listed group", so a reviewer may read the trace only through a group
 * that every restricted concept also lists: the intersection, also narrowed by the trace's current audience.
 * `null` when no group satisfies that (the turn must not be recorded); `[]` when nothing was restricted.
 */
export function traceAudience(conceptAudiences: readonly (readonly string[])[], current: readonly string[] = []): string[] | null {
  const restricted = [...conceptAudiences.filter((a) => a.length > 0), ...(current.length ? [current] : [])];
  if (!restricted.length) return [];
  let out = [...new Set(restricted[0])];
  for (const a of restricted.slice(1)) out = out.filter((g) => a.includes(g));
  return out.length ? out.sort() : null;
}

/** Name of a conversation's trace in Activity → Traces: its first question. */
export function askTraceName(question: string): string {
  const q = question.replace(/\s+/g, " ").trim();
  return `Ask: ${q.length > 80 ? `${q.slice(0, 79)}…` : q}`;
}

export type TurnRecord = { record: false; message: string } | { record: true; audience?: string[]; name?: string };

/**
 * Whether one turn may be appended to the conversation's trace, and with what audience and name.
 *
 * - `earlierQuestions`: questions before this one in the conversation the browser sent; `recordedQuestions`: question
 *   events already in the trace. When they differ, an earlier turn was not recorded (it used restricted knowledge no
 *   audience fits, or recording failed), and this turn may repeat that knowledge from the history without a tool call,
 *   so nothing more of the conversation is recorded.
 * - The audience is narrowed with traceAudience; `audience` is set only when it changes.
 * - The trace is named after its first question, in the same write that narrows its audience, so the name is never
 *   readable more widely than the turn.
 */
export function planTurnRecord(o: {
  conceptAudiences: readonly (readonly string[])[];
  traceAudience: readonly string[];
  recordedQuestions: number;
  earlierQuestions: number;
  traceNamed: boolean;
  question: string;
}): TurnRecord {
  if (o.recordedQuestions !== o.earlierQuestions) {
    return { record: false, message: "An earlier answer in this conversation was not sent to the curator, so the rest of it is not sent either. Start a new conversation to send it." };
  }
  const audience = traceAudience(o.conceptAudiences, o.traceAudience);
  if (audience === null) {
    return { record: false, message: "This answer used restricted knowledge from groups that do not overlap, so it was not sent to the curator. Later answers in this conversation are not sent either." };
  }
  const narrowed = audience.length && JSON.stringify(audience) !== JSON.stringify([...o.traceAudience].sort()) ? audience : undefined;
  const name = !o.traceNamed && o.recordedQuestions === 0 ? askTraceName(o.question) : undefined;
  return { record: true, ...(narrowed ? { audience: narrowed } : {}), ...(name ? { name } : {}) };
}

/**
 * Whether a flag raised from an answer may carry the question and answer. A flag is readable by everyone in the space
 * when its concept is unrestricted, or by the concept's audience groups. The answer may be copied only when every
 * group that can read the flag can read every restricted concept the answer used and the conversation's trace.
 * Otherwise only the unrestricted concept paths go with the flag.
 */
export function flagShare(
  concepts: readonly string[],
  conceptPath: string | null,
  audienceOf: ReadonlyMap<string, readonly string[]>,
  traceAudienceNow: readonly string[] = [],
  /** concepts earlier answers of the conversation used: this answer may repeat them without a tool call */
  earlier: readonly string[] = [],
): { answer: boolean; concepts: string[] } {
  // a path without an audience row (not readable, renamed or deleted since) fails closed: its audience is unknown
  const known = concepts.filter((p) => audienceOf.has(p));
  const open = known.filter((p) => (audienceOf.get(p) ?? []).length === 0);
  const all = [...new Set([...concepts, ...earlier])];
  if (all.some((p) => !audienceOf.has(p))) return { answer: false, concepts: open };
  const needed = traceAudience(all.map((p) => audienceOf.get(p) ?? []), traceAudienceNow);
  if (needed !== null && needed.length === 0) return { answer: true, concepts: known };
  const flagAudience = conceptPath ? (audienceOf.get(conceptPath) ?? []) : [];
  const safe = needed !== null && flagAudience.length > 0 && flagAudience.every((g) => needed.includes(g));
  return safe ? { answer: true, concepts: known } : { answer: false, concepts: open };
}

/** Split a fetch body into NDJSON events as it arrives (keeps a partial last line for the next chunk). */
export function splitNdjson(buffer: string): { events: AskEvent[]; rest: string } {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  const events: AskEvent[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const e = parseJson(line);
    if (e && typeof e === "object" && typeof (e as { type?: unknown }).type === "string") events.push(e as AskEvent);
  }
  return { events, rest };
}
