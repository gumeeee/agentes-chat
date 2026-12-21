import type { SheetData } from "@agenteschat/live";
import { n, PdfDoc, shown, width } from "./slides-pdf";

/**
 * A sheet as a PDF table (ADR 0901 §7): landscape A4, small print, every row and column that holds something. Cells
 * are drawn as they are, straight on the page and never through Markdown, so a `|` or `**` in a name is just text. A
 * text wider than its column goes on below; the header and "page X of Y" are on every page.
 */

const PAGE = { w: 841.89, h: 595.28 };
const MARGIN = 28;
const SIZE = 8;
const LEAD = 10;
const PAD = 3;
/** Narrower than this a column has no room for a word: with more columns than fit, the page gets wider instead. */
const MIN_COLUMN = 28;
const FOOT = MARGIN + LEAD + 4;
const TOP = PAGE.h - MARGIN;

type Face = "F1" | "F2";
interface Cell {
  text: string;
  /** Numbers are set against the right edge. */
  number: boolean;
}

/** What a cell shows, without the characters no font draws (control and joining marks); its line breaks stay. */
const clean = (text: string) =>
  text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[^\P{C}\n]|\ufe0f/gu, "");

/** The columns' widths: each its content's, and past the page the wide ones share what the narrow ones leave. */
function columnWidths(natural: number[], room: number): number[] {
  const out = [...natural];
  let open = natural.map((_, i) => i);
  let left = room;
  while (open.length > 0) {
    const share = left / open.length;
    const fits = open.filter((i) => (natural[i] ?? 0) <= share);
    if (fits.length === 0) {
      for (const i of open) out[i] = share;
      break;
    }
    for (const i of fits) left -= natural[i] ?? 0;
    open = open.filter((i) => !fits.includes(i));
  }
  return out;
}

/** `pageLine` writes a page's foot, once the number of pages is known. */
export function sheetPdf(
  sheet: Pick<SheetData, "cells" | "frozen">,
  title: string,
  pageLine: (page: number, pages: number) => string,
): Uint8Array {
  const doc = new PdfDoc();
  const measure = (text: string, face: Face) => width(doc.fonts, text, face, SIZE);

  const grid = new Map<number, Map<number, Cell>>();
  for (const cell of sheet.cells) {
    const text = clean(cell.t ?? cell.e ?? (cell.v === undefined ? "" : String(cell.v)));
    if (!text.trim()) continue;
    const row = grid.get(cell.r) ?? new Map<number, Cell>();
    grid.set(cell.r, row);
    row.set(cell.c, { text, number: typeof cell.v === "number" });
  }
  const rowsAt = [...grid.keys()].sort((a, b) => a - b);
  const columns = [...new Set([...grid.values()].flatMap((row) => [...row.keys()]))].sort((a, b) => a - b);
  const frozen = Math.max(1, sheet.frozen?.rows ?? 0);
  const isHeader = (r: number) => r < frozen || r === rowsAt[0];

  const natural = columns.map(() => MIN_COLUMN);
  for (const [r, row] of grid) {
    columns.forEach((c, i) => {
      for (const line of row.get(c)?.text.split("\n") ?? []) {
        natural[i] = Math.max(natural[i] ?? 0, measure(line, isHeader(r) ? "F2" : "F1") + 2 * PAD + 0.1);
      }
    });
  }
  const room = Math.max(PAGE.w - 2 * MARGIN, columns.length * MIN_COLUMN);
  const size = { w: room + 2 * MARGIN, h: PAGE.h };
  const widths = columnWidths(natural, room);
  const lefts: number[] = [];
  let edge = MARGIN;
  for (const w of widths) {
    lefts.push(edge);
    edge += w;
  }

  /** A text's lines in `max` points: broken between words, and inside one only when it is wider than the column. */
  const wrap = (text: string, face: Face, max: number): string[] => {
    const lines: string[] = [];
    for (const paragraph of text.split("\n")) {
      if (measure(paragraph, face) <= max) {
        lines.push(paragraph);
        continue;
      }
      let line = "";
      let used = 0;
      for (const word of paragraph.match(/\s+|\S+/g) ?? []) {
        const w = measure(word, face);
        if (used + w <= max) {
          line += word;
          used += w;
          continue;
        }
        if (line) lines.push(line.trimEnd());
        line = "";
        used = 0;
        if (!word.trim()) continue;
        for (const ch of w <= max ? [word] : word) {
          const step = measure(ch, face);
          if (line && used + step > max) {
            lines.push(line);
            line = "";
            used = 0;
          }
          line += ch;
          used += step;
        }
      }
      if (line) lines.push(line.trimEnd());
    }
    return lines;
  };

  const put = (ops: string[], text: string, face: Face, x: number, y: number) => {
    if (text) ops.push(`BT /${face} ${SIZE} Tf ${n(x)} ${n(y)} Td ${shown(doc.fonts, text, face)} Tj ET`);
  };

  interface Row {
    face: Face;
    cells: { x: number; right: number; number: boolean; lines: string[] }[];
    lines: number;
  }
  const rowOf = (r: number): Row => {
    const face = isHeader(r) ? "F2" : "F1";
    const cells: Row["cells"] = [];
    columns.forEach((c, i) => {
      const cell = grid.get(r)?.get(c);
      if (!cell) return;
      const x = (lefts[i] ?? 0) + PAD;
      const right = (lefts[i] ?? 0) + (widths[i] ?? 0) - PAD;
      cells.push({ x, right, number: cell.number, lines: wrap(cell.text, face, right - x) });
    });
    return { face, cells, lines: Math.max(1, ...cells.map((c) => c.lines.length)) };
  };
  const heightOf = (lines: number) => lines * LEAD + 2 * PAD;
  /** Lines `from` to `from + count` of a row with its top at `y`, and the rule under it. */
  const drawRow = (ops: string[], row: Row, y: number, from: number, count: number) => {
    const bottom = y - heightOf(count);
    if (row.face === "F2") ops.push(`0.95 g ${MARGIN} ${n(bottom)} ${n(room)} ${n(y - bottom)} re f 0 g`);
    for (const cell of row.cells) {
      for (let k = 0; k < count; k++) {
        const line = cell.lines[from + k] ?? "";
        const x = cell.number ? Math.max(cell.x, cell.right - measure(line, row.face)) : cell.x;
        put(ops, line, row.face, x, y - PAD - SIZE - k * LEAD);
      }
    }
    ops.push(`0.85 G 0.4 w ${MARGIN} ${n(bottom)} m ${n(MARGIN + room)} ${n(bottom)} l S`);
    return bottom;
  };

  const header = rowsAt.filter(isHeader).map(rowOf);
  // A header that would fill half of every page is drawn once, as any row.
  const repeats = header.reduce((sum, row) => sum + heightOf(row.lines), 0) <= (TOP - FOOT) / 2;
  const pages: string[][] = [];
  let ops: string[] = [];
  let y = TOP;
  let first = TOP;
  const turn = () => {
    ops = [];
    pages.push(ops);
    y = TOP;
    if (repeats) for (const row of header) y = drawRow(ops, row, y, 0, row.lines);
    first = y;
  };
  turn();
  for (const r of rowsAt) {
    if (repeats && isHeader(r)) continue;
    const row = rowOf(r);
    // Whole on one page when a page holds it; taller than that, it goes on from page to page.
    if (heightOf(row.lines) > y - FOOT && y < first) turn();
    for (let from = 0; from < row.lines; ) {
      const count = Math.min(row.lines - from, Math.floor((y - FOOT - 2 * PAD) / LEAD));
      y = drawRow(ops, row, y, from, count);
      from += count;
      if (from < row.lines) turn();
    }
  }
  pages.forEach((page, i) => {
    const line = pageLine(i + 1, pages.length);
    put(page, line, "F1", size.w - MARGIN - measure(line, "F1"), MARGIN);
  });
  return doc.bytes(pages, title, size);
}
