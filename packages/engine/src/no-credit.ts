import { and, asc, type Executor, eq, schema, sql } from "@agenteschat/db";
import { isComputerBrain } from "./brains/types";
import { defaultCredentials, providerKeyOf } from "./credentials";
import { runErrorDetail } from "./runs";

const { agentRuns, providerCredentials, routineRuns } = schema;

type KeyOptions = (typeof providerCredentials.$inferSelect)["options"];

/**
 * A workspace's AI key its provider refused for want of credit (ADR 0902). The gateway notes it on the key
 * (`options.noCredit`) and takes the note back at the key's next answer, so who can add credit is told from a stored
 * fact (`team_watch`'s `no_credit`) and the workspace's own models move meanwhile to the reserve the server names
 * (`AI_RESERVE_PROVIDER`).
 */

/** How long after its last refusal a key out of credit is tried again: a refused call costs nothing. */
export const NO_CREDIT_RETRY_MS = 10 * 60_000;

/** The provider that stands in; none until the server names one. */
let reserve: string | null = null;

export function setReserveProvider(provider: string | null) {
  reserve = provider;
}

/** Refused so lately that calling it again would only be refused again. */
const refusedLately = (options: KeyOptions) => Date.now() - Date.parse(options.noCredit?.at ?? "") < NO_CREDIT_RETRY_MS;

/**
 * The provider that thinks in place of `own`, the workspace's: the reserve, while the key `own`'s calls take is out of
 * credit and the one the reserve's calls take isn't. Null: `own` thinks.
 */
export async function reserveFor(db: Executor, orgId: string, own: string): Promise<string | null> {
  if (!reserve || own === reserve) return null;
  const keys = await db
    .select({
      id: providerCredentials.id,
      provider: providerCredentials.provider,
      options: providerCredentials.options,
      revokedAt: providerCredentials.revokedAt,
    })
    .from(providerCredentials)
    .where(eq(providerCredentials.orgId, orgId))
    .orderBy(asc(providerCredentials.createdAt));
  const defaults = await defaultCredentials(db, orgId);
  const [mine, theirs] = [own, reserve].map((provider) => providerKeyOf(keys, defaults, provider));
  return mine && refusedLately(mine.options) && theirs && !refusedLately(theirs.options) ? reserve : null;
}

/** Notes that a key was refused for want of credit now, keeping since when it has been. */
export async function noteNoCredit(db: Executor, orgId: string, credentialId: string) {
  const at = new Date().toISOString();
  await db
    .update(providerCredentials)
    .set({
      options: sql`${providerCredentials.options} || jsonb_build_object('noCredit', jsonb_build_object(
        'since', coalesce(${providerCredentials.options}->'noCredit'->>'since', ${at}::text), 'at', ${at}::text))`,
    })
    .where(and(eq(providerCredentials.id, credentialId), eq(providerCredentials.orgId, orgId)));
}

/** The key answered: whatever was noted on it is over. */
export async function clearNoCredit(db: Executor, orgId: string, credentialId: string) {
  await db
    .update(providerCredentials)
    .set({ options: sql`${providerCredentials.options} - 'noCredit'` })
    .where(and(eq(providerCredentials.id, credentialId), eq(providerCredentials.orgId, orgId)));
}

/**
 * Whether a routine run failed only for want of credit on one of the workspace's keys: its run's stored error says so
 * and a key was refused for it meanwhile, so someone is told of that key (`team_watch`) and the next run works once it
 * has some. A run that thought on a computer is never excused, whatever key ran out meanwhile: the account there is
 * noted on no key, so that failure is told and counted as the routine's.
 */
export async function failedForCredit(db: Executor, of: { orgId: string; routineRunId: string }): Promise<boolean> {
  const [run] = await db
    .select({ error: agentRuns.error, brain: agentRuns.brain })
    .from(routineRuns)
    .innerJoin(agentRuns, eq(agentRuns.id, routineRuns.agentRunId))
    .innerJoin(
      providerCredentials,
      and(
        eq(providerCredentials.orgId, agentRuns.orgId),
        sql`(${providerCredentials.options}->'noCredit'->>'at')::timestamptz >= ${agentRuns.createdAt}`,
      ),
    )
    .where(and(eq(routineRuns.id, of.routineRunId), eq(routineRuns.orgId, of.orgId)))
    .limit(1);
  return !isComputerBrain(run?.brain) && runErrorDetail(run?.error)?.errorCode === "run.provider_no_credit";
}
