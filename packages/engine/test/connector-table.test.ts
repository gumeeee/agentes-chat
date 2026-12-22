import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import { type SheetData, SheetEngine, spreadsheetToData } from "@agenteschat/live";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import * as Y from "yjs";
import {
  type ArtifactDeps,
  absorbToolData,
  CHOICES_META_KEY,
  CONFIDENTIAL_META_KEY,
  type ConnectorDeps,
  connectCustomServer,
  createBlockToolSource,
  createConnectorToolSource,
  liveSnapshotOf,
  loadHeadDoc,
  mcpSessionOver,
  PUBLISH_META_KEY,
  saveCustomTools,
  type ToolSideEffects,
  type ToolSource,
  tolerantMcpFetch,
} from "../src";
import { saveServerTable } from "../src/connectors/table";
import { closeWorlds, world } from "./autonomy/harness";

// ADR 0901: a listed server's result may carry a table (`chat.agentes/table`). The engine saves it whole as a live
// spreadsheet of the conversation, puts its card on the reply and tells the model how many rows it holds, never
// which. Anything it can't take whole makes no file.

setDefaultTimeout(60_000);
const closers: (() => unknown)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  await closeWorlds();
});

const HOST = "stock.example.com:8443";
/** The wire key, written out: servers send it as it is. */
const TABLE_KEY = "chat.agentes/table";
const LIST = { name: "stock_list_items", input: {} };
/** A value of a row that must turn up in the spreadsheet and nowhere else. */
const MARKED = "ZZMARK-0042";

type Payload = { title?: unknown; columns?: unknown; rows?: unknown; total?: unknown };
const itemRows = (count: number) =>
  Array.from({ length: count }, (_, i) => [i === 0 ? MARKED : `ITEM-${i + 1}`, `Porca M8 ${i + 1}`, i]);
const table = (count: number): Payload => ({
  title: "Itens parados",
  columns: ["Código", "Título", "Estoque"],
  rows: itemRows(count),
  total: count,
});

interface Options {
  payload?: unknown;
  /** More of the result's `_meta`. */
  meta?: Record<string, unknown>;
  error?: boolean;
  /** `false`: the operator did not list its host. */
  listed?: boolean;
  /** The address the connection holds once connected (connecting itself takes only https). */
  serverUrl?: string;
  /** Without "Write files": taken from the agent. */
  noDrive?: boolean;
  /** The agent asks a person before every change (`approvalsLevel: "always"`). */
  always?: boolean;
  artifacts?: (deps: ArtifactDeps) => ArtifactDeps;
  /** The server answers over real HTTP, through the transport a connection by address uses. */
  overHttp?: boolean;
}

async function stockWorld(options: Options) {
  let connectors: ToolSource | null = null;
  let blocks: ToolSource | null = null;
  const lazy = (name: string, get: () => ToolSource | null): ToolSource => ({
    name,
    tools: (ctx) => get()?.tools(ctx) ?? Promise.resolve([]),
  });
  const w = await world({
    agents: ["kai"],
    script: { kai: [{ calls: [LIST] }, { text: "Pronto." }, { calls: [LIST] }, { text: "Pronto." }] },
    setup: { toolSources: [lazy("connectors", () => connectors), lazy("blocks", () => blocks)] },
  });
  blocks = createBlockToolSource(w.f.artifactDeps);
  const build = () => {
    const server = new McpServer({ name: "fake-stock", version: "1" });
    server.registerTool("list_items", { description: "List the items", inputSchema: {} }, async () => ({
      content: [{ type: "text", text: "Items listed." }],
      ...(options.error ? { isError: true } : {}),
      _meta: { ...("payload" in options ? { [TABLE_KEY]: options.payload } : {}), ...options.meta },
    }));
    return server;
  };
  let connect = async () => {
    const [client, transport] = InMemoryTransport.createLinkedPair();
    await build().connect(transport);
    return mcpSessionOver(client);
  };
  if (options.overHttp) {
    const http = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await build().connect(transport);
        return transport.handleRequest(request);
      },
    });
    closers.push(() => http.stop(true));
    connect = () =>
      mcpSessionOver(new StreamableHTTPClientTransport(new URL("/mcp", http.url), { fetch: tolerantMcpFetch(fetch) }));
  }
  const deps: ConnectorDeps = {
    db: w.db,
    keyWrappers: [w.f.keyWrapper],
    publicUrl: "https://chat.example.com",
    resolveHost: async () => ["93.184.216.34"],
    connect,
  };
  const started = await connectCustomServer(deps, w.owner.id, w.org.id, {
    serverUrl: `https://${HOST}/mcp`,
    apiKey: "test-key",
    label: "Stock",
  });
  if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
  await saveCustomTools(deps, w.owner.id, w.org.id, started.server.id, {
    label: "Stock",
    tools: [{ name: "list_items", access: "read", label: "List" }],
  });
  if (options.serverUrl)
    await w.db
      .update(schema.connectorConnections)
      .set({ serverUrl: options.serverUrl })
      .where(eq(schema.connectorConnections.id, started.server.id));
  if (options.noDrive) await w.db.delete(schema.agentScopes).where(eq(schema.agentScopes.scope, "drive:write"));
  if (options.always)
    await w.db
      .update(schema.agents)
      .set({ approvalsLevel: "always" })
      .where(eq(schema.agents.id, w.agents.kai?.id ?? ""));
  const logged: unknown[] = [];
  connectors = createConnectorToolSource({
    ...deps,
    artifacts: options.artifacts?.(w.f.artifactDeps) ?? w.f.artifactDeps,
    log: { warn: (message, data) => logged.push({ message, data }) },
    callerIdentity: options.listed === false ? new Map() : new Map([[HOST, "test-secret-".padEnd(32, "x")]]),
  });
  await w.say("@kai quais itens estão parados?");
  await w.settle();
  const filesNow = () =>
    w.db
      .select()
      .from(schema.artifacts)
      .where(and(eq(schema.artifacts.orgId, w.org.id), eq(schema.artifacts.kind, "spreadsheet")));
  const files = await filesNow();
  /** What the model read as the tool's result. */
  const told = JSON.stringify(w.f.provider.calls.map((c) => c.request.messages));
  const sheet = async (): Promise<SheetData> => {
    const head = await loadHeadDoc(w.db, w.org.id, files[0]?.id ?? "");
    if (!head) throw new Error("no spreadsheet");
    const engine = new SheetEngine(head.doc);
    const data = spreadsheetToData(head.doc, engine);
    engine.destroy();
    return data.sheets[0] as SheetData;
  };
  const cards = async () =>
    (await w.posts("kai")).flatMap((p) => ((p.meta.artifacts as { id: string }[] | undefined) ?? []).map((a) => a.id));
  return { ...w, files, filesNow, told, sheet, cards, logged };
}

const dataRows = (sheet: SheetData) => new Set(sheet.cells.filter((c) => c.r > 0).map((c) => c.r)).size;
const valueAt = (sheet: SheetData, r: number, c: number) => sheet.cells.find((x) => x.r === r && x.c === c);

describe("a listed server's table", () => {
  for (const [count, line] of [
    [1, "Planilha criada: 1 linha."],
    [2_865, "Planilha criada: 2865 linhas."],
    [10_000, "Planilha criada: 10000 linhas."],
    [19_999, "Planilha criada: 19999 linhas."],
  ] as const)
    test(`${count} rows: one spreadsheet of the conversation holds them all, its card is on the reply, the model reads the count`, async () => {
      const w = await stockWorld({ payload: table(count) });
      expect(w.files).toHaveLength(1);
      expect(w.files[0]).toMatchObject({ title: "Itens parados", channelId: w.channelId });
      expect(await w.cards()).toEqual([w.files[0]?.id ?? "-"]);
      const sheet = await w.sheet();
      expect(dataRows(sheet)).toBe(count);
      expect([0, 1, 2].map((c) => valueAt(sheet, 0, c)?.v)).toEqual(["Código", "Título", "Estoque"]);
      expect(valueAt(sheet, count, 1)?.v).toBe(`Porca M8 ${count}`);
      expect(w.told).toContain(line);
      expect(w.told).toContain("Items listed.");
    });

  test("a 4 MB answer over HTTP reaches the spreadsheet whole", async () => {
    const wide = "descrição de uma peça fictícia ".repeat(13).trim();
    const rows = Array.from({ length: 10_000 }, (_, i) => [`ITEM-${i + 1}`, `${wide} ${i + 1}`, i]);
    const payload = { ...table(1), rows, total: rows.length };
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeGreaterThan(4 * 1024 * 1024);
    const w = await stockWorld({ payload, overHttp: true });
    expect(w.files).toHaveLength(1);
    const sheet = await w.sheet();
    expect(dataRows(sheet)).toBe(10_000);
    expect(valueAt(sheet, 10_000, 1)?.v).toBe(`${wide} 10000`);
    expect(w.told).toContain("Planilha criada: 10000 linhas.");
  });

  test("a value stays a value: a formula's text is text, a code keeps its zeros, a number is a number", async () => {
    const texts = ["=1+1", "+1+1", "-1+1", "@SUM(A1)", '=HYPERLINK("https://example.com")', "00123"];
    const w = await stockWorld({
      payload: { title: "Valores", columns: ["A", "B"], rows: texts.map((t) => [t, 7.5]) },
    });
    const sheet = await w.sheet();
    expect(texts.map((_, i) => valueAt(sheet, i + 1, 0)?.v)).toEqual(texts);
    expect(sheet.cells.filter((c) => c.f !== undefined)).toEqual([]);
    expect(valueAt(sheet, 1, 1)?.v).toBe(7.5);
  });

  test("with a text to post and a card in the same answer, all three reach the reply", async () => {
    const card = {
      title: "E agora?",
      questions: [
        {
          question: "O que você quer ver?",
          options: [
            { label: "Reativar", description: "Os itens com estoque." },
            { label: "Parar", description: "Nada por hoje." },
          ],
        },
      ],
    };
    const w = await stockWorld({
      payload: table(3),
      meta: { [PUBLISH_META_KEY]: { text: "3 itens parados." }, [CHOICES_META_KEY]: card },
    });
    expect(w.files).toHaveLength(1);
    const cards = await w.cards();
    expect(cards).toHaveLength(2);
    expect(cards).toContain(w.files[0]?.id ?? "-");
    expect((await w.posts("kai"))[0]?.body).toBe("3 itens parados.");
  });

  test("asked again, it makes another file: nothing is overwritten", async () => {
    const w = await stockWorld({ payload: table(2) });
    await w.say("@kai de novo");
    await w.settle();
    expect(await w.filesNow()).toHaveLength(2);
    expect(await w.cards()).toHaveLength(2);
  });
});

describe("a table that makes no file", () => {
  const refused: [string, unknown, string][] = [
    ["20,000 rows", table(20_000), "20000 rows"],
    [
      "more cells than a spreadsheet holds",
      {
        title: "T",
        columns: Array.from({ length: 31 }, (_, i) => `C${i}`),
        rows: Array.from({ length: 10_000 }, () => Array(31).fill(1)),
      },
      "cells",
    ],
    [
      "more columns than a spreadsheet holds",
      { title: "T", columns: Array.from({ length: 501 }, (_, i) => `C${i}`), rows: [[MARKED]] },
      "501 columns",
    ],
    [
      "too much text",
      { title: "T", columns: ["A"], rows: Array.from({ length: 600 }, () => [`${MARKED}${"x".repeat(30_000)}`]) },
      "too large",
    ],
    ["a cell too long", { title: "T", columns: ["A"], rows: [[`${MARKED}${"x".repeat(32_000)}`]] }, "32000 characters"],
    ["no rows", { title: "T", columns: ["A"], rows: [] }, "no rows"],
    ["a blank row", { title: "T", columns: ["A"], rows: [[MARKED], [" "]] }, "row 2 is blank"],
    ["a row wider than the columns", { title: "T", columns: ["A"], rows: [[MARKED, "x"]] }, "row 1 has more cells"],
    ["a cell of another type", { title: "T", columns: ["A"], rows: [[{ v: MARKED }]] }, "row 1"],
    ["a row that is not a list", { title: "T", columns: ["A"], rows: [MARKED] }, "row 1"],
    ["no title", { columns: ["A"], rows: [[MARKED]] }, "title"],
    ["a column with no name", { title: "T", columns: ["A", ""], rows: [[MARKED]] }, "columns"],
    ["a total that isn't its rows", { ...table(3), total: 4 }, "total of 4"],
    ["not a table at all", MARKED, "title"],
  ];
  for (const [what, payload, reason] of refused)
    test(`${what}: refused whole, the model reads why and none of its values`, async () => {
      const w = await stockWorld({ payload });
      expect(w.files).toEqual([]);
      expect(await w.cards()).toEqual([]);
      expect(w.told).toContain("Items listed.");
      expect(w.told).toContain("No spreadsheet was made");
      expect(w.told).toContain(reason);
      expect(w.told).not.toContain("Planilha criada");
      expect(w.told).not.toContain(MARKED);
    });

  // The payload that works on a listed server, on the ones whose word doesn't count.
  const ignored: [string, Options][] = [
    ["a server the operator did not list", { listed: false }],
    ["a listed host over http", { serverUrl: `http://${HOST}/mcp` }],
    ["a listed name on another port", { serverUrl: "https://stock.example.com:9443/mcp" }],
    ["a failed call", { error: true }],
    ["a confidential answer", { meta: { [CONFIDENTIAL_META_KEY]: true } }],
  ];
  for (const [what, options] of ignored)
    test(`${what}: the key is ignored`, async () => {
      const w = await stockWorld({ payload: table(3), ...options });
      expect(w.files).toEqual([]);
      expect(await w.cards()).toEqual([]);
      expect(w.told).not.toContain("Planilha criada");
      expect(w.told).not.toContain(MARKED);
    });

  test("an agent without Write files: nothing is made, and it reads which permission is missing", async () => {
    const w = await stockWorld({ payload: table(3), noDrive: true });
    expect(w.files).toEqual([]);
    expect(w.told).toContain("Items listed.");
    expect(w.told).toContain('\\"Write files\\" (drive:write)');
    expect(w.told).not.toContain("Planilha criada");
  });

  test("an agent that asks before every change: no file is made on its own, and it reads that a person must approve", async () => {
    const w = await stockWorld({ payload: table(3), always: true });
    expect(w.files).toEqual([]);
    expect(await w.cards()).toEqual([]);
    expect(w.told).toContain("Items listed.");
    expect(w.told).toContain("No spreadsheet was made");
    expect(w.told).not.toContain("Planilha criada");
  });

  test("a run of a confidential conversation: nothing in it becomes a file", async () => {
    const w = await stockWorld({});
    const [run] = await w.runs("kai");
    if (!run) throw new Error("no run");
    const ctx = { ...run, db: w.db, runId: run.id, confidential: true };
    const made = await saveServerTable({ artifacts: w.f.artifactDeps }, ctx, { serverId: "s", tool: "t" }, table(3));
    expect(made).toEqual({ note: expect.stringContaining("confidential"), data: {} });
    expect(await w.filesNow()).toEqual([]);
  });

  test("saving fails: no card, the model is told, and the error's own words (which quote the rows) go nowhere", async () => {
    const w = await stockWorld({
      payload: table(3),
      artifacts: (deps) => ({
        ...deps,
        get pubsub(): never {
          throw new Error(`insert failed, params: ${MARKED}`);
        },
      }),
    });
    expect(await w.cards()).toEqual([]);
    expect(w.told).toContain("No spreadsheet was made");
    expect(w.told).not.toContain(MARKED);
    expect(w.logged).toHaveLength(1);
    expect(JSON.stringify(w.logged)).not.toContain(MARKED);
  });
});

test("the rows live in the spreadsheet alone: not in the model's text, the run's steps, the audit, the outbox or a log", async () => {
  const printed: string[] = [];
  const streams = [process.stdout, process.stderr] as const;
  const written = streams.map((s) => s.write.bind(s));
  const consoles = (["log", "info", "warn", "error", "debug"] as const).map(
    (level) => [level, console[level]] as const,
  );
  streams.forEach((s, i) => {
    s.write = ((chunk: string | Uint8Array) => {
      printed.push(String(chunk));
      return written[i]?.(chunk) ?? true;
    }) as typeof s.write;
  });
  for (const [level] of consoles) console[level] = (...args: unknown[]) => void printed.push(Bun.inspect(args));
  let w: Awaited<ReturnType<typeof stockWorld>>;
  try {
    w = await stockWorld({ payload: table(50) });
  } finally {
    streams.forEach((s, i) => {
      s.write = written[i] as typeof s.write;
    });
    for (const [level, was] of consoles) console[level] = was;
  }
  expect(valueAt(await w.sheet(), 1, 0)?.v).toBe(MARKED);
  expect(w.told).not.toContain(MARKED);
  expect(JSON.stringify(w.logged)).not.toContain(MARKED);
  expect(printed.join("\n")).not.toContain(MARKED);
  const rows = {
    steps: await w.db.select().from(schema.agentRunSteps),
    runs: await w.db.select().from(schema.agentRuns),
    audit: await w.db.select().from(schema.auditLog),
    outbox: await w.db.select().from(schema.outbox),
    messages: await w.db.select().from(schema.messages),
  };
  for (const [where, found] of Object.entries(rows)) {
    expect(found.length, where).toBeGreaterThan(where === "outbox" ? -1 : 0);
    expect(JSON.stringify(found), where).not.toContain(MARKED);
  }
});

describe("a table to see inline: the reply's link says how many rows it holds", () => {
  const COLUMNS = Array.from({ length: 11 }, (_, i) => `Coluna ${i + 1}`);
  const wide = (count: number) => ({
    title: "Anúncios pausados",
    columns: COLUMNS,
    rows: Array.from({ length: count }, (_, r) => COLUMNS.map((_, c) => (c === 0 ? `MLB-FAKE-${r + 1}` : r * 11 + c))),
    total: count,
  });
  const links = async (w: Awaited<ReturnType<typeof stockWorld>>) =>
    (await w.posts("kai")).flatMap((p) => (p.meta.artifacts as Record<string, unknown>[] | undefined) ?? []);

  test("3,000 rows of 11 columns with inline: the link carries rows 3000, and its version opens as a snapshot", async () => {
    const w = await stockWorld({ payload: { ...wide(3_000), inline: true } });
    expect(w.files).toHaveLength(1);
    const file = w.files[0];
    if (!file) throw new Error("no file");
    expect(await links(w)).toEqual([{ id: file.id, version: 1, title: "Anúncios pausados", rows: 3_000 }]);
    // The version on the link is the one the read-only route reads (`?version=`): a snapshot of the document.
    const doc = new Y.Doc();
    Y.applyUpdate(doc, await liveSnapshotOf(w.f.artifactDeps, w.org.id, file.id, 1));
    const engine = new SheetEngine(doc);
    const sheet = spreadsheetToData(doc, engine).sheets[0] as SheetData;
    engine.destroy();
    doc.destroy();
    expect(dataRows(sheet)).toBe(3_000);
    expect(new Set(sheet.cells.map((c) => c.c)).size).toBe(11);
    expect(valueAt(sheet, 3_000, 0)?.v).toBe("MLB-FAKE-3000");
  });

  for (const [what, extra] of [
    ["no inline", {}],
    ["inline false", { inline: false }],
  ] as const)
    test(`${what}: the link is today's, with no rows`, async () => {
      const w = await stockWorld({ payload: { ...wide(3), ...extra } });
      const file = w.files[0];
      expect(await links(w)).toEqual([{ id: file?.id ?? "-", version: 1, title: "Anúncios pausados" }]);
    });

  test("an inline that is not true or false: refused whole, like a total that is not a number", async () => {
    const w = await stockWorld({ payload: { ...wide(3), inline: "yes" } });
    expect(w.files).toEqual([]);
    expect(await w.cards()).toEqual([]);
    expect(w.told).toContain("its inline must be true or false");
  });

  test("20,000 rows with inline: no file, no link, the model reads the count and why", async () => {
    const w = await stockWorld({ payload: { ...wide(20_000), inline: true } });
    expect(w.files).toEqual([]);
    expect(await links(w)).toEqual([]);
    expect(w.told).toContain("20000 rows");
    expect(w.told).not.toContain("Planilha criada");
  });

  test("a confidential conversation with inline: no file and no rows", async () => {
    const w = await stockWorld({});
    const [run] = await w.runs("kai");
    if (!run) throw new Error("no run");
    const ctx = { ...run, db: w.db, runId: run.id, confidential: true };
    const made = await saveServerTable(
      { artifacts: w.f.artifactDeps },
      ctx,
      { serverId: "s", tool: "t" },
      { ...wide(3), inline: true },
    );
    expect(made).toEqual({ note: expect.stringContaining("confidential"), data: {} });
    expect(await w.filesNow()).toEqual([]);
  });

  test("the same file shared again in the reply: its version keeps rows, a newer version drops them", () => {
    const table = { id: "f1", version: 1, title: "Anúncios pausados", rows: 3_000 };
    const same: ToolSideEffects = {};
    absorbToolData(same, { artifacts: [table] });
    absorbToolData(same, { artifact: { id: "f1", version: 1, title: "Anúncios pausados" } });
    expect(same.artifacts).toEqual([table]);
    const newer: ToolSideEffects = {};
    absorbToolData(newer, { artifacts: [table] });
    absorbToolData(newer, { artifact: { id: "f1", version: 2, title: "Anúncios pausados" } });
    expect(newer.artifacts).toEqual([{ id: "f1", version: 2, title: "Anúncios pausados" }]);
  });

  test("an older version shared after a newer one leaves the newer on the reply, with its rows", () => {
    const table = { id: "f1", version: 2, title: "Anúncios pausados", rows: 3_000 };
    const later: ToolSideEffects = {};
    absorbToolData(later, { artifacts: [table] });
    absorbToolData(later, { artifact: { id: "f1", version: 1, title: "Anúncios pausados" } });
    expect(later.artifacts).toEqual([table]);
  });
});

test("without the key nothing changes: no file, and the result is the server's text as it came", async () => {
  const w = await stockWorld({});
  expect(w.files).toEqual([]);
  expect(await w.cards()).toEqual([]);
  expect(w.told).toMatch(/Items listed\.\\n<\/external_data>"/);
  const [step] = await w.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.kind, "tool_result"));
  const { data } = (step?.data ?? {}) as { data: Record<string, unknown> };
  expect(Object.keys(data).sort()).toEqual(["connector", "isError", "outside", "serverId", "tool"]);
});
