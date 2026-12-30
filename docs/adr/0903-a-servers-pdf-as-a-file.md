# 0903. A listed server's PDF as a file

- Status: Proposed
- Date: 2026-12-30
- Extends: ADR 0900 (a listed server's `_meta` on a tool result), ADR 0901 (a listed server's table as a spreadsheet),
  ADR 0181 (the list of an instance's own MCP hosts), ADR 0190 (confidential results), ADR 0025 (uploaded files),
  ADR 0197 (several files on one reply)
- Code: `packages/engine/src/connectors/file.ts` (the key, its checks, the file), `connectors/table.ts`
  (`missingPermission`, shared), `connectors/mcp.ts` (when it counts, and the cards of both keys together); tests
  `packages/engine/test/connector-file.test.ts`

## Context

A listed server may already build a report as a PDF. Today the only way for it to reach people is for the model to
carry the bytes, which it can't: a tool's result is cut at 50,000 characters, and a model that copies a file's text
changes it. The people asking need the file exactly as the server made it, in the conversation, to download.

## Decision

1. A server listed in `MCP_CALLER_IDENTITY`, over https, may add a PDF to a tool result:

   ```json
   {
     "_meta": {
       "chat.agentes/file": {
         "title": "Monthly report",
         "name": "monthly-report.pdf",
         "data": "JVBERi0xLjQK…"
       }
     }
   }
   ```

   `title`: up to 200 characters, shown on the card. `name`: the file's name. `data`: the file in base64, standard
   alphabet with padding, no line breaks.
2. The key is ignored from any other server, on a failed call, and on a result marked confidential, as the table's is.
3. Only a PDF is taken, and it is read from its content: it starts with `%PDF-` and ends with `%%EOF` (only white space
   after it). The name and anything the server says about the type are never trusted. The stored type is always
   `application/pdf`; the title and the name first lose what hides or reorders text (`cleanOutside`) and every control
   character, line breaks and U+0080 to U+009F included; the name is then cleaned as an uploaded file's
   (`cleanFileName`: no folders, at most 255 characters) and ends in `.pdf`, which is added when it is missing and
   the name cut back to 255 characters with the extension kept. Base64 that is not exactly the
   encoding of some bytes (a character outside the alphabet, a line break, a wrong length, bits left after the last
   character) is refused, and so is empty data.
4. At most 10 MB once decoded. A report as a PDF is rarely a tenth of that, and the limit is far
   below a Drive file's (`ARTIFACT_LIMITS.fileBytes`) because this one arrives inside one tool result, in memory, as
   base64 (a third larger), once per call and with no way to stop it midway. The size is worked out from the length of
   the text before anything is decoded, so a huge send costs no memory. Measured: nothing on the way cuts a result
   first. The MCP client (`mcpSessionOver`, `tolerantMcpFetch`) reads the whole answer and has no size limit of its
   own, only the SDK's request timeout, and the answer never passes one of our routes (`maxRequestBodySize` is for
   uploads). A test sends a 10 MB PDF, about 14 MB of JSON, over HTTP and finds it whole.
5. The engine saves it with `createFileArtifact`, in the run's conversation and by the calling agent, as
   `create_artifact` would: its card goes on the reply, and who reads the conversation reads the file. The agent needs
   the same right ("Write files", `drive:write`), through the same check as a table's (`missingPermission`). Without it
   nothing is made, and the model reads which permission is missing. The right is checked before the data is read, so
   an agent that may not save decodes nothing. A run of a confidential conversation makes no
   file either.
6. The model never reads the file. After the server's own answer, outside its envelope, it reads the platform's line
   `PDF criado: "<name>"`, with the file's id and the request not to make it again. The name is the server's text:
   it is quoted, cut to 100 characters, and the line says it is not an instruction. A refusal reads
   `No PDF was made of the file that came with this answer: <why>.`, and names places and counts, never a value.
7. No byte of the file goes to a step, a log, the audit or an error. A failure logs the kind of error alone, since a
   failed save's message may quote what it was saving. The platform's own refusals while saving (storage full, a day's
   uploads reached) already say why to a person and quote nothing of the file, so the model reads that sentence; any
   other error reads "saving it failed". It never throws: the tool's answer stands whatever happens to
   the file.
8. One answer may carry a table and a PDF. Each is saved or refused on its own, both cards go on the reply (their lists
   are joined, never one over the other), and the model reads both lines.

## Consequences

- A report a server already makes reaches people as a file card, with its name and a download, with no model in
  between. The card is the one every uploaded file has: nothing changes in the apps.
- An instance that lists no server sees no change, and neither does a listed server that sends no file.
- Listing a host now also lets it have PDFs saved, in the name of an agent that may make files. The documentation of
  `MCP_CALLER_IDENTITY` says so.
- Each call makes a new file. Nothing is updated or replaced.
- A file that starts and ends like a PDF is not proven to be a valid one: it is downloaded as an attachment and never
  rendered on the app's origin, as every file an agent makes.
- A PDF with bytes after its `%%EOF` is refused. Producers end the file there; a server whose library adds more can
  trim it.

## Alternatives considered

- Any file type: each needs its own content check, and a wrong one lets a page the server wrote be served as a file.
- The type taken from the name or from the server's word: a page named `.pdf` would pass.
- The model passing the bytes to `create_artifact`: this is what fails today.
- A link the server returns: people would need access to that server, and the file would not be in the Drive.
- Cutting a file that is too long: half a PDF is not a PDF.
