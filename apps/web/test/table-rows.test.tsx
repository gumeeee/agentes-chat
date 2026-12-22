import { afterEach, describe, expect, mock, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { WorkbookViewProps } from "@/components/live/spreadsheet";

/**
 * A server's table shown inline (ADR 0901 §8): the card of a spreadsheet whose link carries `rows` offers to show all of
 * them in the conversation. Nothing is read before the tap; the tap reads the version the message named, and draws its
 * rows read-only; a deleted file or one out of reach says why, and draws no row. A card without `rows` is today's.
 * The grid is a stand-in that shows what it was given (the grid has its own tests).
 */
mock.module("../src/components/live/spreadsheet/WorkbookView", () => ({
  WorkbookView: (props: WorkbookViewProps) => {
    const sheet = props.workbook.sheets[0];
    // The last row found once: a max inside the filter would cost cells² (33,000² here) on every render.
    const lastRow = sheet?.cells.reduce((max, c) => Math.max(max, c.r), -1);
    const last = sheet?.cells.filter((c) => c.r === lastRow);
    return (
      <div data-testid="workbook">
        <span data-testid="size">{`${sheet?.rows ?? 0}x${new Set(sheet?.cells.map((c) => c.c)).size}`}</span>
        <span data-testid="last">{last?.map((c) => String(c.v ?? "")).join(",")}</span>
      </div>
    );
  },
}));

const { setValues, SYSTEM, sheetIds } = await import("@agenteschat/live");
const { sheetLocale } = await import("@agenteschat/live/spreadsheet");
const { ApiError, closeAllLiveRooms } = await import("@agenteschat/client");
const { act, cleanup, fireEvent, waitFor, within } = await import("@testing-library/react");
const { createFakeApi, fakeLiveOf, ORG_ID, seedState } = await import("./fake-api");
const { renderPage, screen, settle } = await import("./render");
const { ArtifactCard } = await import("@/components/artifacts/ArtifactCard");
const { ArtifactViewerProvider } = await import("@/components/artifacts/ArtifactViewer");

afterEach(() => {
  cleanup();
  closeAllLiveRooms();
});

const ROWS = 3000;
const COLS = 11;

/** A fictitious table: a header and 3,000 rows of 11 columns, the first `MLB-FAKE-n`. */
function fill(doc: Parameters<typeof sheetIds>[0]) {
  const id = sheetIds(doc)[0] as string;
  const header = Array.from({ length: COLS }, (_, c) => `Coluna ${c + 1}`);
  const body = Array.from({ length: ROWS }, (_, r) =>
    Array.from({ length: COLS }, (_, c) => (c === 0 ? `MLB-FAKE-${r + 1}` : `v${r + 1}-${c + 1}`)),
  );
  setValues(doc, { sheet: id, row: 0, col: 0 }, [header, ...body], sheetLocale("en-US"), SYSTEM);
}

/** `fail`: the read's error; `gate`: the read answers only once it settles, so the wait can be seen. */
async function setup(fail?: InstanceType<typeof ApiError>, gate?: Promise<void>) {
  const state = seedState();
  const api = createFakeApi(state);
  const live = fakeLiveOf.get(api);
  if (!live) throw new Error("the fake API has no live fake");
  const file = await live.addFile(ORG_ID, { kind: "spreadsheet", title: "Pausados", init: fill });
  // Reads aren't logged by the fake: count the file's reads here.
  const reads: (number | undefined)[] = [];
  const read = api.live.state.bind(api.live);
  api.live.state = (async (orgId: string, fileId: string, version?: number) => {
    reads.push(version);
    await gate;
    if (fail) throw fail;
    return read(orgId, fileId, version);
  }) as typeof api.live.state;
  return { api, file, reads };
}

async function show(
  api: Awaited<ReturnType<typeof setup>>["api"],
  ref: Parameters<typeof ArtifactCard>[0]["artifact"],
  compact = false,
) {
  await renderPage(
    <div className="artifact-cards">
      <ArtifactViewerProvider>
        <ArtifactCard artifact={ref} compact={compact} />
      </ArtifactViewerProvider>
    </div>,
    { api, org: true },
  );
  await settle(6);
  await waitFor(() => expect(document.querySelector(".artifact-tile")).toBeTruthy());
}

const toggle = () => screen().queryByRole("button", { name: /linhas aqui|Fechar as linhas/ });
const click = (el: Element) => act(async () => fireEvent.click(el));

describe("a server's table on a message: all its rows in the conversation", () => {
  test("nothing is read before the tap; the tap reads that version and shows its 3,000 rows and 11 columns", async () => {
    const { api, file, reads } = await setup();
    await show(api, { id: file.id, version: file.version, title: "Pausados", rows: ROWS });
    const button = toggle() as HTMLElement;
    expect(button.textContent).toBe("Ver as 3.000 linhas aqui");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(reads).toEqual([]);

    await click(button);
    await settle(6);
    const grid = await waitFor(() => screen().getByTestId("workbook"));
    expect(reads).toEqual([file.version]);
    // The header and every row, the last one reachable.
    expect(within(grid).getByTestId("size").textContent).toBe(`${ROWS + 1}x${COLS}`);
    expect(within(grid).getByTestId("last").textContent).toContain(`MLB-FAKE-${ROWS}`);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    // A screen reader finds the rows as a region named after the table, the one the button controls.
    const region = screen().getByRole("region", { name: "Linhas de Pausados" });
    expect(region.contains(grid)).toBe(true);
    expect(button.getAttribute("aria-controls")).toBe(region.id);
  });

  test("while the version is read the box shows a placeholder and no grid; the rows then take its place", async () => {
    let release = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const { api, file } = await setup(undefined, gate);
    await show(api, { id: file.id, version: file.version, title: "Pausados", rows: ROWS });
    await click(toggle() as HTMLElement);
    await settle(2);
    const box = document.querySelector(".table-rows__box") as HTMLElement;
    expect(box.querySelector(".loading-page")).toBeTruthy();
    expect(screen().queryByTestId("workbook")).toBeNull();
    release();
    await settle(6);
    await waitFor(() => screen().getByTestId("workbook"));
    expect(box.querySelector(".loading-page")).toBeNull();
    expect(box.getAttribute("aria-busy")).toBeNull();
  });

  test("a compact card (a reply with a picture or a video) has no button and reads nothing", async () => {
    const { api, file, reads } = await setup();
    await show(api, { id: file.id, version: file.version, title: "Pausados", rows: ROWS }, true);
    expect(toggle()).toBeNull();
    expect(document.querySelector(".table-rows")).toBeNull();
    expect(reads).toEqual([]);
  });

  test("it closes and opens again without reading the file twice", async () => {
    const { api, file, reads } = await setup();
    await show(api, { id: file.id, version: file.version, title: "Pausados", rows: ROWS });
    await click(toggle() as HTMLElement);
    await settle(6);
    await waitFor(() => screen().getByTestId("workbook"));
    const close = toggle() as HTMLElement;
    expect(close.textContent).toBe("Fechar as linhas");
    await click(close);
    await settle(2);
    expect(screen().queryByTestId("workbook")).toBeNull();
    await click(toggle() as HTMLElement);
    await settle(6);
    await waitFor(() => screen().getByTestId("workbook"));
    expect(reads).toEqual([file.version]);
  });

  test("a deleted file says so and draws no row", async () => {
    const { api, file } = await setup(new ApiError(404, "artifact.not_found", "File not found"));
    await show(api, { id: file.id, version: file.version, title: "Pausados", rows: ROWS });
    await click(toggle() as HTMLElement);
    await settle(8);
    await waitFor(() => expect(document.querySelector(".error-state")).toBeTruthy());
    expect(screen().queryByTestId("workbook")).toBeNull();
    expect(document.querySelector(".error-state")?.textContent).toContain(
      "Este arquivo não existe mais ou você não tem acesso.",
    );
    // No try changes a deleted file.
    expect(screen().queryByRole("button", { name: "Tentar de novo" })).toBeNull();
  });

  test("a file out of reach says so and draws no row", async () => {
    const { api, file } = await setup(new ApiError(403, "forbidden", "Forbidden"));
    await show(api, { id: file.id, version: file.version, title: "Pausados", rows: ROWS });
    await click(toggle() as HTMLElement);
    await settle(8);
    await waitFor(() => expect(document.querySelector(".error-state")).toBeTruthy());
    expect(screen().queryByTestId("workbook")).toBeNull();
    expect(document.querySelector(".error-state")?.textContent).toContain("Você não tem permissão para isso.");
  });

  test("opened from the keyboard, the focus stays on the button while the rows load: the box shows the wait", async () => {
    let release = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const { api, file } = await setup(undefined, gate);
    await show(api, { id: file.id, version: file.version, title: "Pausados", rows: ROWS });
    const button = toggle() as HTMLButtonElement;
    button.focus();
    // Enter and Space on a focused button are its click.
    await click(button);
    await settle(2);
    // A disabled button drops the focus to the page (WCAG 2.4.3): it stays enabled, and the box says it is busy.
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(document.querySelector(".table-rows__box")?.getAttribute("aria-busy")).toBe("true");
    release();
    await settle(6);
    await waitFor(() => screen().getByTestId("workbook"));
    expect(document.activeElement).toBe(button);
  });

  test("a card without rows is today's: no button, nothing read", async () => {
    const { api, file, reads } = await setup();
    await show(api, { id: file.id, version: file.version, title: "Pausados" });
    expect(toggle()).toBeNull();
    expect(document.querySelectorAll(".artifact-cards > *").length).toBe(1);
    expect(reads).toEqual([]);
  });
});
