import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { cleanup } from "@testing-library/react";
import { ADA_ID, createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderApp, screen, settle } from "./render";

// ADR 0120, addendum of 2026-12-07: an agent that may not use `remember` doesn't learn on its own, and its Memory tab
// says so; one that may shows nothing new.

afterEach(() => cleanup());

const NO_LEARNING = /não aprende sozinho/;

const memoryTab = async (remembers: boolean) => {
  const api = createFakeApi(seedState());
  // "Contexto e memória" on Ler: reading, no `memory:write`.
  if (!remembers)
    await api.access.set(ORG_ID, ADA_ID, {
      all: false,
      connectors: {},
      scopes: [
        { connectionId: null, scope: "context:read" },
        { connectionId: null, scope: "skills:read" },
      ],
      tools: { allow: [], deny: [] },
    });
  await renderApp(`/org/${ORG_ID}/agents/${ADA_ID}?tab=memory`, { api });
  await settle(8);
};

describe("the Memory tab's line", () => {
  test("shows when the agent may not use remember, and not when it may", async () => {
    await memoryTab(false);
    expect(screen().getByText(NO_LEARNING)).toBeTruthy();
    cleanup();
    await memoryTab(true);
    expect(screen().queryByText(NO_LEARNING)).toBeNull();
  });
});
