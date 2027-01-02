// Envoi des e-mails d'information « adresse du compte changée » (T151a). La
// file d'envoi est la table `email_change_notices` (comme `invitations`, T107a) :
// - une ligne à la fois, prise en une transaction (`FOR UPDATE SKIP LOCKED`) ;
//   une prise jamais finie (worker arrêté) est reprise après
//   `NOTICE_CLAIM_STALE_MS`, bien plus long que le délai d'un envoi ;
// - échec : nouvel essai plus tard (1 min, puis délai doublé, 1 h au plus),
//   `NOTICE_MAX_ATTEMPTS` essais au plus, puis « échec ». L'échec est noté
//   comme les autres (`recordEmailFailure`, visible sur /admin) ; le changement
//   d'adresse, déjà enregistré, n'est jamais annulé ;
// - une information encore en file `NOTICE_MAX_AGE_MS` après le changement
//   (envoi d'e-mails coupé entre-temps) passe en « échec » sans partir : elle
//   n'aurait plus de sens des jours plus tard ;
// - envoyée même si le compte est désactivé (c'est une information de sécurité).
// L'envoi lui-même (délai coupé, nouvel essai, arrêt du worker, masquage de
// l'erreur) est la mécanique commune de ./email-queue.ts (T198), partagée avec
// les invitations ; restent ici la prise, l'expiration et l'issue écrite en base.
import { and, asc, eq, gt, lte, or, sql } from "drizzle-orm";
import { isLocale } from "@/i18n";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import { emailChangeNotices, users } from "@/server/db/schema";
import { buildEmailChangeEmail } from "./email-change-email";
import { createEmailQueue, type EmailQueueDeps } from "./email-queue";
import { logNamedError } from "./log-text";
import type { AlertMailer } from "./notify";

export const NOTICE_SEND_TIMEOUT_MS = 60_000;
export const NOTICE_CLAIM_STALE_MS = 5 * 60_000;
export const NOTICE_MAX_ATTEMPTS = 8;
/** Au-delà, une information pas encore partie est abandonnée. */
export const NOTICE_MAX_AGE_MS = 24 * 3_600_000;

/** Message enregistré quand l'information n'est pas partie à temps. */
export const NOTICE_TOO_OLD = "information pas envoyée dans les 24\u00a0heures après le changement d'adresse\u00a0; abandonnée";

type Deps = EmailQueueDeps;

export interface EmailChangeNoticeSender {
  /** Envoie les informations en attente (quelques-unes par passage). Un seul passage à la fois. Ne lève jamais. */
  run(deps: Deps): Promise<{ sent: number; failed: number }>;
  /** Arrêt du worker : plus de nouvel envoi ; l'envoi en cours est attendu au plus `timeoutMs`, puis abandonné. */
  drain(deps: Pick<Deps, "logger">, timeoutMs: number): Promise<void>;
}

export function createEmailChangeNoticeSender(options: {
  config: AlertEmailConfig;
  mailer: AlertMailer | null;
  sendTimeoutMs?: number;
}): EmailChangeNoticeSender {
  const { config, mailer } = options;
  return createEmailQueue<Claimed>({
    config,
    mailer,
    timeoutMs: options.sendTimeoutMs ?? NOTICE_SEND_TIMEOUT_MS,
    claimStaleMs: NOTICE_CLAIM_STALE_MS,
    maxAttempts: NOTICE_MAX_ATTEMPTS,
    timeoutTooLong: "Délai d'envoi des informations trop long par rapport au délai de reprise.",
    label: "E-mail «\u00a0adresse changée\u00a0»",
    expire: expireOld,
    claimOne,
    prepare: (_deps, item) => ({
      mail: {
        to: [item.toEmail],
        ...buildEmailChangeEmail({
          locale: isLocale(item.locale) ? item.locale : "fr",
          kind: item.kind,
          name: item.name,
          email: item.toEmail,
          hasPassword: item.hasPassword,
        }),
      },
    }),
    settle,
  });
}

interface Claimed {
  id: string;
  claimedAt: Date;
  attempts: number;
  kind: "old" | "new";
  toEmail: string;
  hasPassword: boolean;
  name: string;
  locale: string;
}

const claimable = (now: Date) =>
  or(
    eq(emailChangeNotices.emailStatus, "pending"),
    and(eq(emailChangeNotices.emailStatus, "sending"), lte(emailChangeNotices.emailClaimedAt, new Date(now.getTime() - NOTICE_CLAIM_STALE_MS))),
  );

async function claimOne(deps: Deps): Promise<Claimed | null> {
  const now = deps.now();
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        id: emailChangeNotices.id,
        kind: emailChangeNotices.kind,
        toEmail: emailChangeNotices.toEmail,
        hasPassword: emailChangeNotices.hasPassword,
        name: users.name,
        locale: users.locale,
      })
      .from(emailChangeNotices)
      .innerJoin(users, eq(users.id, emailChangeNotices.userId))
      .where(
        and(
          gt(emailChangeNotices.createdAt, new Date(now.getTime() - NOTICE_MAX_AGE_MS)),
          or(eq(emailChangeNotices.emailAttempts, 0), lte(emailChangeNotices.emailNextAttemptAt, now)),
          claimable(now),
        ),
      )
      .orderBy(asc(emailChangeNotices.emailNextAttemptAt), asc(emailChangeNotices.id))
      .limit(1)
      .for("update", { of: emailChangeNotices, skipLocked: true });
    if (!row) return null;
    const [taken] = await tx
      .update(emailChangeNotices)
      .set({ emailStatus: "sending", emailClaimedAt: now, emailAttempts: sql`${emailChangeNotices.emailAttempts} + 1` })
      .where(eq(emailChangeNotices.id, row.id))
      .returning({ attempts: emailChangeNotices.emailAttempts });
    return taken ? { ...row, ...taken, claimedAt: now } : null;
  });
}

/** Informations trop anciennes, jamais parties : « échec ». Ne lève jamais. */
async function expireOld(deps: Deps): Promise<void> {
  const now = deps.now();
  try {
    await deps.db
      .update(emailChangeNotices)
      .set({ emailStatus: "failed", emailClaimedAt: null, emailLastError: NOTICE_TOO_OLD })
      .where(and(lte(emailChangeNotices.createdAt, new Date(now.getTime() - NOTICE_MAX_AGE_MS)), claimable(now)));
  } catch (error) {
    deps.logger.error(`E-mail «\u00a0adresse changée\u00a0»\u00a0: balayage des informations trop anciennes impossible (${logNamedError(error)}).`);
  }
}

/** Écrit l'issue de NOTRE prise (jamais celle d'une reprise par un autre worker). Ne lève jamais. */
async function settle(deps: Deps, item: Claimed, set: Partial<typeof emailChangeNotices.$inferInsert>): Promise<void> {
  try {
    await deps.db
      .update(emailChangeNotices)
      .set(set)
      .where(
        and(
          eq(emailChangeNotices.id, item.id),
          eq(emailChangeNotices.emailStatus, "sending"),
          eq(emailChangeNotices.emailClaimedAt, item.claimedAt),
        ),
      );
  } catch (error) {
    deps.logger.error(`E-mail «\u00a0adresse changée\u00a0» ${item.id}\u00a0: résultat non enregistré (${logNamedError(error)}).`);
  }
}
