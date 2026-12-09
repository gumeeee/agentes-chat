import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { eq, schema } from "@agenteschat/db";
import type { ModelRequest } from "@agenteschat/providers";
import {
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

  test("after a person approved an action that ran: cut three times, the run ends done and says so", async () => {
    // A connector's action leaves no receipt (`recordAgentActions` is for the engine's own changes): the card
    // (`postedCount`) is the only trace that anything was done and people saw it.
    const approved: ToolSource = {
      name: "approved",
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
            return { content: "recorded" };
          },
        },
      ],
    };
    const input = { why: "A pessoa pediu para gravar a meta de dezembro no painel.", month: "2026-12" };
    f = await setup({
      toolSources: [approved],
      reply: (_req, n) => (n === 1 ? { chunks: [], toolUses: [{ name: "goal_upsert", input }] } : cut([`cut ${n}`])),
    });
    await ask();
    const [pending] = await f.db.select().from(schema.approvals);
    expect(await runRow()).toMatchObject({ status: "waiting_approval" });
    await decideApprovals({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, {
      ids: [pending?.id ?? ""],
      decision: "approve",
    });
    await drainOutbox(f.db, f.handlers);

    expect(ran).toEqual([{ month: "2026-12" }]);
    expect(f.provider.calls.length).toBe(4);
    expect(await runRow()).toMatchObject({ status: "done" });
    const said = (await f.db.select().from(schema.messages)).filter(
      (m) => m.authorType === "agent" && !m.meta.approvalId,
    );
    expect(said.map((m) => m.meta.bodyCode)).toEqual(["no_reply_limit"]);
  });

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
