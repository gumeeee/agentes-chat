# 0274. A listed server's text posted as it came

- Status: Proposed. Amended 2026-12-08: a text that comes with its server's card closes the reply (§3)
- Date: 2026-12-02
- Extends: ADR 0181 (the list of an instance's own MCP hosts), ADR 0190 (a listed server's `_meta` on a tool result),
  ADR 0217 (pictures go on the reply), ADR 0207 (one line before slow work), ADR 0053 §5 (a background run speaks
  through its cards)
- Code: `packages/config/src/schema.ts` (`MCP_CALLER_IDENTITY` takes `host:port`), `packages/engine/src/connectors/mcp.ts`
  (a result's `_meta`), `run-tools.ts` (`ToolSideEffects.published`, `absorbToolData`), `executor.ts` (`post`, the
  pause, `askWithCard`, `suspendedByBridge`, `takeMemoryUpdates`); tests `packages/engine/test/published-text.test.ts`

## Context

The run posts the model's own words from that turn before a question card. A connector whose answer must be read
before the card (a record to decide on, with its pictures) depends on the model copying that answer. When the model calls
`ask_user` without writing anything, the card goes out alone. The pictures the run showed then ride on its next message,
after the card. Measured on one instance, 8 of 33 cards in a day went out without the text they decide on.

## Decision

1. A server listed in `MCP_CALLER_IDENTITY` (ADR 0181) may add `_meta["chat.agentes/publish"] = { "text": "…" }` to a
   tool result. Any other server's key is ignored, as with ADR 0190's mark. Otherwise a member's personal connection
   could speak as the agent in rooms other people read.
2. The list takes `host:port` as well as `host`. It is matched against the address's `host`, which keeps a port that is
   not https's own, so a port makes a rule stricter, never looser.
3. The run keeps the text and posts it before the next message the run posts: its reply, the lead of a pause, or the
   text alone before the cards when the model wrote nothing. This holds on every path that pauses on a card, a computer
   brain's bridged calls included. There, the text is posted when the turn ends, timed just before the card, as the
   brain's own lead is. The model's words follow as a message of their own. Words equal to the text once whitespace is
   collapsed are not posted twice. Amended 2026-12-08: a text that comes with its server's card (ADR 0190,
   `chat.agentes/choices`) closes the reply. The run posts the text with the card and none of the model's words after
   it, so the card is the last thing in the room and the end-of-turn judge has no words to hold against it. One
   exception: when the run then pauses on a question (`ask_user`), the pause keeps its order, so the model's lead and
   the question still come after the card (`published-text.test.ts`, "a pause after a connector's card keeps its
   order").
4. Files waiting for the reply (ADR 0217) go on the published text's message.
5. The model never writes the text, but every rule of the run's own posts applies to it: credentials are masked as in
   any reply (ADR 0053 §3, ADR 0117), the right hand's scrub (ADR 0137 §4), `readOutside`, confidential threads. The
   message says where it came from (`meta.published`: connection and tool). A result the server also marks
   confidential (ADR 0190) publishes nothing: its stub keeps the result's `data`, and a computer brain's run would post
   the text in the clear.
6. A background run posts it only right before a card or a hand-off, never alone. Otherwise ADR 0053 §5 stands.
7. A text over 16,000 UTF-16 units is refused whole, and the tool's step says so. Nothing is cut.
8. The tool's `content` is unchanged: the model still reads what the server answered.

## Consequences

- A connector can rely on its text being seen before the decision it asks for, whatever the model writes.
- An instance that lists no server sees no change.
- Listing a host turns on more than this. Its calls carry the signed caller statement (ADR 0181, `callerStatement` in
  `connectors/mcp.ts`), and its reads count as `server: "vouched"` for the confidential lock
  (`tools/confidential-lock.ts`). It also may mark results confidential (ADR 0190). An operator who lists a host for
  this feature grants all of these.
- A listed server can put words in the chat without the model. They go out as the server wrote them: links stay live
  (`inertLinks` applies only in a confidential thread), and Markdown is drawn as Markdown. Only credentials are masked.
  The documentation of `MCP_CALLER_IDENTITY` says so.

## Alternatives considered

- Asking the model harder to copy the text: measured, it still skips the text on a quarter of the cards.
- Posting the text inside the card: a card holds one short question, and a record with pictures does not fit in it.
- Any connected server may publish: simpler to set up, but a person's own connection could speak as the agent, with
  live links, unfiltered.
- Listing the host without a port only: the server would need to sit behind https on 443 with a trusted certificate,
  which is more than an address on a private network needs.
