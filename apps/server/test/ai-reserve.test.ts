import { afterEach, expect, test } from "bun:test";
import { ConfigError, testConfig } from "@agenteschat/config";
import { noteNoCredit, reserveFor } from "@agenteschat/engine";
import { applyBootSwitches } from "../src/start";
import { browser, createTestServer, seedOrg, signUp, type TestServer } from "./harness";

let t: TestServer;
afterEach(async () => {
  applyBootSwitches(testConfig());
  await t.close();
});

test("AI_RESERVE_PROVIDER names who thinks while a workspace's key is out of credit (ADR 0902), nobody by default", async () => {
  t = await createTestServer();
  const owner = browser(t);
  await signUp(owner, "owner@example.com");
  const { orgId, credentialId } = await seedOrg(owner);
  const reserve = await owner(`/api/app/organizations/${orgId}/credentials`, {
    json: { provider: "deepseek", label: "Reserve", apiKey: "sk-reserve-1234567890" },
  });
  expect(reserve.status).toBe(201);
  await noteNoCredit(t.db, orgId, credentialId);
  const standIn = () => reserveFor(t.db, orgId, "anthropic");

  applyBootSwitches(testConfig());
  expect(await standIn()).toBeNull();
  applyBootSwitches(testConfig({ AI_RESERVE_PROVIDER: "deepseek" }));
  expect(await standIn()).toBe("deepseek");
  // Taken out, it is out at the next boot.
  applyBootSwitches(testConfig({ AI_RESERVE_PROVIDER: "" }));
  expect(await standIn()).toBeNull();
  expect(() => testConfig({ AI_RESERVE_PROVIDER: "another" })).toThrow(ConfigError);
});
