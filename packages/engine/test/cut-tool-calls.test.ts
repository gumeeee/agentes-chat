import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import { type ModelRequest, ProviderError, systemText } from "@agenteschat/providers";
import {
  answerQuestion,
  continueRun,
  createAgent,
  decideApprovals,
  drainOutbox,
  postPersonMessage,
  recordAgentActions,
  runRoutineNow,
  type ToolSource,
} from "../src";
import { type Fixture, setup } from "./fixtures";
import { channelRoutine, routineDeps } from "./routine-fixtures";

/**
 * A reply cut off at its output limit can end in tool calls (`stopReason: "max_tokens"`): they never run, each one gets
 * a result saying so (a provider refuses a history with a call and no result), and the model is asked again.
 */

// PGlite setup on a slow machine.
setDefaultTimeout(30_000);

let f: Fixture;
let ran: unknown[] = [];
afterEach(async () => {
  ran = [];
  await f?.close();
});

/** A tool that keeps what it was run with: a cut call must never reach it. */
const recorder = (name: string, scope = ""): ToolSource => ({
  name: "recorder",
  tools: async () => [
    {
      name,
      description: "Keeps its input",
      scope,
      inputSchema: { type: "object" },
      execute: async (input) => {
        ran.push(input);
        return { content: "kept" };
      },
    },
  ],
});
const WRITE = recorder("write_note");
/** A read: what a routine's background work may use without asking anyone (`run-policy.ts`). */
const LOOK = recorder("search_context", "context:read");
const call = (text: string, name = "write_note") => ({ name, input: { text } });
const cut = (texts: string[], chunks: string[] = [], name?: string) => ({
  chunks,
  toolUses: texts.map((text) => call(text, name)),
  stopReason: "max_tokens" as const,
});

const request = (i: number) => f.provider.calls[i]?.request as ModelRequest;
/** Each call in a request's history, with the result the next message gives it (null: none). */
function callsOf(req: ModelRequest) {
  return req.messages.flatMap((m, i) => {
    if (m.role !== "assistant" || typeof m.content === "string") return [];
    const next = req.messages[i + 1]?.content;
    const results = Array.isArray(next) ? next.flatMap((b) => (b.type === "tool_result" ? [b] : [])) : [];
    return m.content.flatMap((b) => {
      if (b.type !== "tool_use") return [];
      const result = results.find((r) => r.toolUseId === b.id);
      return [{ input: b.input, result: result ? { content: result.content, isError: result.isError } : null }];
    });
  });
}
const notRun = { content: expect.stringMatching(/^Not run: .*cut off, so nothing was done/), isError: true };

const agentMessages = async () =>
  (await f.db.select().from(schema.messages)).filter((m) => m.authorType === "agent").map((m) => m.body);
const runRow = async () => {
  const [row] = await f.db.select().from(schema.agentRuns);
  if (!row) throw new Error("no run");
  return row;
};
async function ask() {
  await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body: "@dev anota" });
  await drainOutbox(f.db, f.handlers);
}

describe("a tool call cut off at the output limit", () => {
  test.each([
    ["alone", ["a"], []],
    ["after text", ["a"], ["Vou anotar."]],
    ["with another one", ["a", "b"], []],
  ] as const)("%s: never runs, gets a result, and runs once when made again whole", async (_case, texts, chunks) => {
    f = await setup({
      toolSources: [WRITE],
      reply: (_req, n) => {
        if (n === 1) return cut([...texts], [...chunks]);
        if (n === 2) {
          expect(ran).toEqual([]);
          return { chunks: [], toolUses: [call("whole")] };
        }
        return { chunks: ["Anotado."] };
      },
    });
    await ask();

    expect(callsOf(request(1))).toEqual(texts.map((text) => ({ input: { text }, result: notRun })));
    expect(ran).toEqual([{ text: "whole" }]);
    expect(f.provider.calls.length).toBe(3);
    expect(await agentMessages()).toEqual(["Anotado."]);
    expect((await runRow()).status).toBe("done");
    // What it wrote before the cut call stays in the run's activity.
    const [first] = (
      await f.db
        .select()
        .from(schema.agentRunSteps)
        .where(eq(schema.agentRunSteps.runId, (await runRow()).id))
        .orderBy(schema.agentRunSteps.createdAt)
    ).filter((s) => s.kind === "model_call");
    expect((first?.data as { narration?: string } | undefined)?.narration).toBe(chunks[0]);
  });

  test("after a part of a reply cut with no call: the part waits, and goes out once with the rest", async () => {
    f = await setup({
      toolSources: [WRITE],
      reply: (_req, n) => {
        if (n === 1) return { chunks: ["Primeira parte, "], stopReason: "max_tokens" };
        return n === 2 ? cut(["a"]) : { chunks: ["segunda parte."] };
      },
    });
    await ask();
    expect(ran).toEqual([]);
    expect(await agentMessages()).toEqual(["Primeira parte, segunda parte."]);
  });

  test("in a routine: the run goes on and its report is the finished work, never a silent end", async () => {
    f = await setup({
      toolSources: [LOOK],
      reply: (_req, n) =>
        n === 1
          ? cut(["a"], [], "search_context")
          : n === 2
            ? { chunks: [], toolUses: [call("whole", "search_context")] }
            : { chunks: ["Anotado."] },
    });
    const routine = await channelRoutine(f);
    await runRoutineNow(routineDeps(f), f.owner.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);

    expect(callsOf(request(1))).toEqual([{ input: { text: "a" }, result: notRun }]);
    expect(ran).toEqual([{ text: "whole" }]);
    const [routineRun] = await f.db.select().from(schema.routineRuns);
    expect(routineRun?.summary).toBe("Anotado.");
  });

  test("two cuts are retried", async () => {
    f = await setup({
      toolSources: [WRITE],
      reply: (_req, n) => (n <= 2 ? cut([`cut ${n}`]) : { chunks: ["Pronto."] }),
    });
    await ask();
    expect(callsOf(request(2))).toEqual([
      { input: { text: "cut 1" }, result: notRun },
      { input: { text: "cut 2" }, result: notRun },
    ]);
    expect(ran).toEqual([]);
    expect(await agentMessages()).toEqual(["Pronto."]);
  });

  test("they count for the whole run, a reply that worked in between included", async () => {
    f = await setup({
      toolSources: [WRITE],
      reply: (_req, n) => (n === 2 ? { chunks: [], toolUses: [call("whole")] } : cut([`cut ${n}`])),
    });
    await ask();
    expect(f.provider.calls.length).toBe(4);
    expect(ran).toEqual([{ text: "whole" }]);
    expect(await runRow()).toMatchObject({ status: "failed", error: "empty_reply_limit" });
  });

  test("the third one ends the run as out of output room, with nothing run", async () => {
    f = await setup({ toolSources: [WRITE], reply: (_req, n) => cut([`cut ${n}`]) });
    await ask();
    expect(f.provider.calls.length).toBe(3);
    expect(ran).toEqual([]);
    expect(await agentMessages()).toEqual([]);
    const run = await runRow();
    expect(run).toMatchObject({ status: "failed", error: "empty_reply_limit" });
    // Cut calls are no progress (`decideTurnEnd` counts the calls that ran).
    expect(run.transcript).toMatchObject({ executedCalls: 0 });
  });

  test("the third one in a routine fails it", async () => {
    f = await setup({ toolSources: [LOOK], reply: (_req, n) => cut([`cut ${n}`], [], "search_context") });
    const routine = await channelRoutine(f);
    await runRoutineNow(routineDeps(f), f.owner.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);
    expect(ran).toEqual([]);
    const [routineRun] = await f.db.select().from(schema.routineRuns);
    expect(routineRun).toMatchObject({ status: "failed", code: "empty_reply_limit" });
  });

  /** A connector's action: it waits for a person, and leaves no receipt (`recordAgentActions` is the engine's own). */
  const approvable = (result: { content: string; isError?: boolean }): ToolSource => ({
    name: "approvable",
    tools: async () => [
      {
        name: "goal_upsert",
        description: "Record a goal",
        scope: "",
        sensitive: true,
        inputSchema: { type: "object", properties: { month: { type: "string" } } },
        describe: () => ({ title: "Meta" }),
        execute: async (input) => {
          ran.push(input);
          return result;
        },
      },
    ],
  });
  /** Asks for the action, with a line before its card, then every reply is cut. */
  const asksThenCut = (n: number) =>
    n === 1
      ? {
          chunks: ["Vou gravar a meta de dezembro."],
          toolUses: [
            {
              name: "goal_upsert",
              input: { why: "A pessoa pediu para gravar a meta de dezembro no painel.", month: "2026-12" },
            },
          ],
        }
      : cut([`cut ${n}`]);
  const decide = async (decision: "approve" | "refuse") => {
    const [pending] = await f.db.select().from(schema.approvals);
    expect(pending?.status).toBe("pending");
    await decideApprovals({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      ids: [pending?.id ?? ""],
      decision,
    });
    await drainOutbox(f.db, f.handlers);
  };
  /** The codes of the lines the server wrote, its approval cards aside. */
  const codes = async () =>
    (await f.db.select().from(schema.messages)).flatMap((m) =>
      m.authorType === "agent" && m.meta.bodyCode && !m.meta.approvalId ? [m.meta.bodyCode] : [],
    );

  test("after a person approved an action that ran: cut three times, the run ends done and says so", async () => {
    f = await setup({
      toolSources: [approvable({ content: "recorded" })],
      reply: (_req, n) => asksThenCut(n),
    });
    await ask();
    expect(await runRow()).toMatchObject({ status: "waiting_approval" });
    await decide("approve");

    expect(ran).toEqual([{ month: "2026-12" }]);
    expect(f.provider.calls.length).toBe(4);
    expect(await runRow()).toMatchObject({ status: "done" });
    expect(await codes()).toEqual(["no_reply_limit"]);
  });

  test("an action approved on another run says nothing of this one", async () => {
    f = await setup({
      toolSources: [approvable({ content: "recorded" })],
      reply: (_req, n) => asksThenCut(n),
    });
    await ask();
    await decide("approve");
    await ask();

    expect(f.provider.calls.length).toBe(7);
    const ends = (await f.db.select().from(schema.agentRuns)).map((r) => [r.status, r.error]);
    expect(ends.sort()).toEqual([
      ["done", null],
      ["failed", "empty_reply_limit"],
    ]);
    expect(await codes()).toEqual(["no_reply_limit"]);
  });

  test.each([
    ["was refused", "refuse", 0],
    ["ran and failed", "approve", 1],
  ] as const)(
    "the action it asked for %s: cut three times, it fails and never says it changed something",
    async (_what, decision, times) => {
      f = await setup({
        toolSources: [approvable({ content: "The panel refused it", isError: true })],
        reply: (_req, n) => asksThenCut(n),
      });
      await ask();
      await decide(decision);

      expect(ran.length).toBe(times);
      expect(f.provider.calls.length).toBe(4);
      expect(await runRow()).toMatchObject({ status: "failed", error: "empty_reply_limit" });
      expect(await codes()).toEqual([]);
    },
  );

  test("an approved action whose result was never recorded is not said to have changed something", async () => {
    // Cut off between the start of the action and its result (`ranBefore`): nobody knows how it ended.
    const loses: ToolSource = {
      name: "loses",
      tools: async () => [
        {
          name: "write_note",
          description: "Loses the result",
          scope: "",
          inputSchema: { type: "object" },
          execute: async (_input, ctx) => {
            await ctx.db.update(schema.approvals).set({ result: null });
            return { content: "kept" };
          },
        },
      ],
    };
    f = await setup({
      toolSources: [approvable({ content: "recorded" }), loses],
      reply: (_req, n) => (n === 2 ? { chunks: [], toolUses: [call("lose it")] } : asksThenCut(n)),
    });
    await ask();
    await decide("approve");

    const [approval] = await f.db.select().from(schema.approvals);
    expect(approval?.executedAt).not.toBeNull();
    expect(approval?.result).toBeNull();
    expect(f.provider.calls.length).toBe(5);
    expect(await runRow()).toMatchObject({ status: "failed", error: "empty_reply_limit" });
    expect(await codes()).toEqual([]);
  });

  test("it only wrote to people and asked them something: cut three times, it fails", async () => {
    f = await setup({
      askUser: true,
      toolSources: [WRITE],
      reply: (_req, n) =>
        n === 1
          ? {
              chunks: ["Antes de anotar, preciso saber uma coisa."],
              toolUses: [
                {
                  name: "ask_user",
                  input: {
                    why: "Há dois meses possíveis, e o mês muda a linha em que a meta é gravada.",
                    question: "Qual mês?",
                    choices: ["novembro", "dezembro"],
                  },
                },
              ],
            }
          : cut([`cut ${n}`]),
    });
    await ask();
    const [question] = await f.db.select().from(schema.agentQuestions);
    await answerQuestion({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, question?.id ?? "", {
      choice: "dezembro",
    });
    await drainOutbox(f.db, f.handlers);

    expect((await agentMessages()).length).toBeGreaterThan(0);
    expect(f.provider.calls.length).toBe(4);
    expect(await runRow()).toMatchObject({ status: "failed", error: "empty_reply_limit" });
    expect(await codes()).toEqual([]);
  });

  test.each([
    ["refuse", "failed"],
    ["approve", "answered"],
  ] as const)(
    "a colleague asked for an action (%s), then was cut three times: who asked it reads %s",
    async (decision, status) => {
      let colleague = 0;
      const heard: string[] = [];
      f = await setup({
        askAgent: true,
        toolSources: [approvable({ content: "recorded" })],
        reply: (req, n) => {
          if (systemText(req.system).includes("A private conversation between agents")) return asksThenCut(++colleague);
          const last = JSON.stringify(req.messages.at(-1)?.content);
          if (last.includes("your question to @infra")) heard.push(last);
          return n === 1
            ? { chunks: [], toolUses: [{ name: "ask_agent", input: { agent: "@infra", question: "Grava a meta?" } }] }
            : { chunks: ["Pedi ao @infra."] };
        },
      });
      await createAgent(
        f.db,
        f.owner.id,
        f.org.id,
        {
          name: "Infra",
          handle: "infra",
          role: "Infrastructure",
          instructions: "You run the servers.",
          credentialId: f.credential.id,
        },
        { model: "claude-sonnet-5-5" },
      );
      await ask();
      await decide(decision);

      expect(colleague).toBe(4);
      const [consultation] = await f.db.select().from(schema.agentConsultations);
      expect(consultation?.status).toBe(status);
      expect(heard.length).toBe(1);
      expect(heard[0]?.includes("What it changed")).toBe(decision === "approve");
    },
  );

  /** A tool that changes something no message has shown yet, in the way each rule of the closing line reads it. */
  const changes = (
    name: string,
    scope: string,
    result: () => Promise<{ content: string; data?: Record<string, unknown> }>,
  ): ToolSource => ({
    name: "changes",
    tools: async () => [
      { name, description: "Changes something", scope, inputSchema: { type: "object" }, execute: result },
    ],
  });
  const once = (name: string) => (_req: ModelRequest, n: number) =>
    n === 1 ? { chunks: [], toolUses: [call("change", name)] } : cut([`cut ${n}`], [], name);

  test.each([
    [
      "memory",
      async () => ({
        content: "proposed",
        data: {
          memoryUpdate: {
            action: "proposed",
            itemId: crypto.randomUUID(),
            text: "Usar vírgula",
            requestedByUserId: "u",
          },
        },
      }),
    ],
    [
      "file",
      async () => ({
        content: "saved",
        data: { artifact: { id: crypto.randomUUID(), version: 1, title: "Relatório" } },
      }),
    ],
  ] as const)("it only changed a %s, no receipt, no card: it says so instead of failing", async (_what, result) => {
    f = await setup({ toolSources: [changes("write_note", "", result)], reply: once("write_note") });
    await ask();
    expect(f.provider.calls.length).toBe(4);
    expect(await runRow()).toMatchObject({ status: "done" });
    expect((await agentMessages()).length).toBe(1);
    const [said] = (await f.db.select().from(schema.messages)).filter((m) => m.authorType === "agent");
    expect(said?.meta.bodyCode).toBe("no_reply_limit");
  });

  test("in a routine that changed something, three cuts still fail it: it never posts on its own", async () => {
    f = await setup({
      toolSources: [
        {
          name: "changes",
          tools: async () => [
            {
              name: "search_context",
              description: "Changes something",
              scope: "context:read",
              inputSchema: { type: "object" },
              execute: async (_input, ctx) => {
                await recordAgentActions(ctx.db, ctx, [
                  {
                    kind: "issue.created",
                    target: { type: "issue", id: crypto.randomUUID(), number: 7, title: "Bug" },
                  },
                ]);
                return { content: "done" };
              },
            },
          ],
        },
      ],
      reply: once("search_context"),
    });
    const routine = await channelRoutine(f);
    await runRoutineNow(routineDeps(f), f.owner.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);
    expect(f.provider.calls.length).toBe(4);
    const [routineRun] = await f.db.select().from(schema.routineRuns);
    expect(routineRun).toMatchObject({ status: "failed", code: "empty_reply_limit" });
    expect(await agentMessages()).toEqual([]);
  });
});

/** A reply cut with words only goes on in the next call, on the same two tries as a cut tool call. */
describe("a reply cut off at the output limit with text only", () => {
  const part = (n: number) => ({ chunks: [`Parte ${n}. `], stopReason: "max_tokens" as const });
  /** What people read: each message, and whether its line offers Continuar. */
  const read = async () =>
    (await f.db.select().from(schema.messages).orderBy(schema.messages.createdAt))
      .filter((m) => m.authorType === "agent")
      .map((m) => ({ body: m.body, code: m.meta.bodyCode ?? null, goesOn: Boolean(m.meta.stepLimit) }));
  const OUT_OF_ROOM = { body: "I ran out of steps before finishing.", code: "step_limit", goesOn: true };
  /** A model that never ends its reply: stopped here, or the red run would take its 200 steps. */
  const endless = (n: number) => {
    if (n > 12) throw new Error("still going on");
    return part(n);
  };

  test.each([
    ["short parts", ""],
    ["parts of 5,000 characters", "x".repeat(5_000)],
  ])("always cut (%s): three calls, its words once, and a line saying it isn't finished", async (_size, fill) => {
    f = await setup({
      reply: (_req, n) => (n > 12 ? { chunks: ["Fim."] } : { ...part(n), chunks: [`Parte ${n}. ${fill}`] }),
    });
    await ask();
    expect(f.provider.calls.length).toBe(3);
    expect(await read()).toEqual([
      { body: `Parte 1. ${fill}Parte 2. ${fill}Parte 3. ${fill}`.trim(), code: null, goesOn: false },
      OUT_OF_ROOM,
    ]);
    expect(await runRow()).toMatchObject({ status: "done", error: null });
  });

  test.each([
    [1, "Parte 1. Fim."],
    [2, "Parte 1. Parte 2. Fim."],
  ])("cut %i time(s), then finished: the whole reply, in one message, with no such line", async (cuts, whole) => {
    f = await setup({ reply: (_req, n) => (n <= cuts ? part(n) : { chunks: ["Fim."] }) });
    await ask();
    expect(f.provider.calls.length).toBe(cuts + 1);
    expect(await read()).toEqual([{ body: whole, code: null, goesOn: false }]);
    expect((await runRow()).status).toBe("done");
  });

  test("the count outlives the job: picked up again from the database, it gets no new tries", async () => {
    f = await setup({
      reply: (_req, n) => (n === 3 ? new ProviderError("overloaded", true, 529) : endless(n)),
    });
    await ask();
    expect((await runRow()).status).toBe("running"); // waiting for its next job
    await f.db
      .update(schema.outbox)
      .set({ nextAttemptAt: new Date(0) })
      .where(eq(schema.outbox.kind, "agent_run.execute"));
    await drainOutbox(f.db, f.handlers);
    // Parts 1 and 2, the call that failed, and the last try, in the next job.
    expect(f.provider.calls.length).toBe(4);
    expect(await read()).toEqual([{ body: "Parte 1. Parte 2. Parte 4.", code: null, goesOn: false }, OUT_OF_ROOM]);
  });

  test("the tries are shared with cut tool calls: two of those, then text cut, ends it", async () => {
    f = await setup({ toolSources: [WRITE], reply: (_req, n) => (n <= 2 ? cut([`cut ${n}`]) : endless(n)) });
    await ask();
    expect(f.provider.calls.length).toBe(3);
    expect(ran).toEqual([]);
    expect(await read()).toEqual([{ body: "Parte 3.", code: null, goesOn: false }, OUT_OF_ROOM]);
  });

  test("text, a tool call, text, all cut: the parts go out once, joined", async () => {
    f = await setup({ toolSources: [WRITE], reply: (_req, n) => (n === 2 ? cut(["a"]) : endless(n)) });
    await ask();
    expect(f.provider.calls.length).toBe(3);
    expect(ran).toEqual([]);
    expect(await read()).toEqual([{ body: "Parte 1. Parte 3.", code: null, goesOn: false }, OUT_OF_ROOM]);
  });

  test("text cut twice, then a tool call cut: what it wrote goes out, and the run fails as out of output room", async () => {
    f = await setup({ toolSources: [WRITE], reply: (_req, n) => (n <= 2 ? part(n) : cut([`cut ${n}`])) });
    await ask();
    expect(f.provider.calls.length).toBe(3);
    expect(ran).toEqual([]);
    expect((await read())[0]).toEqual({ body: "Parte 1. Parte 2.", code: null, goesOn: false });
    expect(await runRow()).toMatchObject({ status: "failed", error: "empty_reply_limit" });
  });

  test("in a routine: it fails as out of output room, keeps what it wrote, and posts nothing", async () => {
    f = await setup({ reply: (_req, n) => endless(n) });
    const routine = await channelRoutine(f);
    await runRoutineNow(routineDeps(f), f.owner.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);
    expect(f.provider.calls.length).toBe(3);
    const [routineRun] = await f.db.select().from(schema.routineRuns);
    expect(routineRun).toMatchObject({ status: "failed", code: "empty_reply_limit" });
    expect(JSON.stringify(routineRun)).toContain("Parte 1. Parte 2. Parte 3.");
    expect(await agentMessages()).toEqual([]);
  });

  test("in a routine, text cut and then tool calls cut: it posts nothing either", async () => {
    f = await setup({
      toolSources: [LOOK],
      reply: (_req, n) => (n === 1 ? part(n) : cut([`cut ${n}`], [], "search_context")),
    });
    const routine = await channelRoutine(f);
    await runRoutineNow(routineDeps(f), f.owner.id, f.org.id, routine.id);
    await drainOutbox(f.db, f.handlers);
    expect(f.provider.calls.length).toBe(3);
    const [routineRun] = await f.db.select().from(schema.routineRuns);
    expect(routineRun).toMatchObject({ status: "failed", code: "empty_reply_limit" });
    expect(await agentMessages()).toEqual([]);
  });

  test("Continuar under the line goes on from its words, with tries of its own", async () => {
    f = await setup({ reply: (_req, n) => (n <= 4 ? part(n) : { chunks: ["Fim."] }) });
    await ask();
    await continueRun({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, (await runRow()).id);
    await drainOutbox(f.db, f.handlers);
    expect(JSON.stringify(request(3).messages)).toContain("Parte 3. ");
    expect(f.provider.calls.length).toBe(5);
    expect((await read()).at(-1)).toEqual({ body: "Parte 4. Fim.", code: null, goesOn: false });
  });
});
