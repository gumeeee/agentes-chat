import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  CHOICES_META_KEY,
  type ConnectorDeps,
  connectCustomServer,
  createBlockToolSource,
  createConnectorToolSource,
  createRoutine,
  mcpSessionOver,
  PUBLISH_META_KEY,
  runRoutineNow,
  saveCustomTools,
  type ToolSource,
} from "../src";
import { closeWorlds, type WorldOptions, world } from "./autonomy/harness";

// Delta 2026-12-04 c, opção 2 (TRF-32 a TRF-34): a listed server's result may carry a card (`chat.agentes/choices`,
// the ask_choices input). The run makes it with its own ask_choices, after the published text, without the model;
// only where a person can pick, only from a listed server, only if valid, and never twice in a run.

setDefaultTimeout(30_000);
afterEach(closeWorlds);

const HOST = "ads.example.com:8443";
const TEXT = "Relatório de 04/12:\n- Vendas: R$ 77.430,91 (+31%)";
const CARD = {
  title: "O que fazer agora",
  questions: [
    {
      question: "O que você quer ver depois dos totais?",
      options: [
        { label: "Ver os 10 que mais caíram", description: "Os anúncios que mais perderam vendas." },
        { label: "Planilha e PDF", description: "O arquivo completo do último relatório." },
      ],
    },
  ],
};
const TOTALS = { name: "ads_totals", input: {} };

async function adsWorld(options: WorldOptions & { listed?: boolean; card?: unknown; error?: boolean }) {
  let connectors: ToolSource | null = null;
  let blocks: ToolSource | null = null;
  const lazy = (name: string, get: () => ToolSource | null): ToolSource => ({
    name,
    tools: (ctx) => get()?.tools(ctx) ?? Promise.resolve([]),
  });
  const w = await world({
    ...options,
    setup: { ...options.setup, toolSources: [lazy("connectors", () => connectors), lazy("blocks", () => blocks)] },
  });
  blocks = createBlockToolSource(w.f.artifactDeps);
  const connect = async () => {
    const server = new McpServer({ name: "fake-ads", version: "1" });
    server.registerTool(
      "totals",
      { description: "Totals", inputSchema: { all: z.boolean().optional() } },
      async () => ({
        content: [{ type: "text", text: "totals" }],
        ...(options.error ? { isError: true } : {}),
        _meta: {
          [PUBLISH_META_KEY]: { text: TEXT },
          ...("card" in options ? { [CHOICES_META_KEY]: options.card } : {}),
        },
      }),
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
    serverUrl: `https://${HOST}/mcp`,
    apiKey: "test-key",
    label: "Ads",
  });
  if (started.status !== "connected") throw new Error(`expected connected, got ${started.status}`);
  await saveCustomTools(deps, w.owner.id, w.org.id, started.server.id, {
    label: "Ads",
    tools: [{ name: "totals", access: "read", label: "Totals" }],
  });
  connectors = createConnectorToolSource({
    ...deps,
    callerIdentity: options.listed === false ? new Map() : new Map([[HOST, "test-secret-".padEnd(32, "x")]]),
  });
  const cards = async () =>
    w.db
      .select()
      .from(schema.artifacts)
      .where(and(eq(schema.artifacts.orgId, w.org.id), eq(schema.artifacts.kind, "choices")));
  return { ...w, cards };
}

const artifactIds = (meta: Record<string, unknown>) =>
  ((meta.artifacts as { id: string }[] | undefined) ?? []).map((a) => a.id);

describe("a listed server's card", () => {
  test("choices meta cria cartão: one card after the published text, with no ask_choices from the model", async () => {
    const w = await adsWorld({ agents: ["kai"], card: CARD, script: { kai: [{ calls: [TOTALS] }, { text: "" }] } });
    await w.say("@kai como foram as vendas ontem?");
    await w.settle();
    const cards = await w.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]?.title).toBe("O que fazer agora");
    const posts = await w.posts("kai");
    expect(posts[0]?.body).toBe(TEXT);
    expect(artifactIds(posts[0]?.meta ?? {})).toEqual([cards[0]?.id ?? "-"]);
    const calls = JSON.stringify(w.f.provider.calls.map((c) => c.request.messages));
    expect(calls).not.toContain('"name":"ask_choices"');
    // The model is told the card is already there, so it does not make another.
    expect(calls).toContain("card is already in your reply");
    // Smoke B2d (Tráfego GL, 05/12): with only "don't call ask_choices" the model went on calling other agents.
    // The note ends the turn as ask_choices does, after the connector's <external_data> block.
    const result = JSON.stringify(w.f.provider.calls.at(-1)?.request.messages);
    expect(result).toMatch(
      /<\/external_data>[^<]*don't call ask_choices for it\. Their pick reaches you as their next message: end your turn now\./,
    );
  });

  test("ask_choices depois não duplica: the model's own card in the same run makes no second one", async () => {
    const w = await adsWorld({
      agents: ["kai"],
      card: CARD,
      script: { kai: [{ calls: [TOTALS] }, { calls: [{ name: "ask_choices", input: CARD }] }, { text: "" }] },
    });
    await w.say("@kai como foram as vendas ontem?");
    await w.settle();
    expect(await w.cards()).toHaveLength(1);
  });

  test("ask_choices antes não duplica: the model's own card first, then the connector's card is dropped", async () => {
    const w = await adsWorld({
      agents: ["kai"],
      card: CARD,
      script: { kai: [{ calls: [{ name: "ask_choices", input: CARD }] }, { calls: [TOTALS] }, { text: "" }] },
    });
    await w.say("@kai como foram as vendas ontem?");
    await w.settle();
    expect(await w.cards()).toHaveLength(1);
  });

  test("dois resultados com cartão no mesmo run: only the first connector card is made, the second is dropped", async () => {
    const again = { name: "ads_totals", input: { all: true } };
    const w = await adsWorld({
      agents: ["kai"],
      card: CARD,
      script: { kai: [{ calls: [TOTALS] }, { calls: [again] }, { text: "" }] },
    });
    await w.say("@kai como foram as vendas ontem?");
    await w.settle();
    // Both calls ran: what is dropped is the second card, not the second call.
    const steps = await w.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.kind, "tool_result"));
    expect(steps.filter((s) => (s.data as { name?: string }).name === "ads_totals")).toHaveLength(2);
    expect(await w.cards()).toHaveLength(1);
  });

  test("sem chave, dois ask_choices do modelo seguem como hoje: two cards, nothing blocked", async () => {
    const ask = { calls: [{ name: "ask_choices", input: CARD }] };
    const w = await adsWorld({ agents: ["kai"], script: { kai: [ask, { calls: [TOTALS] }, ask, { text: "" }] } });
    await w.say("@kai como foram as vendas ontem?");
    await w.settle();
    expect(await w.cards()).toHaveLength(2);
  });

  test("resultado com erro não cria: a connector's failed call makes no card, even with the card key", async () => {
    const w = await adsWorld({
      agents: ["kai"],
      card: CARD,
      error: true,
      script: { kai: [{ calls: [TOTALS] }, { text: "" }] },
    });
    await w.say("@kai como foram as vendas ontem?");
    await w.settle();
    expect(await w.cards()).toHaveLength(0);
  });

  test("choices meta inválido não cria: a card the ask_choices schema refuses is dropped, the text goes the same", async () => {
    const seven = { ...CARD, questions: [{ ...CARD.questions[0], options: Array(7).fill({ label: "x" }) }] };
    for (const card of [seven, { ...CARD, extra: 1 }, "not a card"]) {
      const w = await adsWorld({ agents: ["kai"], card, script: { kai: [{ calls: [TOTALS] }, { text: "" }] } });
      await w.say("@kai como foram as vendas ontem?");
      await w.settle();
      expect(await w.cards()).toHaveLength(0);
      expect((await w.posts("kai"))[0]?.body).toBe(TEXT);
    }
  });

  test("servidor não listado não cria: an unlisted server's card is ignored", async () => {
    const w = await adsWorld({
      agents: ["kai"],
      listed: false,
      card: CARD,
      script: { kai: [{ calls: [TOTALS] }, { text: "Vendas ok." }] },
    });
    await w.say("@kai como foram as vendas ontem?");
    await w.settle();
    expect(await w.cards()).toHaveLength(0);
  });

  test("choices meta sem pessoa não cria: a routine's run makes no card (nobody picks)", async () => {
    const w = await adsWorld({
      agents: ["kai"],
      card: CARD,
      script: { kai: [{ calls: [TOTALS] }, { text: "Resumo." }] },
    });
    const deps = { db: w.db, pubsub: w.f.pubsub, context: w.f.context };
    const routine = await createRoutine(deps, w.owner.id, w.org.id, {
      name: "Totais",
      agentId: w.agents.kai?.id ?? "",
      prompt: "Totais da semana.",
      target: { type: "channel", channelId: w.channelId },
      trigger: { type: "schedule", phrase: "todo dia às 8h" },
    });
    await runRoutineNow(deps, w.owner.id, w.org.id, routine.id);
    await w.settle();
    expect((await w.runs("kai"))[0]?.background).toBe(true);
    expect(await w.cards()).toHaveLength(0);
    // The connector's result goes on whole: no card to make is not an error.
    const results = (await w.db.select().from(schema.agentRunSteps))
      .filter((s) => s.kind === "tool_result")
      .map((s) => s.data as { name: string; content: string; isError: boolean });
    expect(results.find((r) => r.name === "ads_totals")).toMatchObject({ isError: false, content: "totals" });
  });

  test("sem chave igual a hoje: a server without the card key leaves the model's ask_choices as it was", async () => {
    const w = await adsWorld({
      agents: ["kai"],
      script: { kai: [{ calls: [TOTALS] }, { calls: [{ name: "ask_choices", input: CARD }] }, { text: "" }] },
    });
    await w.say("@kai como foram as vendas ontem?");
    await w.settle();
    expect(await w.cards()).toHaveLength(1);
    expect(JSON.stringify(w.f.provider.calls.map((c) => c.request.messages))).not.toContain(
      "card is already in your reply",
    );
  });
});

// plataforma-ferramentas (PLF-01), pelo run de verdade: o juiz não diz "sim" a nenhum grupo, e o do conector entra.
test("conector sempre carregado num run: the custom connector's group is kept even when the judge loads nothing", async () => {
  const w = await adsWorld({
    agents: ["kai"],
    setup: { toolsOnDemand: true },
    script: { kai: [{ calls: [TOTALS] }, { text: "ok" }] },
  });
  await w.say("@kai como foram as vendas ontem?");
  await w.settle();
  const [context] = await w.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.kind, "context"));
  const groups = context?.data.toolGroups as { kept?: string[]; groups?: string[] } | undefined;
  expect(groups?.kept?.some((g) => g.startsWith("custom:"))).toBe(true);
  expect(JSON.stringify(w.f.provider.calls[0]?.request.tools?.map((t) => t.name))).toContain("ads_totals");
});
