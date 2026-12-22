import type { ApiClient, Message } from "@agenteschat/client";
import { SYSTEM, setValues, sheetIds, sheetLocale } from "@agenteschat/live";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
import { type FakeState, fakeLiveOf } from "../../test/fake-api";
import { ADA_ID, ENG_ID, ORG_ID, screen } from "../app";
import { said } from "./said";

const meta = {
  title: "Web/Chat/Table rows",
  parameters: {
    covers: {
      route: "/org/$orgId/c/$channelId",
      files: ["components/live/spreadsheet/TableRows.tsx"],
    },
  },
} satisfies Meta;
export default meta;

const ENG = `/org/${ORG_ID}/c/${ENG_ID}`;
const page = () => within(document.body);
const ROWS = 3000;
const COLUMNS = [
  "Item",
  "Title",
  "Status",
  "Price",
  "Stock",
  "Sold",
  "Views",
  "Category",
  "Shipping",
  "Updated",
  "Note",
];

/** A server's table an agent saved to see inline: 3,000 made-up rows of 11 columns, its link saying how many. */
const withTable = () => {
  let seeded: FakeState | undefined;
  return {
    state: (s: FakeState) => {
      seeded = s;
      return s;
    },
    prepare: async (api: ApiClient) => {
      const live = fakeLiveOf.get(api);
      if (!live) throw new Error("no live fake");
      const file = await live.addFile(ORG_ID, {
        kind: "spreadsheet",
        title: "Paused listings",
        channelId: ENG_ID,
        init: (doc) => {
          const id = sheetIds(doc)[0] as string;
          const body = Array.from({ length: ROWS }, (_, r) => [
            `ITEM-FAKE-${r + 1}`,
            `Sample product ${r + 1}`,
            "paused",
            10 + (r % 90),
            r % 7,
            r % 13,
            r * 3,
            `Category ${(r % 5) + 1}`,
            r % 2 ? "free" : "paid",
            "2027-01-15",
            "",
          ]);
          setValues(doc, { sheet: id, row: 0, col: 0 }, [COLUMNS, ...body], sheetLocale("en-US"), SYSTEM);
        },
      });
      seeded?.messages.push(
        said("table-1", { type: "agent", id: ADA_ID }, "Here are the paused listings.", 1, {
          agentRunId: "r-table",
          meta: { artifacts: [{ id: file.id, version: file.version, title: file.title, rows: ROWS }] },
        } as Partial<Message>),
      );
    },
  };
};

// By its count, in any language the catalog is set to: "3,000" or "3.000" from ROWS.
const COUNT = new RegExp(String(ROWS).replace(/\B(?=(\d{3})+$)/g, "[,.]"));
const offer = () => page().findByRole("button", { name: COUNT, expanded: false }, { timeout: 5000 });

/** The card and its offer: nothing read yet. */
export const Offer: StoryObj = screen(ENG, {
  ...withTable(),
  play: async () => {
    await offer();
  },
});

/** Tapped: every row in the conversation, read-only, the grid scrolling inside its box. */
export const AllRows: StoryObj = screen(ENG, {
  ...withTable(),
  play: async () => {
    await userEvent.click(await offer());
    await waitFor(() => expect(document.querySelector(".table-rows__sheet canvas")).toBeTruthy(), { timeout: 10000 });
  },
});
