import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import { type ModelRequest, systemText, textOf } from "@agenteschat/providers";
import {
  addRunStep,
  afterTurnDone,
  consolidateOrg,
  createAgent,
  decideApproval,
  enableCaches,
  ensureRightHand,
  grantedScopeKeys,
  insertMessage,
  learnRun,
  postPersonMessage,
  RIGHT_HAND,
  recordContextUse,
  reflectThread,
  shareAcrossAgents,
  type ToolContext,
  writesMemory,
} from "../src";
import { setup as baseSetup, type Fixture } from "./fixtures";

// ADR 0120: the learning jobs keep memory only for an agent that may use `remember` (its "Lembrar" access).

let f: Fixture;
afterEach(() => {
  enableCaches(false);
  return f?.close();
});

const isLearn = (system: string) => system.includes("You keep the memory of an AI agent");
let learnOutput: { items: unknown[]; skill_fixes: unknown[] } = { items: [], skill_fixes: [] };

const isReflect = (req: ModelRequest) => systemText(req.system).includes("shared memory");
const isPromotion = (system: string) => system.includes("saved how-to notes into one reusable skill");
const skillOutput = { name: "northwind-api", description: "Calls the Northwind API.", body: "1. GET the models." };
/** The ref (m1, m2…) of the reflect prompt's line containing `text`. */
const refOf = (req: ModelRequest, text: string) =>
  textOf(req.messages[0]?.content ?? "")
    .split("\n")
    .find((l) => l.includes(text))
    ?.split(" ")[0] ?? "m0";
/** What a thread usually teaches: a lesson about each agent named, a team fact, an entity. */
let lessonsAbout = ["dev"];
const reflectOutput = (req: ModelRequest) => ({
  summary: "Ana asked for the release notes.",
  items: [
    ...lessonsAbout.map((handle) => ({
      kind: "lesson",
      subject: `${handle} notes`,
      content: `@${handle} writes the release notes in Portuguese.`,
      confidence: 0.9,
      sources: [refOf(req, "release notes")],
      about_agent: handle,
      scope: "agent",
    })),
    {
      kind: "fact",
      subject: "release day",
      content: "Releases go out on Fridays.",
      confidence: 0.9,
      sources: [refOf(req, "release notes")],
      about_agent: "",
      scope: "team",
    },
  ],
  entities: [{ name: "release notes", type: "document", note: "Written in Portuguese.", sources: [] }],
});
const reflectCalls = () => f.provider.calls.filter((c) => isReflect(c.request)).length;
const reflections = () => f.db.select().from(schema.threadReflections);

const setup = () => {
  lessonsAbout = ["dev"];
  learnOutput = { items: [], skill_fixes: [] };
  return baseSetup({
    contextTools: true,
    skillTools: true,
    reply: (req) =>
      isLearn(systemText(req.system))
        ? { chunks: [JSON.stringify(learnOutput)] }
        : isReflect(req)
          ? { chunks: [JSON.stringify(reflectOutput(req))] }
          : isPromotion(systemText(req.system))
            ? { chunks: [JSON.stringify(skillOutput)] }
            : { chunks: ["ok"] },
  });
};

const grant = (agentId: string, scope: string) =>
  f.db.insert(schema.agentScopes).values({ orgId: f.org.id, agentId, scope });
const revoke = (agentId: string, scope: string) =>
  f.db
    .delete(schema.agentScopes)
    .where(and(eq(schema.agentScopes.agentId, agentId), eq(schema.agentScopes.scope, scope)));

const items = () => f.db.select().from(schema.contextItems).where(eq(schema.contextItems.orgId, f.org.id));
const learnCalls = () => f.provider.calls.filter((c) => isLearn(systemText(c.request.system))).length;

/** A finished run of the agent in `general`, answering a person. */
async function personRun(body: string) {
  const msg = await insertMessage(f.db, {
    orgId: f.org.id,
    channelId: f.general.id,
    author: { type: "person", userId: f.owner.id },
    body,
  });
  const [run] = await f.db
    .insert(schema.agentRuns)
    .values({
      orgId: f.org.id,
      agentId: f.agent.id,
      channelId: f.general.id,
      threadRootId: msg.id,
      triggerMessageId: msg.id,
      trigger: "mention",
      hop: 1,
      status: "done",
    })
    .returning();
  if (!run) throw new Error("no run");
  return run;
}

/** What a turn usually teaches: the agent's own note, a person's preference, a workspace fact. */
const lessons = () => ({
  items: [
    ["team", "The launch is on Friday."],
    ["workspace", "Marketing owns the launch post."],
    ["person", "Ana tells the team about date changes."],
  ].map(([scope, content]) => ({
    kind: "fact",
    scope,
    about_person: scope === "person" ? "owner" : "",
    title: content,
    content,
    refs: ["m1"],
  })),
  skill_fixes: [],
});

describe("writesMemory", () => {
  test("writesMemory follows the tools' access, read fresh", async () => {
    f = await setup();
    const may = () => writesMemory(f.db, f.org.id, f.agent.id);
    // A new agent gets "Lembrar" by default.
    expect(await may()).toBe(true);
    // Warm the cache the tools read (the server's, on here), then take the access away without telling it: the jobs
    // see it at once.
    enableCaches(true);
    expect((await grantedScopeKeys(f.db, f.org.id, f.agent.id)).has("builtin|memory:write")).toBe(true);
    await revoke(f.agent.id, "memory:write");
    expect((await grantedScopeKeys(f.db, f.org.id, f.agent.id)).has("builtin|memory:write")).toBe(true);
    expect(await may()).toBe(false);
    enableCaches(false);
    // "All tools" includes it; a deny of `remember` wins over everything.
    await grant(f.agent.id, "*");
    expect(await may()).toBe(true);
    await grant(f.agent.id, "deny:remember");
    expect(await may()).toBe(false);
  });
});

describe("context.learn", () => {
  test("learn with memory:write saves what the run taught", async () => {
    f = await setup();
    const run = await personRun("@dev the launch moved to Friday, Marketing posts it");
    learnOutput = lessons();
    const out = await learnRun(f.context, { orgId: f.org.id, runId: run.id });
    expect(out.skipped).toBeUndefined();
    expect(out.saved.length).toBeGreaterThan(0);
    expect((await items()).length).toBe(out.saved.length);
    expect(learnCalls()).toBe(1);
  });

  test("learn without memory:write: no model call, nothing kept in any scope, no daily count", async () => {
    f = await setup();
    await revoke(f.agent.id, "memory:write");
    const run = await personRun("@dev the launch moved to Friday, Marketing posts it");
    learnOutput = lessons();
    const out = await learnRun(f.context, { orgId: f.org.id, runId: run.id });
    expect(out).toEqual({ saved: [], rejected: [], skills: [], skipped: "no_memory_write" });
    expect(await items()).toEqual([]);
    expect(await f.db.select().from(schema.agentLearningDays)).toEqual([]);
    expect(learnCalls()).toBe(0);
  });

  test("learn without memory:write skips a correction too", async () => {
    f = await setup();
    await revoke(f.agent.id, "memory:write");
    const run = await personRun("@dev no, the launch is on Friday, not Thursday");
    learnOutput = lessons();
    const out = await learnRun(f.context, { orgId: f.org.id, runId: run.id, signal: "correction" });
    expect(out.skipped).toBe("no_memory_write");
    expect(await items()).toEqual([]);
    expect(learnCalls()).toBe(0);
  });

  test("learn leaves a skill the run loaded unchanged without memory:write, and fixes it with", async () => {
    const skillRun = async () => {
      const [mine] = await f.db
        .insert(schema.skills)
        .values({
          orgId: f.org.id,
          slug: "northwind-api",
          name: "northwind-api",
          description: "Northwind",
          body: "# northwind-api",
          source: "manual",
          origin: "agent",
          ownerAgentId: f.agent.id,
        })
        .returning();
      if (!mine) throw new Error("no skill");
      await f.db.insert(schema.agentSkills).values({ orgId: f.org.id, agentId: f.agent.id, skillId: mine.id });
      const run = await personRun("@dev list the Northwind models");
      const ctx: ToolContext = {
        db: f.db,
        orgId: f.org.id,
        agentId: f.agent.id,
        runId: run.id,
        channelId: run.channelId,
        threadRootId: run.triggerMessageId,
        triggerMessageId: run.triggerMessageId,
      };
      const loaded = await f.tools?.invoke(ctx, {
        toolUseId: `tu_${crypto.randomUUID()}`,
        name: "load_skill",
        input: { name: "northwind-api" },
      });
      expect(loaded?.type).toBe("result");
      learnOutput = { items: [], skill_fixes: [{ slug: "northwind-api", body: "# northwind-api\n2. Also list v2." }] };
      const out = await learnRun(f.context, { orgId: f.org.id, runId: run.id });
      const [skill] = await f.db.select().from(schema.skills).where(eq(schema.skills.id, mine.id));
      return { out, body: skill?.body };
    };

    f = await setup();
    const kept = await skillRun();
    expect(kept.out.skills.length).toBe(1);
    expect(kept.body).toBe("# northwind-api\n2. Also list v2.");
    await f.close();

    f = await setup();
    await revoke(f.agent.id, "memory:write");
    const none = await skillRun();
    expect([none.out.skipped, none.out.skills, none.body]).toEqual(["no_memory_write", [], "# northwind-api"]);
  });
});

describe("the right hand", () => {
  test("learn: the right hand denied remember learns nothing either", async () => {
    f = await setup();
    await ensureRightHand(f.db, f.org.id);
    const [lodi] = await f.db
      .select()
      .from(schema.agents)
      .where(and(eq(schema.agents.orgId, f.org.id), eq(schema.agents.builtin, RIGHT_HAND)));
    if (!lodi) throw new Error("no right hand");
    const msg = await insertMessage(f.db, {
      orgId: f.org.id,
      channelId: f.general.id,
      author: { type: "person", userId: f.owner.id },
      body: "@lodi the launch moved to Friday",
    });
    const [run] = await f.db
      .insert(schema.agentRuns)
      .values({
        orgId: f.org.id,
        agentId: lodi.id,
        channelId: f.general.id,
        threadRootId: msg.id,
        triggerMessageId: msg.id,
        trigger: "mention",
        hop: 1,
        status: "done",
      })
      .returning();
    if (!run) throw new Error("no run");
    learnOutput = lessons();
    // It always holds "Lembrar"; a deny of `remember` is the one way to take it, and the jobs follow it.
    await grant(lodi.id, "deny:remember");
    const out = await learnRun(f.context, { orgId: f.org.id, runId: run.id });
    expect(out.skipped).toBe("no_memory_write");
    expect(await items()).toEqual([]);
  });
});

describe("context.reflect", () => {
  /** A thread in `general`: a person asks @dev, @dev answers, and @qa when `qa` is given. */
  async function thread(qa?: { id: string }) {
    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev please write the release notes in Portuguese",
    });
    await agentSays(f.agent.id, "Done, the release notes are up.", root.id);
    if (qa) await agentSays(qa.id, "I checked the release notes.", root.id);
    return root;
  }
  const agentSays = (agentId: string, body: string, threadId: string) =>
    f.db.transaction((tx) =>
      insertMessage(tx, {
        orgId: f.org.id,
        channelId: f.general.id,
        threadId,
        author: { type: "agent", agentId, runId: crypto.randomUUID(), hop: 1 },
        body,
      }),
    );
  const qaAgent = async () => {
    const qa = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: "QA", handle: "qa" },
      { model: "claude-sonnet-5-5" },
    );
    await f.db.insert(schema.channelMembers).values({ orgId: f.org.id, channelId: f.general.id, agentId: qa.id });
    return qa;
  };

  test("reflect with memory:write writes the lesson, the team item and the entity", async () => {
    f = await setup();
    const root = await thread();
    const r = await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id });
    expect(r.skipped).toBeUndefined();
    const kept = await items();
    expect(kept.some((i) => i.kind === "lesson" && i.scopeType === "agent" && i.agentId === f.agent.id)).toBe(true);
    expect(kept.some((i) => i.content === "Releases go out on Fridays." && i.scopeType === "channel")).toBe(true);
    expect(kept.some((i) => i.kind === "entity_profile")).toBe(true);
    expect((await reflections()).map((x) => x.runs)).toEqual([1]);
  });

  test("reflect skips a thread an agent without memory:write wrote in, whoever else did", async () => {
    f = await setup();
    const qa = await qaAgent();
    await revoke(f.agent.id, "memory:write");
    const root = await thread(qa);
    // What was kept before stays as it was.
    await f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "fact",
      scopeType: "channel",
      scopeId: f.general.id,
      channelIds: [f.general.id],
      title: "Old",
      content: "An older fact.",
      createdByKind: "job",
    });
    const before = await items();
    const r = await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id });
    expect([r.skipped, r.results, r.proposals]).toEqual(["no_memory_write", [], []]);
    expect(reflectCalls()).toBe(0);
    expect(await items()).toEqual(before);
    expect(await reflections()).toEqual([]);
  });

  test("a thread reflected before and written in later by an agent without memory:write skips", async () => {
    f = await setup();
    const qa = await qaAgent();
    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@qa please check the release notes",
    });
    await agentSays(qa.id, "I checked the release notes.", root.id);
    lessonsAbout = ["qa"];
    expect((await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id })).skipped).toBeUndefined();
    const reflected = await reflections();
    expect(reflected.map((x) => x.runs)).toEqual([1]);
    const before = await items();
    const calls = reflectCalls();

    await revoke(f.agent.id, "memory:write");
    await agentSays(f.agent.id, "I fixed a typo in the release notes.", root.id);
    expect((await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id })).skipped).toBe(
      "no_memory_write",
    );
    expect(reflectCalls()).toBe(calls);
    expect(await items()).toEqual(before);
    expect(await reflections()).toEqual(reflected);
  });

  test("a lesson about an agent without memory:write is dropped; the rest of the thread is kept", async () => {
    f = await setup();
    const qa = await qaAgent();
    await revoke(f.agent.id, "memory:write");
    // Only people and @qa wrote here; the thread still names @dev.
    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@qa check the release notes @dev wrote",
    });
    await agentSays(qa.id, "I checked the release notes.", root.id);
    lessonsAbout = ["dev", "qa"];
    const r = await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id });
    expect(r.skipped).toBeUndefined();
    expect(r.rejected).toEqual([
      { content: "@dev writes the release notes in Portuguese.", reason: "no_memory_write" },
    ]);
    const kept = await items();
    expect(kept.some((i) => i.content.startsWith("@dev"))).toBe(false);
    expect(kept.filter((i) => i.agentId === f.agent.id)).toEqual([]);
    expect(kept.some((i) => i.content === "@qa writes the release notes in Portuguese." && i.agentId === qa.id)).toBe(
      true,
    );
    expect(kept.some((i) => i.content === "Releases go out on Fridays.")).toBe(true);
    expect(
      await f.db.select().from(schema.contextProposals).where(eq(schema.contextProposals.agentId, f.agent.id)),
    ).toEqual([]);
  });

  test("reflect skips a thread whose author without memory:write was archived since", async () => {
    f = await setup();
    await revoke(f.agent.id, "memory:write");
    const root = await thread();
    await f.db.update(schema.agents).set({ archivedAt: new Date() }).where(eq(schema.agents.id, f.agent.id));
    expect((await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id })).skipped).toBe(
      "no_memory_write",
    );
    expect(reflectCalls()).toBe(0);
    expect(await items()).toEqual([]);
  });

  test("reflect skips a thread opened by an agent without memory:write", async () => {
    f = await setup();
    const qa = await qaAgent();
    await revoke(qa.id, "memory:write");
    const root = await f.db.transaction((tx) =>
      insertMessage(tx, {
        orgId: f.org.id,
        channelId: f.general.id,
        author: { type: "agent", agentId: qa.id, runId: crypto.randomUUID(), hop: 1 },
        body: "Release notes for this week, @dev please translate them to Portuguese.",
      }),
    );
    await agentSays(f.agent.id, "Done, the release notes are up in Portuguese.", root.id);
    const before = await items();
    const r = await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id });
    expect([r.skipped, r.results, r.proposals]).toEqual(["no_memory_write", [], []]);
    expect(reflectCalls()).toBe(0);
    expect(await items()).toEqual(before);
    expect(await reflections()).toEqual([]);
  });

  test("reflect skips a long thread whose agent without memory:write wrote only before the newest 400 replies", async () => {
    f = await setup();
    const qa = await qaAgent();
    await revoke(qa.id, "memory:write");
    const root = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, {
      body: "@dev please write the release notes in Portuguese",
    });
    await agentSays(qa.id, "I checked the release notes.", root.id);
    const at = Date.now();
    await f.db.insert(schema.messages).values(
      Array.from({ length: 400 }, (_, i) => ({
        orgId: f.org.id,
        channelId: f.general.id,
        threadId: root.id,
        authorType: "agent" as const,
        authorAgentId: f.agent.id,
        body: i === 399 ? "Done, the release notes are up." : `Release notes, part ${i + 1}.`,
        createdAt: new Date(at + 60_000 + i * 1000),
      })),
    );
    const before = await items();
    const r = await reflectThread(f.context, { orgId: f.org.id, threadRootId: root.id });
    expect([r.skipped, r.results, r.proposals]).toEqual(["no_memory_write", [], []]);
    expect(reflectCalls()).toBe(0);
    expect(await items()).toEqual(before);
    expect(await reflections()).toEqual([]);
  });
});

describe("a refused approval", () => {
  /** The agent asks to merge a PR in `general`; the owner refuses it, with `reason` (none when empty). */
  async function refuse(reason = "wait for the release review first") {
    const [approval] = await f.db
      .insert(schema.approvals)
      .values({
        orgId: f.org.id,
        agentId: f.agent.id,
        channelId: f.general.id,
        threadRootId: crypto.randomUUID(),
        toolUseId: "tool-1",
        tool: "github_merge",
        scope: "github:pr.merge",
        params: { pr: 42 },
        actionHash: "hash",
        title: "Merge PR #42",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    await decideApproval({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, approval?.id ?? "", {
      decision: "refuse",
      ...(reason ? { reason } : {}),
    });
  }
  const proposals = () => f.db.select().from(schema.contextProposals);
  const outcomes = () => f.db.select().from(schema.outcomes);

  test("refused approval with memory:write: the agent keeps the lesson", async () => {
    f = await setup();
    await refuse();
    const kept = await items();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ scopeType: "agent", agentId: f.agent.id, kind: "lesson" });
    expect(kept[0]?.content).toContain("wait for the release review first");
    expect(await outcomes()).toHaveLength(1);
  });

  test("refused approval without memory:write: no memory and no proposal, the outcome is still recorded", async () => {
    f = await setup();
    await revoke(f.agent.id, "memory:write");
    await refuse();
    expect(await items()).toEqual([]);
    expect(await proposals()).toEqual([]);
    expect(await outcomes()).toMatchObject([{ kind: "approval_refused", agentId: f.agent.id }]);
  });

  test("refused approval without a reason, without memory:write: no memory and no proposal either", async () => {
    f = await setup();
    await revoke(f.agent.id, "memory:write");
    await refuse("");
    expect(await items()).toEqual([]);
    expect(await proposals()).toEqual([]);
    expect(await outcomes()).toMatchObject([{ kind: "approval_refused", agentId: f.agent.id }]);
  });
});

describe("the weekly pass", () => {
  /** The agent's tool, as its run calls it. */
  async function invoke(
    run: { id: string; channelId: string; triggerMessageId: string },
    name: string,
    input: Record<string, unknown>,
  ) {
    const ctx: ToolContext = {
      db: f.db,
      orgId: f.org.id,
      agentId: f.agent.id,
      runId: run.id,
      channelId: run.channelId,
      threadRootId: run.triggerMessageId,
      triggerMessageId: run.triggerMessageId,
    };
    const r = await f.tools?.invoke(ctx, { toolUseId: `tu_${crypto.randomUUID()}`, name, input });
    if (r?.type !== "result") throw new Error(`expected a result, got ${r?.type}`);
    return r.output;
  }
  /** A how-to the agent saved and reused in three finished turns: what the weekly pass turns into a skill. */
  async function reusedHowTo() {
    const run = await personRun("@dev list the northwind models");
    await invoke(run, "save_how_to", {
      title: "List the Northwind models",
      key: "List the Northwind models",
      how: "GET https://api.northwind.example/v1/models with the key",
    });
    const [note] = await items();
    if (!note) throw new Error("no note");
    for (let i = 0; i < 3; i++) {
      const used = await personRun("@dev the northwind models again");
      await addRunStep(f.db, used, "context", { memoryItems: [note.id] });
      await recordContextUse(f.db, f.org.id, used.id, [note.id]);
      await afterTurnDone(f.context, used, { judged: true, signal: "none" });
    }
    return note.id;
  }
  const skillsOf = () => f.db.select().from(schema.skills).where(eq(schema.skills.orgId, f.org.id));

  test("promote with memory:write: the reused how-to becomes the agent's skill", async () => {
    f = await setup();
    await reusedHowTo();
    await consolidateOrg(f.context, f.org.id);
    expect((await skillsOf()).map((s) => [s.slug, s.ownerAgentId])).toEqual([["northwind-api", f.agent.id]]);
  });

  test("promote without memory:write: no skill, nothing attached, the how-to as it was", async () => {
    f = await setup();
    const id = await reusedHowTo();
    const [before] = await items();
    await revoke(f.agent.id, "memory:write");
    await consolidateOrg(f.context, f.org.id);
    expect(await skillsOf()).toEqual([]);
    expect(await f.db.select().from(schema.agentSkills).where(eq(schema.agentSkills.agentId, f.agent.id))).toEqual([]);
    const [after] = await items();
    expect([after?.id, after?.status, after?.disputed, after?.supersededBy]).toEqual([
      id,
      "active",
      before?.disputed,
      null,
    ]);
  });

  test("promote with two agents without memory:write: neither gets a skill", async () => {
    f = await setup();
    await reusedHowTo();
    const [note] = await items();
    if (!note) throw new Error("no note");
    const ops = await teammate("ops");
    const { id: _id, ...copy } = note;
    const [twin] = await f.db
      .insert(schema.contextItems)
      .values({ ...copy, agentId: ops, scopeId: ops })
      .returning();
    if (!twin) throw new Error("no twin");
    // The same how-to, reused by ops in three finished turns as well: without the guard it would become ops' skill.
    for (let i = 0; i < 3; i++) {
      const used = await personRun("@dev the northwind models once more");
      await addRunStep(f.db, used, "context", { memoryItems: [twin.id] });
      await recordContextUse(f.db, f.org.id, used.id, [twin.id]);
      await afterTurnDone(f.context, used, { judged: true, signal: "none" });
    }
    await revoke(f.agent.id, "memory:write");
    await revoke(ops, "memory:write");
    await consolidateOrg(f.context, f.org.id);
    expect(await skillsOf()).toEqual([]);
    expect(await f.db.select().from(schema.agentSkills).where(eq(schema.agentSkills.orgId, f.org.id))).toEqual([]);
  });

  /** Another agent of the team, with "Lembrar" like a new one. */
  const teammate = async (handle: string) => {
    const a = await createAgent(
      f.db,
      f.owner.id,
      f.org.id,
      { name: handle, handle, role: handle, instructions: "", credentialId: f.credential.id },
      { model: "claude-sonnet-5-5" },
    );
    if (!a) throw new Error("no agent");
    return a.id;
  };
  /** The same lesson, learned by `agentId` in `general`. */
  const lesson = (agentId: string) =>
    f.db.insert(schema.contextItems).values({
      orgId: f.org.id,
      kind: "lesson",
      scopeType: "agent",
      scopeId: agentId,
      agentId,
      subjectKey: "creation ml panel",
      content: "Creation happens by a person in the ML panel.",
      channelIds: [f.general.id],
      createdByKind: "agent",
    });

  test("share without memory:write: two agents, one without it, make no team item and keep their lessons", async () => {
    f = await setup();
    const ops = await teammate("ops");
    await lesson(f.agent.id);
    await lesson(ops);
    await revoke(f.agent.id, "memory:write");
    expect(await shareAcrossAgents(f.context, f.org.id)).toBe(0);
    const rows = await items();
    expect(rows.map((r) => [r.agentId, r.scopeType, r.status, r.supersededBy]).sort()).toEqual(
      [
        [f.agent.id, "agent", "active", null],
        [ops, "agent", "active", null],
      ].sort(),
    );
  });

  test("share with memory:write: the two that have it make the team item, the one without keeps its lesson", async () => {
    f = await setup();
    const [ops, qa] = [await teammate("ops"), await teammate("qa")];
    for (const id of [f.agent.id, ops, qa]) await lesson(id);
    await revoke(f.agent.id, "memory:write");
    expect(await shareAcrossAgents(f.context, f.org.id)).toBe(1);
    const rows = await items();
    const team = rows.find((r) => r.scopeType === "org");
    expect([team?.agentId, team?.status]).toEqual([null, "active"]);
    expect(
      rows
        .filter((r) => r.supersededBy === team?.id)
        .map((r) => r.agentId)
        .sort(),
    ).toEqual([ops, qa].sort());
    expect(rows.filter((r) => r.agentId === f.agent.id).map((r) => [r.status, r.supersededBy])).toEqual([
      ["active", null],
    ]);
  });
});
