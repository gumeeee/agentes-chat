# 0901. A listed server's table as a spreadsheet

- Status: Proposed
- Date: 2026-12-21
- Extends: ADR 0900 (a listed server's `_meta` on a tool result), ADR 0181 (the list of an instance's own MCP hosts),
  ADR 0190 (confidential results), ADR 0196 (live files), ADR 0197 (several files on one reply), ADR 0198 (live files
  as Office files and PDF)
- Code: `packages/engine/src/connectors/table.ts` (the key, its checks, the file), `connectors/mcp.ts` (when it counts),
  `tools/gateway.ts` (`ToolOutput.note`), `office/sheet-pdf.ts` and `live/office.ts` (the PDF); tests
  `packages/engine/test/connector-table.test.ts`, `packages/engine/test/sheet-pdf.test.ts`

## Context

An agent asked for a list of thousands of rows can only get it by reading it and writing it again. A tool's result is
cut at 50,000 characters, and a model that copies rows drops some and changes others. The people asking need the whole
list, exactly as the system that holds it has it.

## Decision

1. A server listed in `MCP_CALLER_IDENTITY`, over https, may add a table to a tool result:

   ```json
   {
     "_meta": {
       "chat.agentes/table": {
         "title": "Items without sales",
         "columns": ["Code", "Name", "Stock"],
         "rows": [["00123", "Bolt M8", 4], ["00124", "Nut M8", null]],
         "total": 2
       }
     }
   }
   ```

   `title`: up to 200 characters. `columns`: their names, none empty. `rows`: a list per row, no wider than the columns,
   each cell a string, a finite number or null, and no row blank. `total` is optional: when it is there it must be the
   number of rows sent, so a server that lost some on the way is caught.
2. The key is ignored from any other server, on a failed call, and on a result marked confidential.
3. The engine saves the table as a live spreadsheet of the run's conversation, by the calling agent, as
   `create_artifact` would: its card goes on the reply, and who reads the conversation reads the file. The agent needs
   the same right ("Write files", `drive:write`). Without it nothing is made, and the model reads which permission is
   missing. A run of a confidential conversation makes no file either.
4. The model never reads the rows from this key. After the server's own answer, outside its envelope, it reads the
   platform's line `Planilha criada: N linhas`, where N is counted in the spreadsheet as stored. The line is fixed text
   that connectors and agents' instructions can name. No row goes to a step, a log, the audit or an error: a refusal
   names places and counts ("row 7 is blank"), and a failure logs the kind of error alone, since a failed insert's
   message quotes what it was inserting.
5. A table is saved whole or not at all: up to 19,999 rows under the header, 500 columns, 300,000 cells, 32,000
   characters a cell and 16 MB of text. Past any of them nothing is made, and the model reads why.
6. A value stays a value. Text that starts with `=`, `+`, `-` or `@` never becomes a formula. Text that is plainly a
   number becomes one, and a code with zeros in front stays text (`tableWorkbook`, as for a table an agent saves).
7. A spreadsheet also downloads as a PDF (More, Download): its first sheet on landscape pages, every row and column, the
   header and "page X of Y" on each page, in the reader's language. Cells are drawn directly, never through Markdown, so a `|` in one moves
   nothing.
8. A table may say `"inline": true` (only `true` or `false`; anything else refuses the table, as a wrong `total`
   does). The reply's link to its file then carries `rows`, the rows counted in the spreadsheet as stored, and the
   file's card offers to show all N rows: a tap reads that version through the read-only route (`?version=`) and
   shows every row and column inside the message, scrolling. Nothing loads before the tap, the route checks the reader's
   access as for opening the file, and a link without `rows` (any other spreadsheet, an older server or app) keeps
   today's card. The same version of the file shared again in the reply keeps `rows`; a newer version drops it.

## Consequences

- A list of any size up to the limits reaches people without the model in between.
- An instance that lists no server sees no change, and neither does a listed server that sends no table.
- Listing a host now also lets it have files made, in the name of an agent that may make them. The documentation of
  `MCP_CALLER_IDENTITY` says so.
- Each call makes a new file. Nothing is updated or replaced.
- A link's `rows` is a fact of one version. A person who opens the file sees it as it is now; the rows in the message
  stay the version the server sent.
- A sheet of many narrow columns gets wider pages than A4, so that each column stays readable.

## Alternatives considered

- The model passing the rows to `create_artifact`: this is what fails today.
- A file (CSV or XLSX) in the result: it needs a parser of untrusted files and a second way to say types.
- A link the server returns: people would need access to that server, and the file would not be in the Drive.
- Cutting a table that is too long: a short list that looks complete is worse than none.
