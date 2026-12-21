import { afterEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { cellsMap, parseCellKey, rowIds, sheetIds } from "@agenteschat/live";
import { closeWorlds, world } from "./autonomy/harness";

// ADR 0901: a table is saved whole or not at all. When the stored spreadsheet holds fewer rows than the table sent, the
// file is deleted and the model is told. The store is read through a stand-in that loses a row, since a real save
// doesn't.

setDefaultTimeout(60_000);
afterEach(closeWorlds);

const store = { ...(await import("../src/live/store")) };
let lose = false;
mock.module("../src/live/store", () => ({
  ...store,
  loadHeadDoc: async (...args: Parameters<typeof store.loadHeadDoc>) => {
    const head = await store.loadHeadDoc(...args);
    if (head && lose) {
      const sheet = sheetIds(head.doc)[0] ?? "";
      const cells = cellsMap(head.doc, sheet);
      const gone = [...(cells?.keys() ?? [])].filter((k) => parseCellKey(k)?.[0] === rowIds(head.doc, sheet)[1]);
      for (const key of gone) cells?.delete(key);
    }
    return head;
  },
}));
const { saveServerTable } = await import("../src/connectors/table");

test("rows lost on the way to the store: the file is deleted, the model reads that not all were saved", async () => {
  const w = await world({ agents: ["kai"], script: { kai: [{ text: "Pronto." }] } });
  await w.say("@kai oi");
  await w.settle();
  const [run] = await w.runs("kai");
  if (!run) throw new Error("no run");
  const ctx = { ...run, db: w.db, runId: run.id };
  const table = {
    title: "Itens",
    columns: ["A", "B"],
    rows: [
      ["x", "1"],
      ["y", "2"],
    ],
  };
  lose = true;
  const made = await saveServerTable({ artifacts: w.f.artifactDeps }, ctx, { serverId: "s", tool: "t" }, table);
  lose = false;
  expect(made).toEqual({ note: expect.stringContaining("not all of its rows were saved"), data: {} });
  const left = await w.db.query.artifacts.findMany();
  expect(left.filter((a) => a.kind === "spreadsheet" && !a.deletedAt)).toEqual([]);
});
