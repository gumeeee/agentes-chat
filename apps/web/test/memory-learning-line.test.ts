import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AccessState, AccessTool } from "@agenteschat/client";
import { type AccessResource, learnsOnItsOwn } from "@agenteschat/client/lib/access-levels";
import type { TFunction } from "i18next";
import { createI18n } from "@/i18n";

// ADR 0120, addendum of 2026-12-07: the learning jobs keep memory only for an agent that may use `remember`.

const tool = (name: string, scope: string, state: AccessState) =>
  ({
    name,
    label: name,
    description: "",
    readOnly: false,
    connectionId: null,
    scope,
    sensitive: false,
    state,
  }) satisfies AccessTool;

/** The built-in "Contexto e memória" area with `remember` in `state`. */
const context = (state: AccessState): AccessResource =>
  ({
    id: "area:context",
    kind: "builtin",
    connectionId: null,
    connector: null,
    area: "context",
    label: "Contexto e memória",
    custom: false,
    levels: ["read", "write"],
    readScopes: ["context:read"],
    writeScopes: ["context:read", "memory:write"],
    scopes: [],
    tools: [tool("search_context", "context:read", "granted"), tool("remember", "memory:write", state)],
    whole: false,
    notInAll: false,
  }) as AccessResource;

describe("learnsOnItsOwn", () => {
  test("learnsOnItsOwn follows remember's access: on for granted or all tools, off on Ler, Sem acesso or a deny", () => {
    expect(learnsOnItsOwn([context("granted")])).toBe(true);
    expect(learnsOnItsOwn([context("inherited")])).toBe(true);
    // "Ler": the area gives reading only.
    expect(learnsOnItsOwn([context("off")])).toBe(false);
    expect(learnsOnItsOwn([context("denied")])).toBe(false);
    // Unknown while the access loads: no line.
    expect(learnsOnItsOwn([])).toBe(true);
  });

  test("learnsOnItsOwn's line reads in both languages", () => {
    for (const lang of ["pt-BR", "en"] as const) {
      const i18n = createI18n(lang);
      const t = i18n.t.bind(i18n) as TFunction;
      const line = t("agentPage.memory.noLearning");
      expect(line).not.toBe("agentPage.memory.noLearning");
      expect(line.length).toBeGreaterThan(20);
    }
    const pt = createI18n("pt-BR");
    expect((pt.t.bind(pt) as TFunction)("agentPage.memory.noLearning")).toContain("Ler");
  });
  test("learnsOnItsOwn's line says what is still kept, and every language is translated from that English", () => {
    const pt = createI18n("pt-BR");
    expect((pt.t.bind(pt) as TFunction)("agentPage.memory.noLearning")).toBe(
      "Com Contexto e memória em Ler ou Sem acesso, este agente não aprende sozinho. Resumos do canal e correções feitas por uma pessoa ainda ficam guardados.",
    );
    const en = createI18n("en");
    const english = (en.t.bind(en) as TFunction)("agentPage.memory.noLearning");
    expect(english).not.toContain("nothing from its conversations");
    const dir = join(import.meta.dir, "../../../packages/i18n/src/locales");
    const sources = readdirSync(dir).filter((f) => f.endsWith(".source.json"));
    expect(sources.length).toBe(12);
    for (const file of sources) {
      const source = JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, { value: string }>;
      expect([file, source["agentPage.memory.noLearning"]?.value]).toEqual([file, english]);
    }
  });
});
