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
import { and, asc, eq, gt, lte, or, sql } from "drizzle-orm";
import { isLocale } from "@/i18n";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import { emailChangeNotices, users } from "@/server/db/schema";
import type { WorkerDeps } from "./deps";
import { buildEmailChangeEmail } from "./email-change-email";
import { recordEmailFailure, recordEmailSuccess } from "./email-state";
import { logNamedError } from "./log-text";
import { safeEmailError, type AlertMailer } from "./notify";

export const NOTICE_SEND_TIMEOUT_MS = 60_000;
export const NOTICE_CLAIM_STALE_MS = 5 * 60_000;
export const NOTICE_MAX_ATTEMPTS = 8;
/** Au-delà, une information pas encore partie est abandonnée. */
export const NOTICE_MAX_AGE_MS = 24 * 3_600_000;
const BACKOFF_START_MS = 60_000;
const BACKOFF_MAX_MS = 3_600_000;
const BATCH = 5;

/** Message enregistré quand l'information n'est pas partie à temps. */
export const NOTICE_TOO_OLD = "information pas envoyée dans les 24\u00a0heures après le changement d'adresse\u00a0; abandonnée";

type Deps = Pick<WorkerDeps, "db" | "logger" | "now">;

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
  const timeoutMs = options.sendTimeoutMs ?? NOTICE_SEND_TIMEOUT_MS;
  if (!(timeoutMs > 0 && timeoutMs * 2 <= NOTICE_CLAIM_STALE_MS)) {
    throw new Error("Délai d'envoi des informations trop long par rapport au délai de reprise.");
  }
  let closing = false;
  let running: Promise<{ sent: number; failed: number }> | null = null;
  let abortCurrent: (() => void) | null = null;

  async function pass(deps: Deps): Promise<{ sent: number; failed: number }> {
    const result = { sent: 0, failed: 0 };
    if (closing) return result;
    await expireOld(deps);
    if (!config.enabled || !mailer) return result;
    for (let n = 0; n < BATCH && !closing; n++) {
      let item: Claimed | null;
      try {
        item = await claimOne(deps);
      } catch (error) {
        deps.logger.error(`E-mail «\u00a0adresse changée\u00a0»\u00a0: lecture de la file impossible (${logNamedError(error)}).`);
        return result;
      }
      if (!item) break;
      const mail = buildEmailChangeEmail({
        locale: isLocale(item.locale) ? item.locale : "fr",
        kind: item.kind,
        name: item.name,
        email: item.toEmail,
        hasPassword: item.hasPassword,
      });
      const outcome = await send(mailer, { from: config.from, to: [item.toEmail], ...mail });
      const at = deps.now();
      if (outcome === "abandoned") {
        deps.logger.warn(`E-mail «\u00a0adresse changée\u00a0» ${item.id} non envoyé\u00a0: arrêt du worker\u00a0; il repartira au prochain démarrage.`);
        await settle(deps, item, { emailStatus: "pending", emailClaimedAt: null, emailAttempts: item.attempts - 1 });
        continue;
      }
      if (outcome === "sent") {
        deps.logger.info(`E-mail «\u00a0adresse changée\u00a0» ${item.id} envoyé.`);
        await settle(deps, item, { emailStatus: "sent", emailSentAt: at, emailClaimedAt: null, emailLastError: null });
        await recordEmailSuccess(deps, at);
        result.sent++;
        continue;
      }
      const error = safeEmailError(outcome.error, config);
      const last = item.attempts >= NOTICE_MAX_ATTEMPTS;
      const delay = Math.min(BACKOFF_START_MS * 2 ** Math.max(0, item.attempts - 1), BACKOFF_MAX_MS);
      deps.logger.error(
        last
          ? `E-mail «\u00a0adresse changée\u00a0» ${item.id} non envoyé (${error})\u00a0; abandon après ${item.attempts} essai(s).`
          : `E-mail «\u00a0adresse changée\u00a0» ${item.id} non envoyé (${error})\u00a0; nouvel essai dans ${Math.round(delay / 60_000)} min.`,
      );
      await recordEmailFailure(deps, at, error);
      await settle(
        deps,
        item,
        last
          ? { emailStatus: "failed", emailClaimedAt: null, emailLastError: error }
          : { emailStatus: "pending", emailClaimedAt: null, emailLastError: error, emailNextAttemptAt: new Date(at.getTime() + delay) },
      );
      if (last) result.failed++;
    }
    return result;
  }

  async function send(via: AlertMailer, mail: Parameters<AlertMailer["send"]>[0]): Promise<"sent" | "abandoned" | { error: unknown }> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abandoned = false;
    const stopped = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`délai d'envoi dépassé (${Math.round(timeoutMs / 1000)} s)`)), timeoutMs);
      abortCurrent = () => {
        abandoned = true;
        reject(new Error("envoi abandonné"));
      };
    });
    try {
      await Promise.race([Promise.resolve().then(() => via.send(mail, abort.signal)), stopped]);
      return "sent";
    } catch (error) {
      abort.abort();
      return abandoned ? "abandoned" : { error };
    } finally {
      clearTimeout(timer);
      abortCurrent = null;
    }
  }

  return {
    run(deps) {
      if (closing) return Promise.resolve({ sent: 0, failed: 0 });
      running ??= pass(deps)
        .catch((error: unknown) => {
          deps.logger.error(`E-mail «\u00a0adresse changée\u00a0»\u00a0: erreur inattendue (${logNamedError(error)}).`);
          return { sent: 0, failed: 0 };
        })
        .finally(() => {
          running = null;
        });
      return running;
    },
    async drain(_deps, waitMs) {
      closing = true;
      if (!running) return;
      const timer = setTimeout(() => abortCurrent?.(), waitMs);
      await running;
      clearTimeout(timer);
    },
  };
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
