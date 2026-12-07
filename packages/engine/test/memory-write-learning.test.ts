import { afterEach, describe, expect, test } from "bun:test";
import { and, eq, schema } from "@agenteschat/db";
import { grantedScopeKeys, writesMemory } from "../src";
import { type Fixture, setup } from "./fixtures";

// ADR 0120: the learning jobs keep memory only for an agent that may use `remember` (its "Lembrar" access).

let f: Fixture;
afterEach(() => f?.close());

const grant = (agentId: string, scope: string) =>
  f.db.insert(schema.agentScopes).values({ orgId: f.org.id, agentId, scope });
const revoke = (agentId: string, scope: string) =>
  f.db
    .delete(schema.agentScopes)
    .where(and(eq(schema.agentScopes.agentId, agentId), eq(schema.agentScopes.scope, scope)));

describe("writesMemory", () => {
  test("writesMemory follows the tools' access, read fresh", async () => {
    f = await setup();
    const may = () => writesMemory(f.db, f.org.id, f.agent.id);
    // A new agent gets "Lembrar" by default.
    expect(await may()).toBe(true);
    // Warm the cache the tools read, then take the access away: the jobs see it at once.
    expect((await grantedScopeKeys(f.db, f.org.id, f.agent.id)).has("builtin|memory:write")).toBe(true);
    await revoke(f.agent.id, "memory:write");
    expect(await may()).toBe(false);
    // "All tools" includes it; a deny of `remember` wins over everything.
    await grant(f.agent.id, "*");
    expect(await may()).toBe(true);
    await grant(f.agent.id, "deny:remember");
    expect(await may()).toBe(false);
  });
});
