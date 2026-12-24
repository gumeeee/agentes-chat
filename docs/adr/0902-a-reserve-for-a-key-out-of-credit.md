# 0902. A reserve for an AI key out of credit

- Status: Proposed
- Date: 2026-12-23
- Extends: ADR 0053 (a routine's failures and its pause), ADR 0135 (a widget's routine), ADR 0177 (what the right hand
  tells), ADR 0190 (one provider for a confidential conversation)
- Code: `packages/engine/src/no-credit.ts` (the note on the key, who stands in, `failedForCredit`), `gateway.ts`
  (`noteCredit`), `credentials.ts` (`rotateCredential` takes the note out),
  `router.ts` (`orgModelProvider`), `executor.ts` (`thinkWithReserve`), `routine-ledger.ts` and
  `dashboards/refresh-ledger.ts` (what doesn't count), `team-watch.ts` (`no_credit`),
  `packages/providers/src/anthropic.ts` (`compat.ownThinking`, the spend limit's refusal), `AI_RESERVE_PROVIDER`; tests
  `packages/engine/test/no-credit.test.ts`, `team-watch.test.ts`, `routine-ledger.test.ts`, `dashboard-refresh.test.ts`,
  `apps/server/test/ai-reserve.test.ts`

## Context

When a workspace's AI key runs out of prepaid credit, every agent on it stops. Each scheduled routine fails, and its
fifth failure in a row pauses it (`failing`). Adding credit brings the agents back but not the routines: someone has to
find each one and turn it on again. Nobody is told that the key is the cause, only that routines fail.

Many workspaces keep a second provider's key. Nothing uses it until a person changes the default by hand.

## Decision

1. **The key keeps what its provider last said.** A call refused for want of credit writes
   `provider_credentials.options.noCredit = { since, at }` (`since`: the first refusal in a row, `at`: the last one). The
   key's next answer takes it out, and so does a new secret: the refusal was the old one's. No migration: `options` is a
   JSON column.
2. **A reserve the operator names.** `AI_RESERVE_PROVIDER` is `deepseek` or `anthropic`, empty by default. While the
   workspace's own key was refused in the last 10 minutes, and the workspace has a live key of the reserve that wasn't,
   the workspace's own models are the reserve's: agents on Automático without a key of their own, the router, the
   summaries, the judge. With several keys of a provider, the one its calls take answers for it, whatever the others say.
   After those 10 minutes the first call tries the workspace's own key again. A refused call costs nothing, and an answer
   brings everything back.
3. **A run cut short goes on.** The run that meets the refusal goes on with the reserve's model of the same tier, in the
   same turn: its tools don't run again and its reply is one. The step `modelReserve: { from, to }` says so, and usage is
   recorded on the key that answered. It changes once a claim, so two empty keys end the run.
4. **What never changes provider.** An agent on a fixed model or with a key of its own (someone chose it), a run of a
   confidential conversation (ADR 0190), a reply already being written, and any other refusal: a wrong key, a rate limit,
   an outage, the model refusing the text.
5. **An empty key isn't a routine's failure.** A routine run that ends on it stays in the history as failed. It doesn't
   count toward the five failures, sends no `routine_failed` and isn't run again: the routine runs at its next slot.
   Failures for other causes count as before, with or without these in between. A widget's routine follows the same rule.
   Only a key of the workspace refused during that run excuses it (`failedForCredit`), and never a run that thought on a
   computer, whatever key ran out meanwhile. The account there is noted on no key and told by no `no_credit`, so its
   failures count and are told as before: excusing them would leave the routine failing with nobody told.
6. **Who can add credit is told.** The right hand's `no_credit` goes to who saved the key while they may manage keys,
   else to the first person who may, as something waiting on them, so it reaches their devices. It is told whatever the
   switch says and with no right hand, once each time a key runs out, at the next look (up to 10 minutes). It leaves when
   the key answers. One more key running out takes a new notice in place of the open one: it may be the last that
   thought. It has a daily limit of its own (three rows, as the team rubbing has), so no other notice of the day holds it
   back.
7. **Another model's tool calls.** DeepSeek asks for its own thinking back with every tool call while it thinks. A run
   another provider began has none, so that run goes on with its thinking off (`compat.ownThinking`).
8. **What reads as no credit.** Claude answers a workspace over its monthly limit with a 429
   (`enforced_spend_limit_reached`) that no wait gets past. It was retried as a rate limit, and now reads as no credit.
   The words alone no longer do in an outage (5xx) or in a moderation's refusal: there they may be about an account behind
   the provider's, or the text itself, and the key would be put aside for nothing.

## Consequences

- An instance that sets nothing keeps failing as before, with two differences: its routines stay on, and someone is
  told.
- While the reserve thinks, what agents read goes to its provider. The operator who names it accepts that for the
  workspaces that saved a key of it.
- A confidential conversation the workspace's own provider read first waits for its credit: a new run there ends saying
  the AI changed.
- A reserve that refuses for any other cause (a wrong key, a model that is gone) fails the run as that cause does today:
  it is told the first time and pauses a routine at the fifth. Living on the reserve, not counting it would leave the
  routine failing with nobody told. Try the reserve's key before naming it.
- A reserve nobody calls keeps its note, and its notice stays open, until it is called again or someone puts the notice
  away.
- The first run of each 10 minutes spends one refused call more.

## Alternatives considered

- Counting these failures and turning the routines on again once a key answers: more state, and it can't tell a routine
  a person turned off meanwhile.
- Another provider for any error: it would hide a wrong key, and a rate limit or an outage already waits and retries.
- A reserve chosen in each workspace's settings: a screen, a permission and 14 languages for one line that the person who
  runs the server sets once. It can come later without changing the rest.
