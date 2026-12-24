import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, schema, sql } from "@agenteschat/db";
import { AUTO_MODEL, type ModelRequest, ProviderError } from "@agenteschat/providers";
import type { FakeReply } from "@agenteschat/providers/testing";
import {
  clearCaches,
  createCredential,
  drainOutbox,
  enableCaches,
  grantScopes,
  makeDefaultCredential,
  NO_CREDIT_RETRY_MS,
  orgModelProvider,
  postPersonMessage,
  rotateCredential,
  setReserveProvider,
  smallModelFor,
  updateAgent,
} from "../src";
import { runTeamWatch } from "../src/team-watch";
import { closeWorlds, type Script } from "./autonomy/harness";
import { CANARY, vaultWorld } from "./confidential-fixtures";
import { type Fixture, setup } from "./fixtures";
import { channelRoutine, fire, minutesFromNow, notificationsOf, routineRow } from "./routine-fixtures";
import { ALL_GITHUB_SCOPES, fakeGithub } from "./tool-fixtures";

const RESERVE_KEY = "sk-reserve-test-1234567890";
const MAIN_KEY = "sk-ant-test-key-1234";

let f: Fixture;
// With the caches on, as a server runs: what a refusal changes must reach the very next read.
beforeEach(() => {
  setReserveProvider("deepseek");
  enableCaches();
});
afterEach(async () => {
  setReserveProvider(null);
  enableCaches(false);
  await closeWorlds();
  await f?.close();
  f = undefined as unknown as Fixture;
});

/** What each provider says of an account with nothing left. */
const outOfCredit = (model: string) =>
  model.startsWith("claude")
    ? new ProviderError(
        "provider rejected the request (400 invalid_request_error): Your credit balance is too low",
        false,
        400,
        undefined,
        "Your credit balance is too low",
      )
    : new ProviderError("provider rejected the request (402)", false, 402, undefined, "Insufficient Balance");

const github = fakeGithub();

/**
 * `@dev` on Automático, its workspace on Claude's key by default with DeepSeek's saved beside it. `reply` answers a
 * model that has credit; `empty` says which have none.
 */
async function workspace(
  empty: (model: string) => boolean,
  reply: (req: ModelRequest) => FakeReply | Error = () => ({ chunks: ["Pronto."] }),
) {
  github.executed.length = 0;
  f = await setup({
    toolSources: [github.source],
    reply: (req) => (empty(req.model) ? outOfCredit(req.model) : reply(req)),
  });
  await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
    provider: "deepseek",
    label: "DeepSeek",
    apiKey: RESERVE_KEY,
  });
  await makeDefaultCredential(f.db, f.owner.id, f.org.id, f.credential.id);
  await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, { model: AUTO_MODEL, credentialId: null });
  await grantScopes(f.db, f.org.id, f.agent.id, ALL_GITHUB_SCOPES);
}

/** The person mentions `@dev`; its run, once it ended. */
async function ask(body = "@dev como está o PR 7?") {
  const before = f.provider.calls.length;
  const posted = await postPersonMessage({ db: f.db, pubsub: f.pubsub }, f.owner.id, f.org.id, f.general.id, { body });
  await drainOutbox(f.db, f.handlers);
  const [run] = await f.db.select().from(schema.agentRuns).where(eq(schema.agentRuns.triggerMessageId, posted.id));
  if (!run) throw new Error("no run");
  const calls = f.provider.calls.slice(before);
  return { run, models: calls.map((c) => c.request.model), keys: calls.map((c) => c.apiKey) };
}

const switches = async (runId: string) =>
  (await f.db.select().from(schema.agentRunSteps).where(eq(schema.agentRunSteps.runId, runId)))
    .map((s) => s.data.modelReserve)
    .filter(Boolean);

const mark = async (provider: string) => {
  const [row] = await f.db
    .select()
    .from(schema.providerCredentials)
    .where(eq(schema.providerCredentials.provider, provider));
  return row?.options.noCredit;
};

/** The key's last refusal was `ms` ago, and what was cached of it since ended. */
const refusedAgo = async (provider: string, ms: number) => {
  await f.db
    .update(schema.providerCredentials)
    .set({
      options: sql`jsonb_set(${schema.providerCredentials.options}, '{noCredit,at}', to_jsonb(${new Date(Date.now() - ms).toISOString()}::text))`,
    })
    .where(eq(schema.providerCredentials.provider, provider));
  clearCaches();
};

const lastReply = async () =>
  (await f.db.select().from(schema.messages).orderBy(schema.messages.createdAt))
    .filter((m) => m.authorType === "agent")
    .at(-1)?.body;

/** One tool call, then the answer: how far the run got is read from its messages, whoever thinks. */
const readsPr = (req: ModelRequest): FakeReply =>
  JSON.stringify(req.messages).includes("github_get_pr ok")
    ? { chunks: ["O PR 7 está aberto."] }
    : { chunks: [], toolUses: [{ name: "github_get_pr", input: { repo: "acme/site", pr: 7 } }] };

describe("a workspace's AI key out of credit (ADR 0902)", () => {
  test("in the middle of a run: the same run ends on the reserve, says so, and repeats no tool", async () => {
    let paid = true;
    await workspace(
      (model) => model.startsWith("claude") && !paid,
      (req) => {
        const reply = readsPr(req);
        // Its money ends right after the first step.
        paid = false;
        return reply;
      },
    );
    const { run, models, keys } = await ask();
    expect(run).toMatchObject({ status: "done", error: null });
    expect(models).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5", "deepseek-flash"]);
    expect(keys).toEqual([MAIN_KEY, MAIN_KEY, RESERVE_KEY]);
    expect(github.executed).toHaveLength(1);
    expect(await lastReply()).toBe("O PR 7 está aberto.");
    expect(await switches(run.id)).toEqual([{ from: "claude-sonnet-5-5", to: "deepseek-flash" }]);
    // What it spent there is on the reserve's key.
    const usage = await f.db.select().from(schema.usageRecords).where(eq(schema.usageRecords.runId, run.id));
    expect(usage.map((u) => u.provider).sort()).toEqual(["anthropic", "deepseek"]);
    expect(await mark("anthropic")).toEqual({ since: expect.any(String), at: expect.any(String) });
    expect(await mark("deepseek")).toBeUndefined();
  });

  test("until its key is tried again everything of the workspace thinks with the reserve; its credit back, all returns by itself", async () => {
    let paid = false;
    await workspace((model) => model.startsWith("claude") && !paid);
    expect((await ask()).models).toEqual(["claude-sonnet-5-5", "deepseek-flash"]);
    const since = (await mark("anthropic"))?.since;
    // The next run doesn't knock on the empty key, nor do the small calls (router, summaries, the judge).
    const next = await ask();
    expect(next.models).toEqual(["deepseek-flash"]);
    expect(await switches(next.run.id)).toEqual([]);
    expect(await smallModelFor({ db: f.db, gateway: f.gateway }, f.org.id)).toBe("deepseek-flash");

    // Tried again after a while, still empty: the same time since when, and the run still ends.
    await refusedAgo("anthropic", NO_CREDIT_RETRY_MS + 1000);
    const again = await ask();
    expect(again.models).toEqual(["claude-sonnet-5-5", "deepseek-flash"]);
    expect(again.run.status).toBe("done");
    expect((await mark("anthropic"))?.since).toBe(since as string);

    paid = true;
    await refusedAgo("anthropic", NO_CREDIT_RETRY_MS + 1000);
    expect((await ask()).models).toEqual(["claude-sonnet-5-5"]);
    expect(await mark("anthropic")).toBeUndefined();
    expect(await orgModelProvider(f.db, f.org.id)).toBe("anthropic");

    // Out again is another time.
    paid = false;
    await ask();
    expect((await mark("anthropic"))?.since).not.toBe(since as string);
  });

  test("both without credit: the run fails on it after one try of each, and the next one tries again", async () => {
    await workspace(() => true);
    const { run, models } = await ask();
    expect(models).toEqual(["claude-sonnet-5-5", "deepseek-flash"]);
    expect(run).toMatchObject({ status: "failed", error: "provider_error: no_credit@DeepSeek: Insufficient Balance" });
    expect(await mark("deepseek")).toBeDefined();
    const next = await ask();
    expect(next.run.error).toContain("no_credit@");
    expect(next.models).toEqual(["claude-sonnet-5-5"]);
  });

  test("each provider answers for the key its calls take, whatever its others say", async () => {
    // A second key of each, newer, so the one its provider's calls take while none was chosen for it.
    const second = (provider: "anthropic" | "deepseek", apiKey: string) =>
      createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, { provider, label: `${provider} 2`, apiKey });
    const spent = new Set<string>();
    await workspace(
      () => false,
      (req) => (spent.has(f.provider.calls.at(-1)?.apiKey ?? "") ? outOfCredit(req.model) : { chunks: ["Pronto."] }),
    );
    const RESERVE_2 = "sk-reserve-two-1234567890";
    const MAIN_2 = "sk-ant-two-1234567890";
    await second("deepseek", RESERVE_2);
    clearCaches();

    // The reserve's key in use is empty too: the one left aside doesn't make it stand in, and Claude is tried each time.
    spent.add(MAIN_KEY).add(RESERVE_2);
    expect((await ask()).keys).toEqual([MAIN_KEY, RESERVE_2]);
    expect((await ask()).keys).toEqual([MAIN_KEY]);

    // Claude's calls take the key chosen for Claude, not the workspace's first default nor its newest: its refusal is
    // the one that counts.
    spent.delete(RESERVE_2);
    const chosen = await second("anthropic", MAIN_2);
    await second("anthropic", "sk-ant-three-1234567890");
    await f.db
      .update(schema.organizationSettings)
      .set({ defaultCredentialId: f.credential.id, defaultCredentialIds: { anthropic: chosen.id } });
    await f.db.update(schema.providerCredentials).set({ options: {} });
    clearCaches();
    spent.add(MAIN_2);
    expect((await ask()).keys).toEqual([MAIN_2, RESERVE_2]);
    expect((await ask()).keys).toEqual([RESERVE_2]);
  });

  test("a new secret on the empty key is tried at once: the old one's refusal isn't its own", async () => {
    let paid = false;
    await workspace((model) => model.startsWith("claude") && !paid);
    await ask();
    expect(await orgModelProvider(f.db, f.org.id)).toBe("deepseek");
    paid = true;
    await rotateCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, f.credential.id, {
      apiKey: "sk-ant-new-secret-1234567890",
    });
    expect(await mark("anthropic")).toBeUndefined();
    expect((await ask()).models).toEqual(["claude-sonnet-5-5"]);
  });

  test("the other way round, on a workspace that chose no default key: its newest is the one the reserve stands in for", async () => {
    setReserveProvider("anthropic");
    await workspace((model) => model.startsWith("deepseek"), readsPr);
    await f.db.update(schema.organizationSettings).set({ defaultCredentialId: null, defaultCredentialIds: {} });
    clearCaches();
    const { run, models } = await ask();
    expect(run.status).toBe("done");
    expect(models).toEqual(["deepseek-flash", "claude-sonnet-5-5", "claude-sonnet-5-5"]);
    expect((await ask()).models).toEqual(["claude-sonnet-5-5", "claude-sonnet-5-5"]);
  });

  test("a reply already being written isn't written again by another model", async () => {
    const cut = outOfCredit("claude-sonnet-5-5");
    cut.partial = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, outputChars: 20 };
    await workspace(
      () => false,
      () => cut,
    );
    const { run, models } = await ask();
    expect(run.status).toBe("failed");
    expect(models).toEqual(["claude-sonnet-5-5"]);
  });

  test("no reserve named, or no key of it: the run fails as it always did", async () => {
    setReserveProvider(null);
    await workspace((model) => model.startsWith("claude"));
    const alone = { status: "failed", error: "provider_error: no_credit@Claude: Your credit balance is too low" };
    const { run, models } = await ask();
    expect(run).toMatchObject(alone);
    expect(models).toEqual(["claude-sonnet-5-5"]);
    expect(await orgModelProvider(f.db, f.org.id)).toBe("anthropic");

    setReserveProvider("deepseek");
    await f.db
      .update(schema.providerCredentials)
      .set({ revokedAt: new Date() })
      .where(eq(schema.providerCredentials.provider, "deepseek"));
    // Another provider's key is no key of the reserve's, whatever credit it has.
    await createCredential(f.db, f.keyWrapper, f.owner.id, f.org.id, {
      provider: "openai",
      label: "OpenAI",
      apiKey: "sk-openai-test-1234567890",
    });
    clearCaches();
    const gone = await ask();
    expect(gone.run).toMatchObject(alone);
    expect(gone.models).toEqual(["claude-sonnet-5-5"]);
  });

  test("an agent on a fixed model or a key of its own keeps it: nobody chose the reserve for it", async () => {
    await workspace((model) => model.startsWith("claude"));
    for (const patch of [
      { model: "claude-sonnet-5-5", credentialId: null },
      { model: AUTO_MODEL, credentialId: f.credential.id },
    ]) {
      await updateAgent(f.db, f.owner.id, f.org.id, f.agent.id, patch);
      const { run, models } = await ask();
      expect(run.status).toBe("failed");
      expect(models).toEqual(["claude-sonnet-5-5"]);
    }
  });

  describe("a confidential conversation (ADR 0190)", () => {
    const READ = { calls: [{ name: "vault_read_record", input: { id: "r1" } }] };
    const empty = { error: outOfCredit("claude-sonnet-5-5") };
    const vault = async (kai: Script) => {
      const w = await vaultWorld({ agents: ["kai"], script: { kai } });
      await createCredential(w.db, w.f.keyWrapper, w.owner.id, w.org.id, {
        provider: "deepseek",
        label: "DeepSeek",
        apiKey: RESERVE_KEY,
      });
      await makeDefaultCredential(w.db, w.owner.id, w.org.id, w.f.credential.id);
      await w.db.update(schema.agents).set({ model: AUTO_MODEL, credentialId: null });
      clearCaches();
      await w.say("@kai read record r1");
      await w.settle();
      const [run] = await w.runs("kai");
      const threads = await w.db.select().from(schema.confidentialThreads);
      return { w, run, readers: threads.map((t) => t.thinksWith) };
    };

    test("its words stay with the provider that read them: the run ends instead", async () => {
      const { w, run, readers } = await vault([READ, empty, { text: `The record says ${CANARY}.` }]);
      expect(run).toMatchObject({
        status: "failed",
        error: "provider_error: no_credit@Claude: Your credit balance is too low",
      });
      expect(readers).toEqual(["model:anthropic"]);
      const reserve = w.f.provider.calls.filter((c) => c.apiKey === RESERVE_KEY);
      expect(reserve.filter((c) => JSON.stringify(c.request).includes(CANARY))).toEqual([]);
    });

    test("read by the reserve, it is the reserve's", async () => {
      const { run, readers } = await vault([empty, READ, { text: "It is there." }]);
      expect(run?.status).toBe("done");
      expect(readers).toEqual(["model:deepseek"]);
    });
  });

  test("a routine with both keys out stays on: one notice rings, no slot is run twice, and the next one after there is credit works", async () => {
    let paid = false;
    await workspace(() => !paid);
    const routine = await channelRoutine(f);
    let slots = 0;
    const slot = async () => {
      await fire(f, routine.id, minutesFromNow(-600 + 10 * slots++), "schedule");
      await drainOutbox(f.db, f.handlers);
      await runTeamWatch(f.jobDeps, f.org.id);
      const runs = await f.db.select().from(schema.routineRuns).orderBy(schema.routineRuns.createdAt);
      expect(runs).toHaveLength(slots);
      return runs.at(-1)?.status;
    };
    // One more than what pauses a routine that fails for its own reasons.
    for (let i = 0; i < 6; i++) expect(await slot()).toBe("failed");
    expect(await routineRow(f, routine.id)).toMatchObject({ active: true, pausedReason: null, failuresInRow: 0 });
    const told = async () =>
      (await notificationsOf(f, "team_watch")).map((n) => [n.latest.names, n.waiting, !n.doneAt]);
    expect(await told()).toEqual([[["Claude (main)", "DeepSeek"], true, true]]);
    for (const kind of ["routine_failed", "routine_paused", "run_failed"])
      expect([kind, await notificationsOf(f, kind)]).toEqual([kind, []]);

    paid = true;
    expect(await slot()).not.toBe("failed");
    // The reserve was not asked again: what its provider last said of it stands.
    expect(await told()).toEqual([[["DeepSeek"], true, true]]);

    // Out again is told again.
    paid = false;
    expect(await slot()).toBe("failed");
    expect(await told()).toEqual([
      [["DeepSeek"], true, false],
      [["DeepSeek", "Claude (main)"], true, true],
    ]);
  });

  test("another refusal of the key (a wrong one) marks nothing and moves nobody", async () => {
    await workspace(
      () => false,
      () => new ProviderError("invalid provider API key", false, 401),
    );
    const { run, models } = await ask();
    expect(run.status).toBe("failed");
    expect(models).toEqual(["claude-sonnet-5-5"]);
    expect(await mark("anthropic")).toBeUndefined();
  });
});
