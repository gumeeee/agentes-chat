import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { eq, schema } from "@agenteschat/db";
import { SYSTEM, spreadsheetFromData, type WorkbookData } from "@agenteschat/live";
import {
  artifactFile,
  createChannel,
  createLiveFile,
  createTableSpreadsheet,
  exportLive,
  NotFoundError,
  officeLiveExporter,
  setLiveExporter,
} from "../src";
import { addMember, type Fixture, setup } from "./fixtures";
import { personActor } from "./live-fixtures";

/** A spreadsheet's PDF (ADR 0901): its first sheet as a landscape table, every row and column of it. */

let f: Fixture;
beforeEach(async () => {
  f = await setup();
  await speaks("en");
  setLiveExporter(officeLiveExporter);
});
afterEach(() => f.close());
afterAll(() => setLiveExporter(null));

const speaks = (locale: string) => f.db.update(schema.users).set({ locale }).where(eq(schema.users.id, f.owner.id));
const owner = () => personActor(f.owner.id);

interface Shown {
  text: string;
  x: number;
  y: number;
}
interface PdfPage {
  width: number;
  height: number;
  /** Every text drawn, in the order drawn. */
  shown: Shown[];
  /** The same, joined. */
  text: string;
}

/** What a PDF of this writer shows, page by page, read back through each font's own ToUnicode map. */
function readPdf(bytes: Uint8Array): PdfPage[] {
  const raw = Buffer.from(bytes).toString("latin1");
  const objects = new Map<string, string>();
  for (const m of raw.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj\n/g)) objects.set(m[1] as string, m[2] as string);
  const streamOf = (id: string) => {
    const body = objects.get(id) ?? "";
    const at = body.indexOf("stream\n") + 7;
    const data = body.slice(at, body.lastIndexOf("\nendstream"));
    return body.includes("/FlateDecode") ? inflateSync(Buffer.from(data, "latin1")).toString("latin1") : data;
  };
  const resources = [...objects.values()].find((o) => o.startsWith("<< /Font <<")) ?? "";
  const fonts = new Map<string, Map<string, string>>();
  for (const [, name, id] of resources.matchAll(/\/(F\d+) (\d+) 0 R/g)) {
    const unicode = /\/ToUnicode (\d+) 0 R/.exec(objects.get(id as string) ?? "")?.[1];
    const map = new Map<string, string>();
    for (const [, gid, hex] of (unicode ? streamOf(unicode) : "").matchAll(/^<([0-9a-f]{4})> <([0-9a-f]+)>$/gm)) {
      map.set(
        gid as string,
        Buffer.from(hex as string, "hex")
          .swap16()
          .toString("utf16le"),
      );
    }
    fonts.set(name as string, map);
  }
  const kids = /\/Type \/Pages \/Kids \[([^\]]*)\]/.exec(raw)?.[1] ?? "";
  return [...kids.matchAll(/(\d+) 0 R/g)].map(([, id]) => {
    const page = objects.get(id as string) ?? "";
    const box = /\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/.exec(page);
    const content = streamOf(/\/Contents (\d+) 0 R/.exec(page)?.[1] ?? "");
    const shown = [...content.matchAll(/BT \/(F\d+) [\d.]+ Tf ([-\d.]+) ([-\d.]+) Td <([0-9a-f]*)> Tj ET/g)].map(
      (m) => ({
        text: ((m[4] as string).match(/.{4}/g) ?? []).map((g) => fonts.get(m[1] as string)?.get(g) ?? "").join(""),
        x: Number(m[2]),
        y: Number(m[3]),
      }),
    );
    return { width: Number(box?.[1]), height: Number(box?.[2]), shown, text: shown.map((s) => s.text).join("\n") };
  });
}

const COLUMNS = ["Item", "SKU", "Name", "Status", "Price", "Stock"];
const idOf = (i: number) => `ITEM${String(i).padStart(7, "0")}`;
const stock = (rows: number, name = (i: number) => `Product number ${i}`) =>
  Array.from({ length: rows }, (_, i) => [idOf(i), `00${i}`, name(i), "paused", (i + 0.5).toFixed(2), String(i % 9)]);
const saved = (rows: string[][], columns = COLUMNS) =>
  createTableSpreadsheet(f.artifactDeps, owner(), f.org.id, { title: "Stock", columns, rows });
const pdfOf = async (id: string) => (await exportLive(f.artifactDeps, owner(), f.org.id, id, "pdf")).body;
const fromData = (data: WorkbookData) =>
  createLiveFile(f.artifactDeps, owner(), f.org.id, {
    kind: "spreadsheet",
    title: "Made by hand",
    init: (doc) => spreadsheetFromData(doc, data, SYSTEM),
  });

describe("a spreadsheet's PDF", () => {
  for (const count of [2_865, 10_000]) {
    test(`${count} rows: a landscape page, each row once, its header and "page X of Y" on every page`, async () => {
      const file = await saved(stock(count));
      const started = performance.now();
      const out = await exportLive(f.artifactDeps, owner(), f.org.id, file.id, "pdf");
      const ms = Math.round(performance.now() - started);
      expect(out).toMatchObject({ contentType: "application/pdf", filename: "Stock.pdf" });
      const pages = readPdf(out.body);
      console.info(`sheet pdf: ${count} rows, ${pages.length} pages, ${out.body.byteLength} bytes, ${ms} ms`);
      expect(pages.length).toBeGreaterThan(1);
      const ids: string[] = [];
      pages.forEach((page, i) => {
        expect(page.width).toBeGreaterThan(page.height);
        expect(page.shown.slice(0, COLUMNS.length).map((s) => s.text)).toEqual(COLUMNS);
        expect(page.shown.at(-1)?.text).toBe(`page ${i + 1} of ${pages.length}`);
        ids.push(...page.shown.map((s) => s.text).filter((t) => /^ITEM\d{7}$/.test(t)));
      });
      expect(ids).toEqual(Array.from({ length: count }, (_, i) => idOf(i)));
    }, 120_000);
  }

  test("cells are drawn as they are: a name with a bar, Markdown and 60 characters stays in its column", async () => {
    const long = "Kit 3/4 | **Heavy** duty _filter_ with 60 characters, green!";
    expect(long).toHaveLength(60);
    const rows = [
      ["A1", "007", "Hose | red | 2 m", "paused", "10.50", "0"],
      ["A2", "0123", long, "paused", "1", "2"],
      ["A3", "9", "Star \u{1F31F} lamp", "active", "3", "4"],
    ];
    const [page] = readPdf(await pdfOf((await saved(rows)).id));
    if (!page) throw new Error("no page");
    const at = (text: string) => page.shown.find((s) => s.text === text);
    const head = (name: string) => at(name)?.x as number;
    expect(at("Hose | red | 2 m")?.x).toBe(head("Name"));
    expect(at("007")?.x).toBe(head("SKU"));
    expect(page.shown.filter((s) => s.text === "paused").map((s) => s.x)).toEqual([head("Status"), head("Status")]);
    expect(page.text).toContain(long);
    // The engine's fonts have no emoji: the rest of the name is there, in its column.
    expect(page.shown.find((s) => s.text.startsWith("Star"))).toMatchObject({ x: head("Name") });
  });

  test("a text wider than its column goes on below, and one taller than a page on the next pages, all of it", async () => {
    const words = Array.from({ length: 5_000 }, (_, i) => `w${i}`);
    const pages = readPdf(await pdfOf((await saved([["A1", "1", words.join(" "), "x", "1", "2"]])).id));
    expect(pages.length).toBeGreaterThan(1);
    const drawn = pages.flatMap((p) => p.shown.slice(COLUMNS.length, -1).flatMap((s) => s.text.split(" ")));
    expect(drawn.filter((w) => /^w\d+$/.test(w))).toEqual(words);
    // Nothing falls off a page.
    for (const page of pages) for (const s of page.shown) expect(s.y).toBeGreaterThan(0);
  });

  test("every column is drawn inside the page, however many there are", async () => {
    const columns = Array.from({ length: 120 }, (_, i) => `c${i}`);
    const [page] = readPdf(await pdfOf((await saved([columns.map((c) => `v${c}`)], columns)).id));
    if (!page) throw new Error("no page");
    const joined = page.shown.map((s) => s.text).join("");
    for (const c of columns) expect(joined).toContain(`v${c}`);
    for (const s of page.shown) expect(s.x).toBeLessThan(page.width);
  });

  test("only the first sheet, its frozen rows as the header; computed values and numbers as shown", async () => {
    const file = await fromData({
      sheets: [
        {
          name: "Costs",
          rows: 4,
          cols: 2,
          cells: [
            { r: 0, c: 0, v: "Costs of March" },
            { r: 1, c: 0, v: "Item" },
            { r: 1, c: 1, v: "Price" },
            { r: 2, c: 0, v: "Coffee" },
            { r: 2, c: 1, v: 12.5, s: { nf: "0.00" } },
            { r: 3, c: 0, v: "Twice" },
            { r: 3, c: 1, f: "B3*2" },
          ],
          frozen: { rows: 2, cols: 0 },
        },
        { name: "Other", rows: 1, cols: 1, cells: [{ r: 0, c: 0, v: "Elsewhere" }] },
      ],
    });
    const [page, more] = readPdf(await pdfOf(file.id));
    expect(more).toBeUndefined();
    expect(page?.shown.map((s) => s.text)).toEqual([
      "Costs of March",
      "Item",
      "Price",
      "Coffee",
      "12.50",
      "Twice",
      "25",
      "page 1 of 1",
    ]);
  });

  test("an empty spreadsheet still gives a page", async () => {
    const file = await createLiveFile(f.artifactDeps, owner(), f.org.id, { kind: "spreadsheet", title: "Empty" });
    expect(readPdf(await pdfOf(file.id)).map((p) => p.text)).toEqual(["page 1 of 1"]);
  });

  test("in the reader's language, from an older version too", async () => {
    await speaks("pt-BR");
    const file = await saved([["A1", "1", "Lamp", "active", "10.5", "3"]]);
    const now = readPdf(await pdfOf(file.id));
    const v1 = await artifactFile(f.artifactDeps, f.owner.id, f.org.id, file.id, { version: 1, format: "pdf" });
    expect(v1.filename).toBe("Stock-v1.pdf");
    for (const pages of [now, readPdf(v1.body)]) {
      expect(pages[0]?.shown.at(-1)?.text).toBe("página 1 de 1");
      // Numbers as this person sees them on the screen.
      expect(pages[0]?.shown.map((s) => s.text)).toContain("10,5");
    }
  });

  test("someone who doesn't read the file finds no file, now or at a version", async () => {
    const ana = await addMember(f.db, f.org.id, "member", "ana");
    const secret = await createChannel(f.db, f.owner.id, f.org.id, { name: "stock", visibility: "private" });
    const file = await createTableSpreadsheet(f.artifactDeps, owner(), f.org.id, {
      title: "Stock",
      columns: COLUMNS,
      rows: stock(1),
      channelId: secret.id,
    });
    await expect(exportLive(f.artifactDeps, personActor(ana.id), f.org.id, file.id, "pdf")).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      artifactFile(f.artifactDeps, ana.id, f.org.id, file.id, { version: 1, format: "pdf" }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});
