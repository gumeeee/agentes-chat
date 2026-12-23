import { afterEach, describe, expect, test } from "bun:test";
import { eq, schema, sql } from "@agenteschat/db";
import type { ModelRequest } from "@agenteschat/providers";
import { systemText } from "@agenteschat/providers";
import {
  addChannelMember,
  buildRunContext,
  consolidateItem,
  consolidateOrg,
  createArtifact,
  createChannel,
  drainOutbox,
  listArtifacts,
  listMessages,
  OLDER_MESSAGES_NOTE,
  openDm,
  ownConversationFor,
  peopleAllIn,
  postPersonMessage,
  requesterSharedChannels,
  retrieveForRun,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

const toolResults = async () =>
  (await f.db.select().from(schema.agentRunSteps))
    .filter((s) => s.kind === "tool_result")
    .map((s) => s.data as { name: string; content: string; isError: boolean });

describe("work done in other conversations", () => {
  test("a report made in the DM shows up in #general for the same person, and share_artifact brings it", async () => {
    let originalId = "";
    const prompts: Record<string, string> = {};
    f = await setup({
      artifactTools: true,
      reply: (req: ModelRequest) => {
        const last = JSON.stringify(req.messages.at(-1)?.content);
        if (last.includes("tool_result")) return { chunks: ["Pronto."] };
        if (last.includes("monta um relatorio")) {
          return {
            chunks: [],
            toolUses: [
              {
                name: "create_artifact",
                input: { title: "Relatório semanal de visitas", kind: "document", markdown: "# Visitas\n120" },
              },
            ],
          };
        }
        // Bob's turn also holds Ana's earlier message (consecutive user messages merge): match his first.
        if (last.includes("pdf da ana")) {
          prompts.bob = systemText(req.system ?? "");
          return { chunks: [], toolUses: [{ name: "share_artifact", input: { artifact_id: originalId } }] };
        }
        if (last.includes("aquele pdf")) {
          prompts.ana = systemText(req.system ?? "");
          return { chunks: [], toolUses: [{ name: "share_artifact", input: { artifact_id: originalId } }] };
        }
        return { chunks: ["ok"] };
      },
    });
    const deps = { db: f.db, pubsub: f.pubsub };
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    await postPersonMessage(deps, f.owner.id, f.org.id, dm.id, { body: "pega as visitas e monta um relatorio em pdf" });
    await drainOutbox(f.db, f.handlers);
    const [original] = await f.db.select().from(schema.artifacts);
    expect(original).toMatchObject({ channelId: dm.id, title: "Relatório semanal de visitas" });
    originalId = original?.id ?? "";

    // Same person, in #general: the block shows the DM work, and the file comes over as a copy here.
    await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "@dev manda aqui aquele pdf que tu gerou pra mim no privado",
    });
    await drainOutbox(f.db, f.handlers);
    expect(prompts.ana).toContain("# Your recent work with ana in other conversations");
    expect(prompts.ana).toContain('- DM with ana, 0 min ago: create_artifact → Saved "Relatório semanal de visitas"');
    expect(prompts.ana).toContain(originalId);
    expect(prompts.ana).toContain('"no privado"');
    const shared = (await toolResults()).find((r) => r.name === "share_artifact");
    expect(shared).toMatchObject({ isError: false });
    expect(shared?.content).toContain("bringing it over from our DM");
    const copies = (await f.db.select().from(schema.artifacts)).filter((a) => a.channelId === f.general.id);
    expect(copies.map((a) => a.title)).toEqual(["Relatório semanal de visitas"]);
    const reply = (await listMessages(f.db, f.owner.id, f.org.id, f.general.id)).at(-1);
    expect(reply?.meta.artifacts).toEqual([{ id: copies[0]?.id, version: 1, title: "Relatório semanal de visitas" }]);
    const audit = await f.db.select().from(schema.auditLog);
    expect(audit.find((a) => a.action === "artifact.shared")).toMatchObject({
      actorType: "agent",
      targetId: originalId,
      details: { fromChannelId: dm.id, toChannelId: f.general.id, copyId: copies[0]?.id },
    });

    // Someone who isn't in that DM: nothing from it in the prompt, and sharing it is refused.
    const bob = await addMember(f.db, f.org.id, "member", "bob");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bob.id });
    await postPersonMessage(deps, bob.id, f.org.id, f.general.id, { body: "@dev me manda o pdf da ana" });
    await drainOutbox(f.db, f.handlers);
    expect(prompts.bob).not.toContain("DM with");
    expect(prompts.bob).not.toContain(originalId);
    const refused = (await toolResults()).filter((r) => r.name === "share_artifact").at(-1);
    expect(refused).toMatchObject({ isError: true });
    expect(refused?.content).toContain("not found");
    expect((await f.db.select().from(schema.artifacts)).length).toBe(2);
  });
});

describe("what stays in a DM", () => {
  test("the DM's work shows in a channel only while everyone there is in that DM; files still come when asked", async () => {
    const prompts: string[] = [];
    f = await setup({
      artifactTools: true,
      reply: (req: ModelRequest) => {
        const last = JSON.stringify(req.messages.at(-1)?.content);
        prompts.push(systemText(req.system ?? ""));
        if (last.includes("tool_result")) return { chunks: ["Pronto."] };
        if (last.includes("monta um relatorio")) {
          return {
            chunks: [],
            toolUses: [
              {
                name: "create_artifact",
                input: { title: "Relatório de salários", kind: "document", markdown: "# Salários\n120" },
              },
            ],
          };
        }
        return { chunks: ["ok"] };
      },
    });
    const deps = { db: f.db, pubsub: f.pubsub };
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    await postPersonMessage(deps, f.owner.id, f.org.id, dm.id, { body: "monta um relatorio dos salários" });
    await drainOutbox(f.db, f.handlers);
    const bob = await addMember(f.db, f.org.id, "member", "bob");
    await addChannelMember(f.db, f.owner.id, f.org.id, f.general.id, { userId: bob.id });

    await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, { body: "@dev bom dia" });
    await drainOutbox(f.db, f.handlers);
    expect(prompts.at(-1)).not.toContain("in other conversations");
    expect(prompts.at(-1)).not.toContain("Relatório de salários");
    expect(prompts.at(-1)).toContain("What a person tells you in a DM stays in that DM");

    // The same person still reaches their file when they ask for it.
    const [report] = await f.db.select().from(schema.artifacts);
    expect(
      (
        await listArtifacts(f.db, { type: "agent", agentId: f.agent.id, channelId: f.general.id }, f.org.id, {
          requesterUserId: f.owner.id,
        })
      ).map((a) => a.id),
    ).toContain(report?.id ?? "");
  });

  test("an administrator outside a private channel reads it too: a DM between others stays out of it", async () => {
    const prompts: string[] = [];
    f = await setup({
      artifactTools: true,
      reply: (req: ModelRequest) => {
        const last = JSON.stringify(req.messages.at(-1)?.content);
        prompts.push(systemText(req.system ?? ""));
        if (last.includes("tool_result")) return { chunks: ["Pronto."] };
        if (last.includes("monta um relatorio")) {
          return {
            chunks: [],
            toolUses: [
              {
                name: "create_artifact",
                input: { title: "Relatório de salários", kind: "document", markdown: "# Salários\n120" },
              },
            ],
          };
        }
        return { chunks: ["ok"] };
      },
    });
    const deps = { db: f.db, pubsub: f.pubsub };
    const ana = await addMember(f.db, f.org.id, "member", "ana");
    const dm = await openDm(f.db, ana.id, f.org.id, { agentId: f.agent.id });
    await postPersonMessage(deps, ana.id, f.org.id, dm.id, { body: "monta um relatorio dos salários" });
    await drainOutbox(f.db, f.handlers);

    // Only ana and the agent are in it; the owner, an administrator, reads it without being a member.
    const room = await createChannel(f.db, f.owner.id, f.org.id, { name: "folha", visibility: "private" });
    await addChannelMember(f.db, f.owner.id, f.org.id, room.id, { userId: ana.id });
    await addChannelMember(f.db, f.owner.id, f.org.id, room.id, { agentId: f.agent.id });
    await f.db
      .delete(schema.channelMembers)
      .where(sql`${schema.channelMembers.channelId} = ${room.id} and ${schema.channelMembers.userId} = ${f.owner.id}`);
    expect(await peopleAllIn(f.db, f.org.id, room.id, dm.id)).toBe(false);

    const before = prompts.length;
    await postPersonMessage(deps, ana.id, f.org.id, room.id, { body: "@dev bom dia" });
    await drainOutbox(f.db, f.handlers);
    expect(prompts.length).toBeGreaterThan(before);
    expect(prompts.at(-1)).not.toContain("in other conversations");
    expect(prompts.at(-1)).not.toContain("Relatório de salários");

    // The other way round, only ana reads her DM and she reads the room: the room's work may show in the DM.
    expect(await peopleAllIn(f.db, f.org.id, dm.id, room.id)).toBe(true);
  });
});

test("said in a DM, kept 'everywhere': it reaches that person's runs, never someone else's", async () => {
  f = await setup({
    contextTools: true,
    reply: (req: ModelRequest) => {
      const last = JSON.stringify(req.messages.at(-1)?.content);
      if (last.includes("tool_result")) return { chunks: ["Combinado."] };
      if (last.includes("guarda isso"))
        return {
          chunks: [],
          toolUses: [
            {
              name: "remember",
              input: { content: "A viagem de outubro não pode chegar à equipe.", kind: "preference", everywhere: true },
            },
          ],
        };
      return { chunks: ["ok"] };
    },
  });
  const deps = { db: f.db, pubsub: f.pubsub };
  const bob = await addMember(f.db, f.org.id, "member", "bob");
  const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
  await postPersonMessage(deps, f.owner.id, f.org.id, dm.id, { body: "guarda isso: a viagem fica entre a gente" });
  await drainOutbox(f.db, f.handlers);
  const [kept] = await f.db.select().from(schema.contextItems);
  expect(kept).toMatchObject({ scopeType: "person", scopeId: f.owner.id, channelIds: [] });
  const memoryFor = async (personId: string) =>
    (
      await retrieveForRun(f.context, {
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        text: "viagem de outubro",
        personIds: [personId],
      })
    ).text;
  expect(await memoryFor(f.owner.id)).toContain("viagem de outubro");
  expect(await memoryFor(bob.id)).not.toContain("viagem de outubro");
});

describe("memories from a DM", () => {
  const memory = {
    kind: "preference" as const,
    subject: "viagem",
    content: "A viagem de outubro não pode chegar à equipe.",
    trust: "high" as const,
    confidence: 0.95,
    evidence: [{ type: "human" as const, ref: "m", at: new Date().toISOString() }],
    createdByKind: "person" as const,
  };

  test("a strong one is never proposed: a proposal would show it to who decides, then to every run", async () => {
    f = await setup({});
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const inDm = { ...memory, orgId: f.org.id, agentId: f.agent.id, createdById: f.owner.id };
    await consolidateItem(f.db, { ...inDm, scopeType: "agent", scopeId: f.agent.id, channelIds: [dm.id] });
    await consolidateItem(f.db, { ...inDm, subject: "outra", scopeType: "person", scopeId: f.owner.id });
    await consolidateItem(f.db, {
      ...inDm,
      subject: "canal",
      content: "O time prefere relatórios às sextas.",
      scopeType: "agent",
      scopeId: f.agent.id,
      channelIds: [f.general.id],
    });
    await f.db.update(schema.contextItems).set({ relevance: 1, verified: true });
    await consolidateOrg(f.context, f.org.id);
    const proposed = await f.db.select().from(schema.contextProposals);
    expect(proposed.map((p) => p.proposedText)).toEqual([expect.stringContaining("relatórios às sextas")]);
  });

  test("two people's preferences on the same subject stay two", async () => {
    f = await setup({});
    const bob = await addMember(f.db, f.org.id, "member", "bob");
    const of = (userId: string) => ({
      ...memory,
      orgId: f.org.id,
      agentId: f.agent.id,
      scopeType: "person" as const,
      scopeId: userId,
      createdById: userId,
    });
    await consolidateItem(f.db, of(f.owner.id));
    await consolidateItem(f.db, of(bob.id));
    const kept = await f.db.select().from(schema.contextItems);
    expect(kept.map((i) => i.scopeId).sort()).toEqual([f.owner.id, bob.id].sort());
  });
});

describe("list_artifacts for agents", () => {
  test("filters: mine, requester's conversations, query, kind, since; with origin and creator", async () => {
    f = await setup({ artifactTools: true });
    const bob = await addMember(f.db, f.org.id, "member", "bob");
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    // bob's private channel (ana is not in it), with the agent.
    const secret = await createChannel(f.db, bob.id, f.org.id, { name: "secret", visibility: "private" });
    await addChannelMember(f.db, f.owner.id, f.org.id, secret.id, { agentId: f.agent.id });
    const inDm = { type: "agent" as const, agentId: f.agent.id, channelId: dm.id };
    const inSecret = { type: "agent" as const, agentId: f.agent.id, channelId: secret.id };
    const inGeneral = { type: "agent" as const, agentId: f.agent.id, channelId: f.general.id };
    const report = await createArtifact(f.artifactDeps, inDm, f.org.id, {
      title: "Relatório de visitas",
      content: { kind: "document", markdown: "x" },
    });
    const plan = await createArtifact(f.artifactDeps, inSecret, f.org.id, {
      title: "Plano",
      content: { kind: "table", columns: ["a"], rows: [["1"]] },
    });
    const manual = await createArtifact(f.artifactDeps, { type: "person", userId: f.owner.id }, f.org.id, {
      title: "Manual",
      content: { kind: "document", markdown: "y" },
    });

    expect((await requesterSharedChannels(f.db, f.org.id, f.agent.id, f.owner.id)).sort()).toEqual(
      [f.general.id, dm.id].sort(),
    );
    const ids = (list: { id: string }[]) => list.map((a) => a.id).sort();
    // From #general on ana's behalf: her DM with the agent too, never the private channel she isn't in.
    expect(ids(await listArtifacts(f.db, inGeneral, f.org.id, { requesterUserId: f.owner.id }))).toEqual(
      [report.id, manual.id].sort(),
    );
    expect(ids(await listArtifacts(f.db, inGeneral, f.org.id))).toEqual([manual.id]);
    // On bob's behalf: his private channel with the agent, not ana's DM.
    expect(ids(await listArtifacts(f.db, inGeneral, f.org.id, { requesterUserId: bob.id }))).toEqual(
      [plan.id, manual.id].sort(),
    );
    expect(
      ids(
        await listArtifacts(f.db, inGeneral, f.org.id, {
          requesterUserId: f.owner.id,
          author: { type: "agent", id: f.agent.id },
        }),
      ),
    ).toEqual([report.id]);
    expect(ids(await listArtifacts(f.db, inSecret, f.org.id, { kind: "table" }))).toEqual([plan.id]);
    expect(ids(await listArtifacts(f.db, inGeneral, f.org.id, { requesterUserId: f.owner.id, q: "visitas" }))).toEqual([
      report.id,
    ]);
    const later = new Date(Date.now() + 60_000);
    expect(await listArtifacts(f.db, inGeneral, f.org.id, { requesterUserId: f.owner.id, since: later })).toEqual([]);

    // Through the tool: origin and creator on every line.
    const tool = (
      await f.tools?.list({
        db: f.db,
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: crypto.randomUUID(),
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
      })
    )?.find((t) => t.name === "list_artifacts");
    expect(tool).toBeDefined();
    const out = await tool?.execute(
      { createdByMe: true, visibleToRequester: false },
      {
        db: f.db,
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: crypto.randomUUID(),
        channelId: dm.id,
        threadRootId: crypto.randomUUID(),
        triggerMessageId: crypto.randomUUID(),
      },
    );
    expect(out?.content).toContain(`${report.id} "Relatório de visitas" (document, v1,`);
    expect(out?.content).toContain("from: here; created by @dev");
  });
});

describe("an agent that reads only its own conversation in a channel", () => {
  const MIN = 60_000;
  const ago = (ms: number) => new Date(Date.now() - ms);
  // Ids that are never an anchor (`historyStart`), so the cap alone decides what is kept.
  const plainId = () => `${crypto.randomUUID().slice(0, -6)}000001`;
  const say = (channelId: string, body: string, createdAt: Date, threadId?: string) =>
    f.db.insert(schema.messages).values({
      id: plainId(),
      orgId: f.org.id,
      channelId,
      threadId: threadId ?? null,
      authorType: "person",
      authorUserId: f.owner.id,
      body,
      createdAt,
    });
  const moveTo = (messageId: string, createdAt: Date) =>
    f.db.update(schema.messages).set({ createdAt }).where(eq(schema.messages.id, messageId));
  const ask = async (channelId: string, body: string, threadId?: string) => {
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, channelId, {
      body,
      ...(threadId ? { threadId } : {}),
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    if (!run) throw new Error("no run");
    return { msg, run };
  };
  const history = (ctx: { messages: unknown }) => JSON.stringify(ctx.messages);

  test("the list is read whole names only, comma separated and trimmed", () => {
    expect(ownConversationFor("", "dev")).toBe(false);
    expect(ownConversationFor("dev", "dev")).toBe(true);
    expect(ownConversationFor(" ops , dev ", "dev")).toBe(true);
    // A handle that is only part of a listed one is not listed.
    expect(ownConversationFor("devops", "dev")).toBe(false);
    expect(ownConversationFor("devops, ops", "dev")).toBe(false);
  });

  test("main timeline: the channel's last 10 minutes before the question, nothing older", async () => {
    f = await setup();
    await say(f.general.id, "mensagem de vinte minutos", ago(20 * MIN));
    await say(f.general.id, "mensagem de dois minutos", ago(2 * MIN));
    const { run } = await ask(f.general.id, "@dev e agora?");
    const own = await buildRunContext(f.db, run, f.agent, { maxMessages: 30, ownConversation: true });
    expect(history(own)).toContain("mensagem de dois minutos");
    expect(history(own)).not.toContain("mensagem de vinte minutos");
    expect(history(own)).toContain("@dev e agora?");
    // Without the option the whole channel stays.
    const all = await buildRunContext(f.db, run, f.agent, { maxMessages: 30 });
    expect(history(all)).toContain("mensagem de vinte minutos");
  });

  test("question in a thread: the window counts from the thread's root, and the thread is read whole", async () => {
    f = await setup();
    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "raiz do fio",
    });
    await moveTo(root.id, ago(30 * MIN));
    await say(f.general.id, "canal cinco minutos antes da raiz", ago(35 * MIN));
    await say(f.general.id, "canal vinte minutos antes da raiz", ago(50 * MIN));
    await say(f.general.id, "resposta antiga no fio", ago(29 * MIN), root.id);
    const { run } = await ask(f.general.id, "@dev continua daqui", root.id);
    const own = await buildRunContext(f.db, run, f.agent, { maxMessages: 30, ownConversation: true });
    expect(history(own)).toContain("canal cinco minutos antes da raiz");
    expect(history(own)).not.toContain("canal vinte minutos antes da raiz");
    expect(history(own)).toContain("raiz do fio");
    expect(history(own)).toContain("resposta antiga no fio");
    expect(history(own)).toContain("@dev continua daqui");
  });

  test("a run picked up later still reads its own conversation: the window counts from the question, not now", async () => {
    f = await setup();
    const { msg, run } = await ask(f.general.id, "@dev pergunta antiga");
    await moveTo(msg.id, ago(15 * MIN));
    await say(f.general.id, "cinco minutos antes da pergunta", ago(20 * MIN));
    await say(f.general.id, "quinze minutos antes da pergunta", ago(30 * MIN));
    const own = await buildRunContext(f.db, run, f.agent, { maxMessages: 30, ownConversation: true });
    expect(history(own)).toContain("cinco minutos antes da pergunta");
    expect(history(own)).not.toContain("quinze minutos antes da pergunta");
  });

  test("a direct conversation stays as it is: old messages, and older ones left out still count as cut", async () => {
    f = await setup();
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    for (let i = 0; i < 40; i++) await say(dm.id, `dm antiga ${i}`, ago((60 - i) * MIN));
    await say(dm.id, "dm de vinte minutos", ago(20 * MIN));
    const { run } = await ask(dm.id, "e aquilo?");
    const own = await buildRunContext(f.db, run, f.agent, { maxMessages: 30, ownConversation: true });
    expect(history(own)).toContain("dm de vinte minutos");
    expect(own.stats.earlierCut).toBe(true);
    const all = await buildRunContext(f.db, run, f.agent, { maxMessages: 30 });
    expect(history(own)).toBe(history(all));
  });

  test("messages left out by the window are not 'earlier messages'; a long thread still is", async () => {
    f = await setup();
    for (let i = 0; i < 40; i++) await say(f.general.id, `canal antigo ${i}`, ago((60 - i) * MIN));
    const { run } = await ask(f.general.id, "@dev resume");
    const opts = { maxMessages: 30, toolsAvailable: true };
    const own = await buildRunContext(f.db, run, f.agent, { ...opts, ownConversation: true });
    expect(own.stats.earlierCut).toBe(false);
    expect(systemText(own.system)).not.toContain(OLDER_MESSAGES_NOTE);
    expect(history(own)).not.toContain("canal antigo");
    const all = await buildRunContext(f.db, run, f.agent, opts);
    expect(all.stats.earlierCut).toBe(true);

    // A thread longer than the history is cut by its own length, window or not.
    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "fio comprido",
    });
    for (let i = 0; i < 31; i++) await say(f.general.id, `no fio ${i}`, ago((31 - i) * 1000), root.id);
    const { run: inThread } = await ask(f.general.id, "@dev e no fio?", root.id);
    const thread = await buildRunContext(f.db, inThread, f.agent, { ...opts, ownConversation: true });
    expect(thread.stats.earlierCut).toBe(true);
  });

  // Every part the option takes away is there: old channel messages, the channel's recent actions, this agent's work
  // elsewhere, the period summary's trigger (`earlierCut`) and the line on PDFs.
  const fullSetup = async () => {
    f = await setup({
      artifactTools: true,
      reply: (req: ModelRequest) => {
        const last = JSON.stringify(req.messages.at(-1)?.content);
        if (last.includes("tool_result")) return { chunks: ["Pronto."] };
        const made = /monta (relatorio [a-z]+)/.exec(last)?.[1];
        if (made)
          return {
            chunks: [],
            toolUses: [{ name: "create_artifact", input: { title: made, kind: "document", markdown: "# 1" } }],
          };
        return { chunks: ["ok"] };
      },
    });
    const deps = { db: f.db, pubsub: f.pubsub };
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    await postPersonMessage(deps, f.owner.id, f.org.id, dm.id, { body: "monta relatorio privado" });
    await drainOutbox(f.db, f.handlers);
    await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, { body: "@dev monta relatorio canal" });
    await drainOutbox(f.db, f.handlers);
    const root = await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, { body: "abre um fio" });
    await postPersonMessage(deps, f.owner.id, f.org.id, f.general.id, {
      body: "@dev monta relatorio fio",
      threadId: root.id,
    });
    await drainOutbox(f.db, f.handlers);
    for (let i = 0; i < 40; i++) await say(f.general.id, `canal antigo ${i}`, ago((60 - i) * MIN));
    return { dm, root };
  };
  const opts = { maxMessages: 30, toolsAvailable: true };

  test("an agent outside the list, or an empty list, gets the same context as before, byte for byte", async () => {
    const { dm, root } = await fullSetup();
    const main = await ask(f.general.id, "@dev manda o pdf");
    const before = await buildRunContext(f.db, main.run, f.agent, opts);
    // What this setup holds, so the comparison is not empty.
    const text = systemText(before.system);
    expect(text).toContain("# Recent actions in this channel");
    expect(text).toContain("# Your recent work with ana in other conversations");
    expect(text).toContain('When someone asks for a PDF of a document, share it: its card has "Download PDF".');
    expect(before.stats.earlierCut).toBe(true);
    expect(history(before)).toContain("canal antigo");
    const same = async (run: Parameters<typeof buildRunContext>[1], handles: string) => {
      const was = await buildRunContext(f.db, run, f.agent, opts);
      const now = await buildRunContext(f.db, run, f.agent, {
        ...opts,
        ownConversation: ownConversationFor(handles, f.agent.handle),
      });
      expect(systemText(now.system)).toBe(systemText(was.system));
      expect(history(now)).toBe(history(was));
      expect(now.stats.earlierCut).toBe(was.stats.earlierCut);
    };
    // "dev" is outside "devops": only part of a listed handle.
    const inThread = (await ask(f.general.id, "@dev e no fio?", root.id)).run;
    const inDm = (await ask(dm.id, "e no privado?")).run;
    for (const handles of ["", "devops", " ops , devops "]) {
      for (const run of [main.run, inThread, inDm]) await same(run, handles);
    }
    // Control: the listed agent gets a different context from the same setup.
    const listed = await buildRunContext(f.db, main.run, f.agent, {
      ...opts,
      ownConversation: ownConversationFor("ops, dev", f.agent.handle),
    });
    expect(history(listed)).not.toBe(history(before));
    expect(listed.stats.earlierCut).toBe(false);
  });

  test("in a channel it leaves out its work elsewhere, and in the main timeline the channel's recent actions", async () => {
    const { dm, root } = await fullSetup();
    const here = "# Recent actions in this channel";
    const inThisThread = "# Recent actions in this thread";
    const elsewhere = "# Your recent work with ana in other conversations";
    const own = { ...opts, ownConversation: true };
    const main = (await ask(f.general.id, "@dev manda o pdf")).run;
    const inThread = (await ask(f.general.id, "@dev e no fio?", root.id)).run;
    const inDm = (await ask(dm.id, "e no privado?")).run;
    const mainText = systemText((await buildRunContext(f.db, main, f.agent, own)).system);
    expect(mainText).not.toContain(here);
    expect(mainText).not.toContain(elsewhere);
    const threadText = systemText((await buildRunContext(f.db, inThread, f.agent, own)).system);
    expect(threadText).toContain(inThisThread);
    expect(threadText).not.toContain(elsewhere);
    const dmText = systemText((await buildRunContext(f.db, inDm, f.agent, own)).system);
    expect(dmText).toContain("# Recent actions in this DM");
    expect(dmText).toContain(elsewhere);
    // An agent outside the list keeps both.
    const outsideText = systemText((await buildRunContext(f.db, inThread, f.agent, opts)).system);
    expect(outsideText).toContain(inThisThread);
    expect(outsideText).toContain(elsewhere);
  });

  test("the line on sharing a document's PDF goes for a listed agent, in any conversation; the rest of it stays", async () => {
    f = await setup();
    const pdf = 'When someone asks for a PDF of a document, share it: its card has "Download PDF".';
    const rest = "To post in another channel, use `post_message`";
    const opts = { maxMessages: 30, toolsAvailable: true };
    const dm = await openDm(f.db, f.owner.id, f.org.id, { agentId: f.agent.id });
    const runs = [(await ask(f.general.id, "@dev manda o pdf")).run, (await ask(dm.id, "manda o pdf")).run];
    for (const run of runs) {
      const own = systemText((await buildRunContext(f.db, run, f.agent, { ...opts, ownConversation: true })).system);
      expect(own).not.toContain(pdf);
      expect(own).toContain(rest);
      expect(systemText((await buildRunContext(f.db, run, f.agent, opts)).system)).toContain(pdf);
    }
  });

  test("a question in the main timeline that quotes an agent's reply leaves out what that reply's run did", async () => {
    await fullSetup();
    const [reply] = await f.db
      .select()
      .from(schema.messages)
      .where(
        sql`${schema.messages.channelId} = ${f.general.id} and ${schema.messages.threadId} is null
          and ${schema.messages.agentRunId} is not null`,
      );
    if (!reply) throw new Error("no agent reply");
    const msg = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev manda esse em pdf",
      replyTo: reply.id,
    });
    const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, msg.id));
    if (!run) throw new Error("no run");
    const here = "# Recent actions in this channel";
    const own = systemText((await buildRunContext(f.db, run, f.agent, { ...opts, ownConversation: true })).system);
    expect(own).not.toContain(here);
    expect(systemText((await buildRunContext(f.db, run, f.agent, opts)).system)).toContain(here);
  });

  test("a full window still sets no earlier cut: only a long thread does", async () => {
    f = await setup();
    for (let i = 0; i < 40; i++) await say(f.general.id, `canal antigo ${i}`, ago((60 - i) * MIN));
    for (let i = 0; i < 35; i++) await say(f.general.id, `canal recente ${i}`, ago(9 * MIN - i * 10_000));
    const { run } = await ask(f.general.id, "@dev resume");
    const opts = { maxMessages: 30, toolsAvailable: true };
    const own = await buildRunContext(f.db, run, f.agent, { ...opts, ownConversation: true });
    expect(history(own)).toContain("canal recente 34");
    expect(history(own)).not.toContain("canal antigo");
    expect(own.stats.earlierCut).toBe(false);
    expect((await buildRunContext(f.db, run, f.agent, opts)).stats.earlierCut).toBe(true);
  });
});
