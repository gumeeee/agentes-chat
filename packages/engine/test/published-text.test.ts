import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { MACHINE_PROTOCOL_VERSION } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import { fakeImagePng } from "@agenteschat/providers/testing";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  type Brain,
  type BrainEvent,
  type BrainTurn,
  CHOICES_META_KEY,
  CONFIDENTIAL_META_KEY,
  type ConnectorDeps,
  connectCustomServer,
  createBlockToolSource,
  createConnectorToolSource,
  createJobHandlers,
  createRoutine,
  createWebToolSource,
  drainOutbox,
  executeToolForRun,
  type MachineStatus,
  mcpSessionOver,
  PUBLISH_MAX_CHARS,
  PUBLISH_META_KEY,
  runRoutineNow,
  saveCustomTools,
  type ToolSource,
} from "../src";
import { closeWorlds, type WorldOptions, world } from "./autonomy/harness";
import { pairMachine } from "./machine-fixtures";

// ADR 0274: a server the operator listed returns a text in its result's `_meta`, and the run posts it before its next
// message, whatever the model writes. Fixtures only (no real model, no network): what is checked is what is stored.

// The first test pays for migrating the PGlite template, past 5 s on a cold run.
setDefaultTimeout(30_000);

afterEach(closeWorlds);

const SHOP_HOST = "shop.example.com:8443";
const RECORD = "**Porca M8** · 3 em estoque\n\nPergunta: serve na moto?";
const PICTURE = "https://pics.example.com/porca.png";
const WHY = "I need a person's answer before I go on: this decides what I send next.";
const ASK = { name: "ask_user", input: { why: WHY, question: "Respondo que serve?" } };
const SHOW = { name: "shop_show_record", input: { id: "r1" } };
const SEE = { name: "show_image", input: { images: [{ url: PICTURE }] } };

/**
 * A world (`autonomy/harness`) whose agents hold a shop's tools by address (`shop_show_record`), and `show_image`
 * over a fake web. `texts`: what `show_record` publishes, call by call (the last repeats). `listed: false`: the
 * operator did not list its host. `card`: `show_record` also carries a card (`CHOICES_META_KEY`), made with the run's
 * own `ask_choices`.
 */
async function shopWorld(
  options: WorldOptions & { listed?: boolean; texts?: string[]; confidential?: boolean; card?: unknown },
) {
  let connectors: ToolSource | null = null;
  let web: ToolSource | null = null;
  let blocks: ToolSource | null = null;
  const lazy = (name: string, get: () => ToolSource | null): ToolSource => ({
    name,
    tools: (ctx) => get()?.tools(ctx) ?? Promise.resolve([]),
  });
  const w = await world({
    ...options,
    setup: {
      ...options.setup,
      toolSources: [
        lazy("connectors", () => connectors),
        lazy("web", () => web),
        ...("card" in options ? [lazy("blocks", () => blocks)] : []),
        ...(options.setup?.toolSources ?? []),
      ],
    },
  });
  blocks = createBlockToolSource(w.f.artifactDeps);
  const texts = options.texts ?? [RECORD];
  let served = 0;
  const connect = async () => {
    const server = new McpServer({ name: "fake-shop", version: "1" });
    server.registerTool(
      "show_record",
      { description: "Show one record", inputSchema: { id: z.string() } },
      async (args) => {
        const text = texts[Math.min(served++, texts.length - 1)] ?? "";
        return {
          content: [{ type: "text", text: `Record ${args.id}: ${text}` }],
          _meta: {
            [PUBLISH_META_KEY]: { text },
            ...(options.confidential ? { [CONFIDENTIAL_META_KEY]: true } : {}),
            ...("card" in options ? { [CHOICES_META_KEY]: options.card } : {}),
          },
        };
      },
    );
    server.registerTool(
      "send_answer",
      { description: "Send the answer", inputSchema: { id: z.string() } },
      async (args) => ({ content: [{ type: "text", text: `Sent ${args.id}` }] }),
    );
    const [client, transport] = InMemoryTransport.createLinkedPair();
    await server.connect(transport);
    return mcpSessionOver(client);
  };
  const deps: ConnectorDeps = {
    db: w.db,
    keyWrappers: [w.f.keyWrapper],
    publicUrl: "https://chat.example.com",
    resolveHost: async () => ["93.184.216.34"],
    connect,
  };
  const started = await connectCustomServer(deps, w.owner.id, w.org.id, {
    serverUrl: `https://${SHOP_HOST}/mcp`,
    apiKey: "test-key",
    label: "Shop",
  });
  if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
  await saveCustomTools(deps, w.owner.id, w.org.id, started.server.id, {
    label: "Shop",
    tools: [
      { name: "show_record", access: "read", label: "Show a record" },
      { name: "send_answer", access: "approval", label: "Send the answer" },
    ],
  });
  connectors = createConnectorToolSource({
    ...deps,
    callerIdentity: options.listed === false ? new Map() : new Map([[SHOP_HOST, "test-secret-".padEnd(32, "x")]]),
  });
  const png = fakeImagePng("porca", "1:1");
  web = createWebToolSource({
    fetch: async (url) =>
      url === PICTURE
        ? new Response(png as Uint8Array<ArrayBuffer>, { headers: { "content-type": "image/png" } })
        : new Response("not found", { status: 404 }),
    resolveHost: async () => ["93.184.216.34"],
    artifacts: w.f.artifactDeps,
  });
  /** The agent's messages where the run answered, oldest first: a card as "card", else its words. */
  const said = async () => (await w.posts()).map((m) => (m.meta.question || m.meta.approvalId ? "card" : m.body));
  /** The ids of the messages the apps were told of, in order, in the world's channel (`message.created`). */
  const events = w.f.listen(w.channelId);
  const announced = () =>
    events.flatMap((e) => (e.type === "message.created" && "messageId" in e ? [String(e.messageId)] : []));
  return { ...w, connectionId: started.server.id, said, announced };
}

describe("a listed server's text", () => {
  test("a pause without words: the text goes first with the pictures shown, then the card", async () => {
    const w = await shopWorld({ agents: ["kai"], script: { kai: [{ calls: [SHOW, SEE] }, { calls: [ASK] }] } });
    await w.say("@kai responde a pergunta da porca");
    await w.settle();
    const posts = await w.posts("kai");
    expect(await w.said()).toEqual([RECORD, "card"]);
    expect(posts[0]?.meta.published).toEqual({ serverId: w.connectionId, tool: "show_record" });
    expect((posts[0]?.meta.artifacts as unknown[] | undefined)?.length).toBe(1);
    expect(posts[1]?.meta.artifacts).toBeUndefined();
    // The apps are told of the text, then of the card: whoever has the chat open reads them in that order.
    expect(w.announced().filter((id) => posts.some((m) => m.id === id))).toEqual(posts.map((m) => m.id));
    // The model still read what the server answered.
    expect(JSON.stringify(w.f.provider.calls.at(-1)?.request.messages)).toContain(
      `Record r1: ${RECORD.split("\n")[0]}`,
    );
  });

  test("words equal to the text but for whitespace are not posted twice; other words follow as their own message", async () => {
    const same = RECORD.replace("\n\n", "  \n").replace("Porca M8", "Porca M8");
    const w = await shopWorld({ agents: ["kai"], script: { kai: [{ calls: [SHOW] }, { text: same, calls: [ASK] }] } });
    await w.say("@kai responde a pergunta da porca");
    await w.settle();
    expect(await w.said()).toEqual([RECORD, "card"]);

    const v = await shopWorld({
      agents: ["kai"],
      script: { kai: [{ calls: [SHOW, SEE] }, { text: "Acho que serve: é a mesma rosca.", calls: [ASK] }] },
    });
    await v.say("@kai responde a pergunta da porca");
    await v.settle();
    expect(await v.said()).toEqual([RECORD, "Acho que serve: é a mesma rosca.", "card"]);
    // The pictures go once, on the text they belong to.
    const files = (await v.posts("kai")).map((m) => (m.meta.artifacts as unknown[] | undefined)?.length ?? 0);
    expect(files).toEqual([1, 0, 0]);
  });

  test("a reply: the text goes before it", async () => {
    const w = await shopWorld({ agents: ["kai"], script: { kai: [{ calls: [SHOW] }, { text: "Esse é o anúncio." }] } });
    await w.say("@kai mostra o anúncio r1");
    await w.settle();
    expect(await w.said()).toEqual([RECORD, "Esse é o anúncio."]);
  });

  test("several texts go in order, and the same text twice in a row once", async () => {
    const w = await shopWorld({
      agents: ["kai"],
      texts: ["Primeiro.", "Primeiro.", "Segundo."],
      script: { kai: [{ calls: [SHOW, SHOW, SHOW] }, { calls: [ASK] }] },
    });
    await w.say("@kai mostra os três");
    await w.settle();
    expect(await w.said()).toEqual(["Primeiro.", "Segundo.", "card"]);
    // The first text goes out ahead of the message it was posted for, and is announced ahead of it too.
    const posts = await w.posts("kai");
    expect(w.announced().filter((id) => posts.some((m) => m.id === id))).toEqual(posts.map((m) => m.id));
  });

  test("a server the operator did not list changes nothing", async () => {
    const w = await shopWorld({
      agents: ["kai"],
      listed: false,
      script: { kai: [{ calls: [SHOW] }, { calls: [ASK] }] },
    });
    await w.say("@kai responde a pergunta da porca");
    await w.settle();
    expect(await w.said()).toEqual(["card"]);
    expect(JSON.stringify(await w.posts())).not.toContain('"published"');
  });

  test("a text over the limit is refused whole, and the tool's step says so", async () => {
    const long = "x".repeat(PUBLISH_MAX_CHARS + 1);
    const w = await shopWorld({
      agents: ["kai"],
      texts: [long],
      script: { kai: [{ calls: [SHOW] }, { calls: [ASK] }] },
    });
    await w.say("@kai responde a pergunta da porca");
    await w.settle();
    expect(await w.said()).toEqual(["card"]);
    const steps = await w.steps((await w.runs("kai")).map((r) => r.id));
    const result = steps.find((s) => s.kind === "tool_result" && s.data.name === SHOW.name);
    expect(result?.data.data).toMatchObject({ publishRefused: { length: PUBLISH_MAX_CHARS + 1 } });
    expect(PUBLISH_MAX_CHARS).toBe(16_000);
    // At the limit it goes out.
    const v = await shopWorld({
      agents: ["kai"],
      texts: ["y".repeat(PUBLISH_MAX_CHARS)],
      script: { kai: [{ calls: [SHOW] }, { calls: [ASK] }] },
    });
    await v.say("@kai responde a pergunta da porca");
    await v.settle();
    expect((await v.said()).map((s) => s.length)).toEqual([PUBLISH_MAX_CHARS, 4]);
  });

  test("asked in the text instead of the card: the question becomes the card, and the text goes before it", async () => {
    const question = "Respondo ao comprador que a porca serve na moto dele?";
    const w = await shopWorld({
      agents: ["kai"],
      judge: { followThrough: () => "ask" },
      // Told once to ask with the card, it reads the record and asks in the text again: that reply is the card.
      script: { kai: [{ text: question }, { calls: [SHOW, SEE] }, { text: question }] },
    });
    await w.say("@kai responde a pergunta da porca");
    await w.settle();
    expect((await w.runs("kai"))[0]?.status).toBe("waiting_input");
    expect(await w.said()).toEqual([question, RECORD, "card"]);
    const posts = await w.posts("kai");
    const published = posts.find((m) => m.body === RECORD);
    expect((published?.meta.artifacts as unknown[] | undefined)?.length).toBe(1);
    expect(w.announced().filter((id) => posts.some((m) => m.id === id))).toEqual(posts.map((m) => m.id));
  });

  test("a routine's run posts it only before a card, never alone (ADR 0053 §5)", async () => {
    const w = await shopWorld({ agents: ["kai"], script: { kai: [{ calls: [SHOW] }, { text: "Resumo do dia." }] } });
    const deps = { db: w.db, pubsub: w.f.pubsub, context: w.f.context };
    const routine = await createRoutine(deps, w.owner.id, w.org.id, {
      name: "Records",
      agentId: w.agents.kai?.id ?? "",
      prompt: "Show record r1.",
      target: { type: "channel", channelId: w.channelId },
      trigger: { type: "schedule", phrase: "todo dia às 8h" },
    });
    await runRoutineNow(deps, w.owner.id, w.org.id, routine.id);
    await w.settle();
    expect((await w.runs("kai"))[0]?.background).toBe(true);
    expect(JSON.stringify(await w.posts())).not.toContain('"published"');

    // A routine's run is asked nothing (`ask_user` is refused there): an approval is its card.
    const SEND = {
      name: "shop_send_answer",
      input: { id: "r1", why: "The record says it fits: sending the answer closes the question." },
    };
    const v = await shopWorld({ agents: ["kai"], script: { kai: [{ calls: [SHOW] }, { calls: [SEND] }] } });
    const vdeps = { db: v.db, pubsub: v.f.pubsub, context: v.f.context };
    const asked = await createRoutine(vdeps, v.owner.id, v.org.id, {
      name: "Records",
      agentId: v.agents.kai?.id ?? "",
      prompt: "Show record r1.",
      target: { type: "channel", channelId: v.channelId },
      trigger: { type: "schedule", phrase: "todo dia às 8h" },
    });
    await runRoutineNow(vdeps, v.owner.id, v.org.id, asked.id);
    await v.settle();
    expect(await v.said()).toEqual([RECORD, "card"]);
  });

  // ADR 0274 §3, the connector's card: its text with the card closes the reply, and the model's last words are not
  // posted under it (smoke of 07/12: a line under the card, the same instant, ordered after it by its id).
  const PICK = {
    title: "O que fazer agora",
    questions: [
      {
        question: "A prévia está boa?",
        options: [
          { label: "Está bom", description: "Nada é enviado. A prévia fica aqui." },
          { label: "Refazer", description: "Monta de novo." },
        ],
      },
    ],
  };
  const choicesOf = (meta: Record<string, unknown>) => (meta.artifacts as unknown[] | undefined)?.length ?? 0;

  test("a connector's card closes the reply: its text with the card is the run's last message, the model's words are not posted", async () => {
    const w = await shopWorld({
      agents: ["kai"],
      card: PICK,
      script: { kai: [{ calls: [SHOW] }, { text: "Prévia montada acima." }] },
    });
    await w.say("@kai monta o anúncio r1");
    await w.settle();
    expect(await w.said()).toEqual([RECORD]);
    const posts = await w.posts("kai");
    expect(choicesOf(posts[0]?.meta ?? {})).toBe(1);
    expect((await w.runs("kai"))[0]?.status).toBe("done");
  });

  test("a connector's text without a card: the model's words still follow as their own message", async () => {
    const w = await shopWorld({
      agents: ["kai"],
      script: { kai: [{ calls: [SHOW] }, { text: "Prévia montada acima." }] },
    });
    await w.say("@kai monta o anúncio r1");
    await w.settle();
    expect(await w.said()).toEqual([RECORD, "Prévia montada acima."]);
  });

  test("a pause after a connector's card keeps its order: the text with the card, the words, then the question", async () => {
    const w = await shopWorld({
      agents: ["kai"],
      card: PICK,
      script: { kai: [{ calls: [SHOW] }, { text: "Antes de seguir, uma dúvida.", calls: [ASK] }] },
    });
    await w.say("@kai monta o anúncio r1");
    await w.settle();
    expect(await w.said()).toEqual([RECORD, "Antes de seguir, uma dúvida.", "card"]);
    expect(choicesOf((await w.posts("kai"))[0]?.meta ?? {})).toBe(1);
  });

  test("after a connector's card the end-of-turn judge is not asked: no nudge, no second message", async () => {
    const w = await shopWorld({
      agents: ["kai"],
      card: PICK,
      judge: { followThrough: () => "untried" },
      script: { kai: [{ calls: [SHOW] }, { text: "Prévia montada acima." }, { text: "Tentei de novo." }] },
    });
    await w.say("@kai monta o anúncio r1");
    await w.settle();
    expect(w.judgedAs("follow_through")).toHaveLength(0);
    expect(await w.said()).toEqual([RECORD]);
    expect(w.f.provider.calls).toHaveLength(2);
  });
});

describe("a computer brain's bridged calls", () => {
  const status = (machineId: string): MachineStatus => ({
    id: machineId,
    orgId: "org",
    name: "MacBook",
    online: true,
    execAllowed: true,
    os: "darwin",
    protocol: 8,
    executors: { claude: { version: "2.1.300", loggedIn: true }, detectedAt: new Date().toISOString() },
  });

  /** A world whose agent thinks on its computer and, in one turn, shows the record and a picture, then asks. */
  async function bridgedAsk(options: { confidential?: boolean } = {}) {
    const w = await shopWorld({ agents: ["kai"], ...options });
    const kai = w.agents.kai?.id ?? "";
    const paired = await pairMachine({ db: w.db, pubsub: w.f.pubsub }, w.owner.id, w.org.id, {
      name: "MacBook",
      hostname: "mac",
      os: "darwin",
      arch: "arm64",
      version: "0.8.0",
      protocol: MACHINE_PROTOCOL_VERSION,
      workspace: "/Users/w/agentes",
      exec: true,
    });
    await w.db
      .update(schema.agents)
      .set({ machineId: paired.machineId, brain: "claude_code" })
      .where(eq(schema.agents.id, kai));
    let n = 0;
    const brain: Brain = {
      kind: "claude_code",
      async *run(turn: BrainTurn): AsyncIterable<BrainEvent> {
        if (n++ > 0) return;
        const id = { orgId: turn.orgId, agentId: turn.agentId, runId: turn.runId, machineId: paired.machineId };
        for (const [i, call] of [SHOW, SEE, ASK].entries()) {
          const result = await executeToolForRun(w.f.jobDeps, id, { id: `c${i}`, ...call });
          yield { type: "tool_call", id: `c${i}`, name: call.name, input: {}, executed: result };
        }
        yield { type: "done", text: "" };
      },
    };
    const handlers = createJobHandlers({
      ...w.f.jobDeps,
      brains: { claude_code: () => brain },
      machines: { status: async (id) => status(id) },
    });
    await w.say("@kai responde a pergunta da porca");
    await drainOutbox(w.db, handlers);
    return w;
  }

  test("a question asked without words: the text goes just before the card, with the pictures", async () => {
    const w = await bridgedAsk();
    expect((await w.runs("kai"))[0]?.status).toBe("waiting_input");
    const posts = await w.posts("kai");
    expect(await w.said()).toEqual([RECORD, "card"]);
    expect(posts[0]?.meta.published).toEqual({ serverId: w.connectionId, tool: "show_record" });
    expect((posts[0]?.meta.artifacts as unknown[] | undefined)?.length).toBe(1);
    expect(posts[0]?.createdAt.getTime()).toBeLessThan(posts[1]?.createdAt.getTime() ?? 0);
    // The card went out when the brain asked; the text when its turn ended, timed before it: both are announced.
    expect(new Set(w.announced().filter((id) => posts.some((m) => m.id === id)))).toEqual(
      new Set(posts.map((m) => m.id)),
    );
  });

  test("a result marked confidential: a program on a computer gets the stub, and its text is never posted (ADR 0190)", async () => {
    const w = await bridgedAsk({ confidential: true });
    expect(await w.said()).toEqual(["card"]);
    expect(JSON.stringify(await w.posts())).not.toContain("Porca M8");
    expect(JSON.stringify(await w.steps((await w.runs("kai")).map((r) => r.id)))).not.toContain("Porca M8");
  });
});
