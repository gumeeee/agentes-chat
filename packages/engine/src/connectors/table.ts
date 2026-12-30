import { cellsMap, LIVE_LIMITS, parseCellKey, rowIds, sheetIds } from "@agenteschat/live";
import { ARTIFACT_LIMITS, type ArtifactActor, type ArtifactDeps, deleteArtifact } from "../artifacts";
import { runAuthorityById } from "../authority";
import { createTableSpreadsheet } from "../live/create";
import { loadHeadDoc } from "../live/store";
import { replyThreadOf } from "../runs";
import { approvalsLevelOf, toolPolicy } from "../tools/run-policy";
import { BUILTIN_SCOPES, freshGrantedKeys, isAllowed, toolAccess } from "../tools/scopes";
import type { ToolContext } from "../tools/types";
import { DRIVE_FILE } from "../uploads";

/**
 * The key of a tool result's `_meta` holding a table, `{ title, columns, rows, total? }`, that a listed server has the
 * engine save as a live spreadsheet of the conversation (ADR 0901). The server's rows never pass through the model.
 */
export const TABLE_META_KEY = "chat.agentes/table";

const LIMITS = LIVE_LIMITS.spreadsheet;
/** The header takes one of the spreadsheet's rows. */
const MAX_ROWS = LIMITS.rows - 1;
/** The most text a table holds, in UTF-8 bytes: with what each cell adds, its document stays under `docBytes`. */
const MAX_TEXT_BYTES = LIVE_LIMITS.docBytes / 2;

interface Table {
  title: string;
  columns: string[];
  rows: string[][];
  /** The server asks for its rows to be seen in the conversation: the reply's link says how many (`rows`). */
  inline: boolean;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * The table a server sent, or why it can't be saved whole. A server's word is untrusted: every part is checked, and a
 * reason names places and counts, never a value.
 */
function readTable(payload: unknown): Table | string {
  const { title, columns, rows, total, inline } = (payload ?? {}) as Record<string, unknown>;
  if (typeof title !== "string" || !title.trim() || title.length > ARTIFACT_LIMITS.titleChars)
    return `it needs a title of at most ${ARTIFACT_LIMITS.titleChars} characters`;
  if (!Array.isArray(columns) || columns.length === 0 || !columns.every((c) => typeof c === "string" && c.trim()))
    return "its columns must be a list of names";
  if (columns.length > LIMITS.cols) return `it has ${columns.length} columns, and a spreadsheet takes ${LIMITS.cols}`;
  if (!Array.isArray(rows) || rows.length === 0) return "it has no rows";
  if (rows.length > MAX_ROWS) return `it has ${rows.length} rows, and a spreadsheet takes ${MAX_ROWS} under its header`;
  if (total !== undefined && total !== rows.length)
    return typeof total === "number"
      ? `it says a total of ${total} and brings ${plural(rows.length, "row", "rows")}`
      : "its total must be a number";
  if (inline !== undefined && typeof inline !== "boolean") return "its inline must be true or false";
  if (columns.some((c) => c.length > LIMITS.cellChars)) return `a column's name is over ${LIMITS.cellChars} characters`;
  let cells = columns.length;
  let bytes = columns.reduce((sum, c) => sum + Buffer.byteLength(c), 0);
  const read: string[][] = [];
  for (const [i, row] of rows.entries()) {
    const at = `row ${i + 1}`;
    if (!Array.isArray(row)) return `${at} is not a list of cells`;
    if (row.length > columns.length) return `${at} has more cells than there are columns`;
    const texts: string[] = [];
    // `for...of`, so a hole in the list is read as the undefined it is.
    for (const cell of row) {
      if (cell !== null && typeof cell !== "string" && !(typeof cell === "number" && Number.isFinite(cell)))
        return `${at} has a cell that is not text, a number or null`;
      const text = cell === null ? "" : String(cell);
      if (text.length > LIMITS.cellChars) return `${at} has a cell over ${LIMITS.cellChars} characters`;
      if (text) cells++;
      bytes += Buffer.byteLength(text);
      texts.push(text);
    }
    if (!texts.some((t) => t.trim())) return `${at} is blank`;
    if (cells > LIMITS.cells) return `it has more cells than the ${LIMITS.cells} a spreadsheet takes`;
    if (bytes > MAX_TEXT_BYTES) return "its text is too large for a spreadsheet";
    read.push(texts);
  }
  return { title, columns, rows: read, inline: inline === true };
}

/** The rows under the header that hold something, read from the spreadsheet as it was stored. */
async function storedRows(deps: ArtifactDeps, orgId: string, fileId: string): Promise<number> {
  const head = await loadHeadDoc(deps.db, orgId, fileId);
  if (!head) return 0;
  try {
    const sheet = sheetIds(head.doc)[0] ?? "";
    const header = rowIds(head.doc, sheet)[0];
    const held = new Set<string>();
    for (const key of cellsMap(head.doc, sheet)?.keys() ?? []) {
      const row = parseCellKey(key)?.[0];
      if (row && row !== header) held.add(row);
    }
    return held.size;
  } finally {
    head.doc.destroy();
  }
}

/** Why the calling agent may not make a Drive file ("Write files", as `create_artifact`), or null when it may. */
export async function missingPermission(ctx: ToolContext): Promise<string | null> {
  // The confidential lock (ADR 0190): nothing of such a conversation becomes a file.
  if (ctx.confidential) return "this conversation holds confidential text, so nothing in it becomes a file";
  // The same table as the gateway's for `create_artifact`: a call that asks a person asks, and here nobody can be
  // asked, so it makes no file.
  if (ctx.runId) {
    const authority = await runAuthorityById(ctx.db, ctx.orgId, ctx.runId);
    const decision = toolPolicy(authority, DRIVE_FILE, await approvalsLevelOf(ctx.db, ctx.orgId, ctx.agentId));
    if (decision.action === "refuse") return decision.reason;
    if (decision.action === "approve")
      return "making a Drive file asks a person's approval for you, and this answer can't ask; call create_artifact yourself";
  }
  const access = toolAccess(await freshGrantedKeys(ctx.db, ctx.orgId, ctx.agentId), DRIVE_FILE);
  if (isAllowed(access)) return null;
  return access === "denied"
    ? "making Drive files is turned off for you; tell the people"
    : `that needs "${BUILTIN_SCOPES[DRIVE_FILE.scope]?.label}" (${DRIVE_FILE.scope}), which you don't have. Ask for it with request_permission, then call this tool again`;
}

/**
 * Saves a listed server's table (`TABLE_META_KEY`) as a spreadsheet of the run's conversation, by the calling agent.
 * What the result gains: the platform's own line about it (`note`), and the file's card (`data.artifacts`). The caller
 * says whether the server's word counts. Never throws: the tool's answer stands whatever happens to its table.
 */
export async function saveServerTable(
  deps: { artifacts?: ArtifactDeps; log?: { warn(message: string, data?: Record<string, unknown>): void } },
  ctx: ToolContext,
  from: { serverId: string; tool: string },
  payload: unknown,
): Promise<{ note: string; data: Record<string, unknown> }> {
  const refused = (why: string) => ({
    note: `No spreadsheet was made of the table that came with this answer: ${why}.`,
    data: {},
  });
  try {
    if (!deps.artifacts) return refused("files are not available on this server");
    const table = readTable(payload);
    if (typeof table === "string") return refused(table);
    const missing = await missingPermission(ctx);
    if (missing) return refused(missing);
    const artifacts = { ...deps.artifacts, db: ctx.db };
    const actor: ArtifactActor = {
      type: "agent",
      agentId: ctx.agentId,
      channelId: ctx.channelId,
      threadId: replyThreadOf(ctx),
      runId: ctx.runId,
    };
    const file = await createTableSpreadsheet(artifacts, actor, ctx.orgId, {
      title: table.title,
      columns: table.columns,
      rows: table.rows,
      channelId: actor.channelId,
      threadId: actor.threadId,
    });
    const count = await storedRows(artifacts, ctx.orgId, file.id);
    if (count !== table.rows.length) {
      await deleteArtifact(artifacts, actor, ctx.orgId, file.id);
      return refused("not all of its rows were saved");
    }
    return {
      note: `Planilha criada: ${plural(count, "linha", "linhas")}. The spreadsheet (file id ${file.id}) goes with your reply as a card: don't make it again, and don't list its rows.`,
      data: {
        artifacts: [
          { id: file.id, version: file.version, title: file.title, ...(table.inline ? { rows: count } : {}) },
        ],
      },
    };
  } catch (error) {
    // A failed insert's message quotes what it was inserting, so only the kind of error is told or logged.
    deps.log?.warn("a server's table was not saved", {
      ...from,
      error: error instanceof Error ? error.name : "unknown",
    });
    return refused("saving it failed. Tell the people, and try once more if they need it");
  }
}
