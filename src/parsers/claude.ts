import path from "node:path";

import {
  isObjectRecord,
  ParseWarningCollector,
  readJsonlLines,
  type ParseLineContext,
  type RawContentBlock,
} from "./shared.ts";
import {
  createArtifactLink,
  createAssistantMessage,
  createPrLink,
  createUserMessage,
  finalizeParseResult,
  isUserContentBlock,
  type ArtifactLink,
  type CleanMessage,
  type ContentBlock,
  type ParseOutcome,
  type PrLink,
  type UsageIdentity,
  type WorktreeInfo,
} from "./types.ts";

// Record types that exist in the transcript but do not produce a CleanMessage.
// Some are pure noise (progress, file-history-snapshot, attachment); others are
// consumed for session state by explicit handler branches in classifyClaudeRecord
// (summary, ai-title, custom-title, worktree-state), which are guarded on the field
// they read -- a record omitting it falls through to here. This is the only set that
// suppresses the "Unknown record type" warning. To refresh it after a CLI upgrade,
// read the record-type retention table in the claude binary (grep for "atis-latch").
export const NON_MESSAGE_TYPES = new Set([
  "progress",
  "file-history-snapshot",
  "file-history-delta",
  "summary",
  "custom-title",
  "ai-title",
  "system",
  "queue-operation",
  "last-prompt",
  "agent-name",
  "permission-mode",
  "mode",
  "attachment",
  "worktree-state",
  // Session cost and token totals, rewritten on every turn. devlog derives its own
  // token counts from the assistant records and stores no cost, so this is noise.
  "cost-state",
  "relocated",
  "bridge-session",
  "agent-setting",
  "agent-color",
  "ended-by-model",
  "tag",
  "history-suppression",
  "attribution-snapshot",
  "content-replacement",
  "observer-ref",
  "isolation-latch",
  // Server-issued token naming the feature-flag snapshot the conversation is pinned
  // to, echoed back to the API as the x-cc-atis header. Rewritten on every turn.
  "atis-latch",
  // Which published artifacts this session watches for new comments, so a resumed
  // session can re-arm the watch.
  "artifact-comment-monitor",
  "artifact-autoreact-ledger",
  "marble-origami-commit",
  "marble-origami-snapshot",
  "marble-origami-reset",
  // Refreshed against the 2.1.322 retention table (the `pBo` map). Its lookup
  // special-cases "repl-mode" and defaults to "accumulate" for types the table does
  // not list, so the table alone is not quite the full list of record types.
  //
  // Session state devlog has nowhere to put: "session-owner" (account and
  // organization UUIDs), "dev-mods" (the dev-mods folder), "memory-mode"
  // (memory-mode stamps), "repl-mode" (the code-mode switch) and
  // "resume-head-vouch" (a checksum that makes a resume safe). "continued-in" is the
  // one with a real claim on the schema: it names the session that carries this one
  // on, so it is lineage like fork-context-ref but pointing at the child, and
  // sessions has no column for a child link.
  "session-owner",
  "dev-mods",
  "memory-mode",
  "repl-mode",
  "resume-head-vouch",
  "continued-in",
  // The request journal, present since 2.1.319, written so a resumed session can
  // rebuild the wire request without the server: one `api-request` per API call
  // (the request envelope -- params model/betas/thinking/effort -- plus
  // cache-construction state: base/keep/tail content hashes, cacheControl
  // breakpoints, digests), content-addressed `api-request-blob` copies of
  // already-transcribed messages the tails point at, and the `api-request-shape`
  // system-prompt/tool shape they hash against. Model and usage still come from
  // the assistant records, and a blob's `message` is shaped exactly like a user
  // record's, so naming these types is what keeps request bodies out of the
  // archive as a second copy of the conversation.
  "api-request",
  "api-request-blob",
  "api-request-shape",
  // Which provider and credential kind each request was routed to, stamped per
  // call (provider, credential, sessionId) — the same request journal as
  // api-request, with no conversation content. Seen on 2.1.358.
  "api-request-route",
  // Running tally of tool names used in the session, rewritten as tools
  // accumulate. devlog derives tool usage from assistant messages.
  "tools-used",
  // Marker written as a tool call begins (toolUseId + name + input, keyed to
  // the prompt and the last row). The assistant record's tool_use block
  // carries the same toolUseId and input, so the call is already surfaced;
  // every call-started in 2.1.358 transcripts pairs with one. Seen on 2.1.358.
  "call-started",
  // Workflow run journals (subagents/workflows/wf_*/journal.jsonl): the resume
  // cache the Workflow tool writes beside its agent transcripts — one `launched`
  // line, `started`/`result`/`failed` per agent() call keyed "v2:<sha256>", and
  // `restoring`/`restored` markers on a resumeFromRunId run. The source scanner
  // no longer archives journals, so these only reach the parser from archives
  // made before that; they parse to an empty session either way.
  "launched",
  "started",
  "result",
  "failed",
  "restoring",
  "restored",
]);

// Content blocks that carry session metadata, not conversation content.
// "fallback" records a mid-session model switch (e.g. fable-5 -> opus-4-8).
const SKIP_BLOCK_TYPES = new Set(["fallback"]);

interface ClaudeRecord {
  type: string;
  sessionId?: string;
  uuid?: string;
  parentUuid?: string | null;
  timestamp?: string;
  cwd?: string;
  isMeta?: boolean;
  agentId?: string;
  requestId?: string;
  isSidechain?: boolean;
  summary?: string;
  customTitle?: string;
  aiTitle?: string;
  leafUuid?: string;
  parentSessionId?: unknown; // narrowed at runtime, unlike the rest of this shape
  prNumber?: number;
  prUrl?: string;
  prRepository?: string;
  path?: string;
  frameUrl?: string;
  worktreeSession?: {
    originalCwd?: string;
    worktreePath?: string;
    worktreeName?: string;
    worktreeBranch?: string;
    originalBranch?: string;
    originalHeadCommit?: string;
  };
  message?: {
    id?: string;
    role?: string;
    model?: string;
    content?: string | RawContentBlock[];
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
}

type TitleSource = "summary" | "ai-title" | "custom-title";

const TITLE_PRIORITY: Record<TitleSource, number> = {
  summary: 1,
  "ai-title": 2,
  "custom-title": 3,
};

interface SessionState {
  sessionId?: string;
  cwd?: string;
  title?: string;
  titleSource?: TitleSource;
  createdAt?: string;
  updatedAt?: string;
  model?: string;
  parentSessionId?: string;
  worktree?: WorktreeInfo;
}

function setTitle(state: SessionState, source: TitleSource, value: string): void {
  const currentPriority = state.titleSource ? TITLE_PRIORITY[state.titleSource] : 0;
  if (TITLE_PRIORITY[source] >= currentPriority) {
    state.title = value;
    state.titleSource = source;
  }
}

function captureWorktree(state: SessionState, record: ClaudeRecord): void {
  const w = record.worktreeSession;
  if (!w?.worktreePath || !w.worktreeName) {
    return;
  }
  state.worktree = {
    worktreePath: w.worktreePath,
    worktreeName: w.worktreeName,
    originalCwd: w.originalCwd,
    worktreeBranch: w.worktreeBranch,
    originalBranch: w.originalBranch,
    originalHeadCommit: w.originalHeadCommit,
  };
}

function isClaudeRecord(value: unknown): value is ClaudeRecord {
  return isObjectRecord(value) && typeof value["type"] === "string";
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Claude Code subagent transcripts live at <parent-uuid>/subagents/<agent>.jsonl.
// Archive preserves that layout, so we can recover parent linkage from the path.
function extractParentSessionIdFromPath(jsonlPath: string): string | undefined {
  const parts = jsonlPath.split(path.sep);
  const subagentsIndex = parts.lastIndexOf("subagents");
  if (subagentsIndex < 1) {
    return undefined;
  }
  const candidate = parts[subagentsIndex - 1];
  return candidate !== undefined && UUID_PATTERN.test(candidate) ? candidate : undefined;
}

// What the archive path itself says about this transcript. The producer places
// every agent transcript under <parent uuid>/subagents/ and the archiver copies
// that layout verbatim, so a subagents path is producer evidence of the relation,
// not a guess to be overridden by a record inside the file.
interface ArchiveLayout {
  /** True when the path contains a `subagents` directory segment. */
  subagentPath: boolean;
  /** Session UUID directly above `subagents`, when the segment is shaped like one. */
  parentSessionId?: string;
}

function claudeArchiveLayout(jsonlPath: string): ArchiveLayout {
  return {
    subagentPath: /[\\/]subagents[\\/]/i.test(jsonlPath),
    parentSessionId: extractParentSessionIdFromPath(jsonlPath),
  };
}

function parseClaudeJsonLine(line: string): ClaudeRecord | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return isClaudeRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// Returns "skip" if the record should not produce a message.
// Mutates state.title when record.type === "summary".
function classifyClaudeRecord(
  record: ClaudeRecord,
  state: SessionState,
  lineContext: ParseLineContext,
  archive: ArchiveLayout,
): "skip" | "process" {
  if (record.type === "summary" && record.summary) {
    setTitle(state, "summary", record.summary);
    return "skip";
  }
  if (record.type === "ai-title" && record.aiTitle) {
    setTitle(state, "ai-title", record.aiTitle);
    return "skip";
  }
  if (record.type === "custom-title" && record.customTitle) {
    setTitle(state, "custom-title", record.customTitle);
    return "skip";
  }
  if (record.type === "worktree-state") {
    captureWorktree(state, record);
    return "skip";
  }
  // Header Claude Code writes into an agent transcript when the subagent's seed
  // context is copied from the parent conversation (2.1.319 writes it only from
  // the agent-spawn path, always carrying the agent's own agentId, and routes it
  // to that agent's <parent-uuid>/subagents/ transcript; it is read back only to
  // rehydrate the copied prefix when the agent resumes). It proves copied context
  // inside a subagent transcript -- never that a standalone session forked -- so
  // it refines the archive layout's link but cannot overturn its kind. The
  // decision is applied where the result is finalized. parentLastUuid and
  // contextLength are unread.
  if (record.type === "fork-context-ref") {
    const parent = record.parentSessionId;
    if (typeof parent !== "string" || parent === "") {
      lineContext.missingField(
        `fork-context-ref has no usable parentSessionId (${JSON.stringify(parent)}); falling back to the archive path`,
      );
      return "skip";
    }
    // First wins, matching updateSessionState.
    if (state.parentSessionId !== undefined && state.parentSessionId !== parent) {
      lineContext.missingField(
        `fork-context-ref disagrees with an earlier one (kept ${state.parentSessionId}, ignored ${parent})`,
      );
      return "skip";
    }
    state.parentSessionId = parent;
    if (!archive.subagentPath) {
      lineContext.missingField(`fork-context-ref parent ${parent} ignored outside subagents/`);
    } else if (archive.parentSessionId !== undefined && archive.parentSessionId !== parent) {
      lineContext.missingField(
        `fork-context-ref parent ${parent} conflicts with archive parent ${archive.parentSessionId}`,
      );
    }
    return "skip";
  }
  if (NON_MESSAGE_TYPES.has(record.type) || record.isMeta) {
    return "skip";
  }
  if (record.type !== "user" && record.type !== "assistant") {
    lineContext.unknownType(record.type, "record");
    return "skip";
  }
  return "process";
}

function updateSessionState(state: SessionState, record: ClaudeRecord): void {
  if (!state.sessionId && record.sessionId) {
    state.sessionId = record.sessionId;
  }
  if (!state.cwd && record.cwd) {
    state.cwd = record.cwd;
  }
  if (!state.createdAt && record.timestamp) {
    state.createdAt = record.timestamp;
  }
  if (record.timestamp) {
    state.updatedAt = record.timestamp;
  }
  if (!state.model && record.message?.model) {
    state.model = record.message.model;
  }
}

/**
 * Claude Code streams one API response as several JSONL records, one per content
 * block, each repeating the response's
 * `message.id` and `requestId`. Like ccusage, a response is identified by
 * `message.id` + `requestId`; without a request id (some gateways reuse one
 * message id for every response) it is scoped to the session and timestamp.
 * Records that are not assistant responses are identified by their uuid.
 */
function claudeFoldKey(record: ClaudeRecord, sessionId: string | undefined): string | undefined {
  const messageId = record.message?.id;
  if (record.type !== "assistant" || !messageId) {
    return record.uuid;
  }
  return record.requestId
    ? `${messageId}\0${record.requestId}`
    : `${messageId}\0${record.sessionId ?? sessionId ?? ""}\0${record.timestamp ?? ""}`;
}

function claudeUsageIdentity(record: ClaudeRecord): UsageIdentity | undefined {
  const messageId = record.message?.id;
  if (record.type !== "assistant" || !messageId) {
    return undefined;
  }
  return {
    messageId,
    ...(record.requestId && { requestId: record.requestId }),
    isSidechain: record.isSidechain === true,
  };
}

function usageTotal(msg: CleanMessage): number {
  return (
    (msg.tokensIn ?? 0) +
    (msg.tokensOut ?? 0) +
    (msg.cacheReadTokens ?? 0) +
    (msg.cacheWriteTokens ?? 0)
  );
}

/** ccusage's survivor rule: a main-chain record beats a sidechain one, then larger usage wins. */
function shouldReplaceUsage(candidate: CleanMessage, existing: CleanMessage): boolean {
  const candidateSidechain = candidate.usageIdentity?.isSidechain === true;
  const existingSidechain = existing.usageIdentity?.isSidechain === true;
  if (candidateSidechain !== existingSidechain) {
    return existingSidechain;
  }
  return usageTotal(candidate) > usageTotal(existing);
}

function buildClaudeMessage(
  record: ClaudeRecord,
  sessionId: string | undefined,
  contentBlocks: ContentBlock[],
  id: string | undefined,
  parentId: string | undefined,
): CleanMessage | undefined {
  const usage = record.message?.usage;
  const usageIdentity = claudeUsageIdentity(record);
  const messageDraft = {
    id,
    sessionId: record.sessionId ?? sessionId,
    timestamp: record.timestamp,
    ...(parentId && { parentId }),
    ...(record.message?.model && { model: record.message.model }),
    ...(record.agentId && { agentId: record.agentId }),
    ...(usageIdentity && { usageIdentity }),
    ...(usage?.input_tokens !== undefined && { tokensIn: usage.input_tokens }),
    ...(usage?.output_tokens !== undefined && { tokensOut: usage.output_tokens }),
    ...(usage?.cache_read_input_tokens !== undefined && {
      cacheReadTokens: usage.cache_read_input_tokens,
    }),
    ...(usage?.cache_creation_input_tokens !== undefined && {
      cacheWriteTokens: usage.cache_creation_input_tokens,
    }),
  };

  if (record.type === "user") {
    return createUserMessage(messageDraft, contentBlocks.filter(isUserContentBlock));
  }

  return createAssistantMessage(messageDraft, contentBlocks);
}

interface ClaudeMessageAccumulator {
  /** Keyed by fold key; Map insertion order is the transcript order. */
  messages: Map<string, CleanMessage>;
  /** Record uuid -> stored id of the message it was folded into. */
  storedIdByUuid: Map<string, string>;
  /** Fold key -> uuids of the records already folded in, so a replayed record adds nothing. */
  foldedUuids: Map<string, Set<string>>;
}

/**
 * Adds a record's message to the session, folding streaming records of one API
 * response into a single message. The folded message keeps the first record's
 * uuid and parent; its usage comes from the survivor per ccusage's rule; content
 * blocks from every distinct record are kept in the order they streamed in. Blocks
 * are not compared by content: distinct blocks can be identical (e.g. several
 * empty-text thinking or redacted_thinking blocks).
 */
function storeClaudeMessage(
  record: ClaudeRecord,
  state: SessionState,
  contentBlocks: ContentBlock[],
  acc: ClaudeMessageAccumulator,
): void {
  const foldKey = claudeFoldKey(record, state.sessionId);
  if (!foldKey) {
    return;
  }
  const existing = acc.messages.get(foldKey);
  const id = existing?.id ?? record.uuid;
  if (record.uuid && id) {
    acc.storedIdByUuid.set(record.uuid, id);
  }
  const parentId = record.parentUuid
    ? (acc.storedIdByUuid.get(record.parentUuid) ?? record.parentUuid)
    : undefined;

  const msg = buildClaudeMessage(record, state.sessionId, contentBlocks, id, parentId);
  if (!msg) {
    return;
  }

  const folded = acc.foldedUuids.get(foldKey) ?? new Set<string>();
  acc.foldedUuids.set(foldKey, folded);
  const isReplay = record.uuid !== undefined && folded.has(record.uuid);
  if (record.uuid) {
    folded.add(record.uuid);
  }

  if (existing?.role !== "assistant" || msg.role !== "assistant") {
    acc.messages.set(foldKey, msg);
    return;
  }

  const { parentId: _ignored, ...survivor } = shouldReplaceUsage(msg, existing) ? msg : existing;
  acc.messages.set(foldKey, {
    ...survivor,
    id: existing.id,
    ...(existing.parentId && { parentId: existing.parentId }),
    content: isReplay ? existing.content : [...existing.content, ...msg.content],
  });
}

function collectPrLink(record: ClaudeRecord, prLinkMap: Map<string, PrLink>): void {
  const link = createPrLink({
    sessionId: record.sessionId,
    prNumber: record.prNumber,
    prUrl: record.prUrl,
    prRepository: record.prRepository,
    timestamp: record.timestamp,
  });

  if (link) {
    prLinkMap.set(link.prUrl, link);
  }
}

function collectArtifactLink(
  record: ClaudeRecord,
  artifactLinkMap: Map<string, ArtifactLink>,
): void {
  const link = createArtifactLink({
    sessionId: record.sessionId,
    path: record.path,
    artifactUrl: record.frameUrl,
    timestamp: record.timestamp,
  });

  if (link) {
    artifactLinkMap.set(link.artifactUrl, link);
  }
}

export async function parseClaudeSession(
  jsonlPath: string,
  project: string,
): Promise<ParseOutcome> {
  const archive = claudeArchiveLayout(jsonlPath);
  const lines = readJsonlLines(jsonlPath);

  const acc: ClaudeMessageAccumulator = {
    messages: new Map(),
    storedIdByUuid: new Map(),
    foldedUuids: new Map(),
  };
  const prLinkMap = new Map<string, PrLink>();
  const artifactLinkMap = new Map<string, ArtifactLink>();
  const state: SessionState = {};
  const warnings = new ParseWarningCollector("claude-parser", jsonlPath);
  let malformedLines = 0;

  for (const [index, line] of lines.entries()) {
    const lineContext = warnings.line(index + 1);
    const record = parseClaudeJsonLine(line);
    if (!record) {
      malformedLines++;
      continue;
    }

    if (record.type === "pr-link") {
      collectPrLink(record, prLinkMap);
      continue;
    }

    if (record.type === "frame-link") {
      collectArtifactLink(record, artifactLinkMap);
      continue;
    }

    if (classifyClaudeRecord(record, state, lineContext, archive) === "skip") {
      continue;
    }

    updateSessionState(state, record);

    const contentBlocks = lineContext.parseContent(record.message?.content, SKIP_BLOCK_TYPES);
    const usage = record.message?.usage;
    const hasUsage = (usage?.input_tokens ?? 0) > 0 || (usage?.output_tokens ?? 0) > 0;
    if (contentBlocks.length === 0 && !hasUsage) {
      continue;
    }

    storeClaudeMessage(record, state, contentBlocks, acc);
  }

  const messages = [...acc.messages.values()];

  warnings.malformedLines(malformedLines);

  const result = finalizeParseResult({
    meta: {
      id: state.sessionId,
      source: "claude",
      project,
      cwd: state.cwd,
      title: state.title,
      model: state.model,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      // A subagent transcript sits under <parent uuid>/subagents/ because the
      // producer put it there and the archiver kept it, so the layout carries
      // the relation: everything there is a subagent, fork-context-ref or not.
      // The record's parentSessionId names the same session the layout does, so
      // it refines the link and warns on disagreement, but it cannot turn the
      // transcript into a fork. A standalone root keeps no link: fork-context-ref
      // only evidences copied subagent context, not a fork operation. A subagent
      // echoes its parent's sessionId, so id === parentSessionId is normal.
      parentSessionId: archive.subagentPath
        ? (state.parentSessionId ?? archive.parentSessionId)
        : undefined,
      relationKind: archive.subagentPath ? "subagent" : undefined,
      worktree: state.worktree,
    },
    messages,
    prLinks: [...prLinkMap.values()],
    artifactLinks: [...artifactLinkMap.values()],
  });

  return { result, warnings: warnings.toArray() };
}
