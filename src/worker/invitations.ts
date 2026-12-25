// Envoi des e-mails d'invitation (T107a). La file d'envoi est la table
// `invitations` elle-même (comme `alerts.notified_at` pour les alertes) :
// - prise en une transaction (`FOR UPDATE SKIP LOCKED`) : deux workers
//   n'envoient pas la même invitation ; un envoi pris et jamais fini (worker
//   arrêté) est repris après `CLAIM_STALE_MS` ;
// - échec : nouvel essai plus tard (1 min, puis délai doublé, 1 h au plus),
//   `MAX_ATTEMPTS` essais au plus, jamais après l'expiration du lien ; ensuite
//   « échec » (l'équipe Tevee peut renvoyer l'invitation) ;
// - réussite : le lien chiffré est effacé, il ne reste que l'empreinte ;
// - lien illisible avec le secret de ce worker (BETTER_AUTH_SECRET différent
//   de celui de l'app) : échec tout de suite, sans nouvel essai.
// Le jeton n'apparaît jamais dans un journal ni dans l'erreur enregistrée.
// Réglage SMTP : celui des alertes (T12, ./mailer.ts) ; état du serveur
// d'e-mail noté pour /admin (./email-state.ts).
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { isLocale } from "@/i18n";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import { invitationLink, openInvitationToken } from "@/server/auth/invitation-token";
import { clients, invitations, users } from "@/server/db/schema";
import type { WorkerDeps } from "./deps";
import { recordEmailFailure, recordEmailSuccess } from "./email-state";
import { buildInvitationEmail } from "./invitation-email";
import { logNamedError } from "./log-text";
import { safeEmailError, type AlertMailer } from "./notify";

export const INVITATION_SEND_TIMEOUT_MS = 60_000;
export const INVITATION_CLAIM_STALE_MS = 5 * 60_000;
export const INVITATION_MAX_ATTEMPTS = 8;
const BACKOFF_START_MS = 60_000;
const BACKOFF_MAX_MS = 3_600_000;
const BATCH = 5;

/** Message enregistré quand le lien chiffré ne s'ouvre pas avec le secret de ce worker. */
export const INVITATION_UNREADABLE =
  "lien illisible par le worker (BETTER_AUTH_SECRET différent de celui de l'application\u00a0?)\u00a0; renvoyez l'invitation après correction";

type Deps = Pick<WorkerDeps, "db" | "logger" | "now">;

export interface InvitationSender {
  /** Envoie les invitations en attente (quelques-unes par passage). Un seul passage à la fois. Ne lève jamais. */
  run(deps: Deps): Promise<{ sent: number; failed: number }>;
  /** Arrêt du worker : plus de nouvel envoi ; l'envoi en cours est attendu au plus `timeoutMs`, puis abandonné. */
  drain(deps: Pick<Deps, "logger">, timeoutMs: number): Promise<void>;
}

export function createInvitationSender(options: {
  config: AlertEmailConfig;
  mailer: AlertMailer | null;
  /** Adresse publique de l'app (BETTER_AUTH_URL). */
  appUrl: string;
  /** BETTER_AUTH_SECRET (même valeur que l'app). */
  secret: string;
  sendTimeoutMs?: number;
}): InvitationSender {
  const { config, mailer, appUrl, secret } = options;
  const timeoutMs = options.sendTimeoutMs ?? INVITATION_SEND_TIMEOUT_MS;
  let closing = false;
  let running: Promise<{ sent: number; failed: number }> | null = null;
  let abortCurrent: (() => void) | null = null;

  async function pass(deps: Deps): Promise<{ sent: number; failed: number }> {
    const result = { sent: 0, failed: 0 };
    if (!config.enabled || !mailer || closing) return result;
    let claimed: Claimed[];
    try {
      claimed = await claim(deps);
    } catch (error) {
      deps.logger.error(`E-mail d'invitation\u00a0: lecture de la file impossible (${logNamedError(error)}).`);
      return result;
    }
    for (const item of claimed) {
      if (closing) {
        await settle(deps, item, { emailStatus: "pending", emailClaimedAt: null, emailAttempts: item.attempts - 1 });
        continue;
      }
      const token = item.sealed ? openInvitationToken(secret, item.id, item.sealed) : null;
      if (token === null) {
        deps.logger.error(`E-mail d'invitation ${item.id} non envoyé\u00a0: ${INVITATION_UNREADABLE}.`);
        await settle(deps, item, { emailStatus: "failed", emailClaimedAt: null, linkCiphertext: null, emailLastError: INVITATION_UNREADABLE });
        result.failed++;
        continue;
      }
      const mail = buildInvitationEmail({
        locale: isLocale(item.locale) ? item.locale : "fr",
        name: item.name,
        clientName: item.clientName,
        link: invitationLink(appUrl, token),
      });
      const outcome = await send(mailer, { from: config.from, to: [item.email], ...mail });
      const at = deps.now();
      if (outcome === "abandoned") {
        deps.logger.warn(`E-mail d'invitation ${item.id} non envoyé\u00a0: arrêt du worker\u00a0; il repartira au prochain démarrage.`);
        await settle(deps, item, { emailStatus: "pending", emailClaimedAt: null, emailAttempts: item.attempts - 1 });
        continue;
      }
      if (outcome === "sent") {
        deps.logger.info(`E-mail d'invitation ${item.id} envoyé.`);
        await settle(deps, item, { emailStatus: "sent", emailSentAt: at, emailClaimedAt: null, linkCiphertext: null, emailLastError: null });
        await recordEmailSuccess(deps, at);
        result.sent++;
        continue;
      }
      // Jamais le jeton dans l'erreur enregistrée ni au journal.
      const error = safeEmailError(outcome.error, config).split(token).join("…");
      const last = item.attempts >= INVITATION_MAX_ATTEMPTS || item.expiresAt.getTime() <= at.getTime();
      const delay = Math.min(BACKOFF_START_MS * 2 ** Math.max(0, item.attempts - 1), BACKOFF_MAX_MS);
      deps.logger.error(
        last
          ? `E-mail d'invitation ${item.id} non envoyé (${error})\u00a0; abandon après ${item.attempts} essai(s).`
          : `E-mail d'invitation ${item.id} non envoyé (${error})\u00a0; nouvel essai dans ${Math.round(delay / 60_000)} min.`,
      );
      await recordEmailFailure(deps, at, error);
      await settle(
        deps,
        item,
        last
          ? { emailStatus: "failed", emailClaimedAt: null, linkCiphertext: null, emailLastError: error }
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
          deps.logger.error(`E-mail d'invitation\u00a0: erreur inattendue (${logNamedError(error)}).`);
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
  sealed: string | null;
  expiresAt: Date;
  email: string;
  name: string;
  locale: string;
  clientName: string;
}

async function claim(deps: Deps): Promise<Claimed[]> {
  const now = deps.now();
  const rows = await deps.db.transaction(async (tx) => {
    const ids = (
      await tx
        .select({ id: invitations.id })
        .from(invitations)
        .where(
          and(
            isNull(invitations.usedAt),
            isNull(invitations.replacedAt),
            isNotNull(invitations.linkCiphertext),
            gt(invitations.expiresAt, now),
            // Premier essai tout de suite ; les suivants à leur heure.
            or(eq(invitations.emailAttempts, 0), lte(invitations.emailNextAttemptAt, now)),
            or(
              eq(invitations.emailStatus, "pending"),
              and(eq(invitations.emailStatus, "sending"), lte(invitations.emailClaimedAt, new Date(now.getTime() - INVITATION_CLAIM_STALE_MS))),
            ),
          ),
        )
        .orderBy(asc(invitations.emailNextAttemptAt), asc(invitations.id))
        .limit(BATCH)
        .for("update", { skipLocked: true })
    ).map((r) => r.id);
    if (ids.length === 0) return [];
    return tx
      .update(invitations)
      .set({ emailStatus: "sending", emailClaimedAt: now, emailAttempts: sql`${invitations.emailAttempts} + 1` })
      .where(inArray(invitations.id, ids))
      .returning({
        id: invitations.id,
        attempts: invitations.emailAttempts,
        sealed: invitations.linkCiphertext,
        expiresAt: invitations.expiresAt,
        userId: invitations.userId,
        clientId: invitations.clientId,
      });
  });
  if (rows.length === 0) return [];
  const people = await deps.db
    .select({ id: users.id, email: users.email, name: users.name, locale: users.locale, clientName: clients.name })
    .from(users)
    .innerJoin(clients, eq(clients.id, users.clientId))
    .where(inArray(users.id, rows.map((r) => r.userId)));
  const byId = new Map(people.map((p) => [p.id, p]));
  return rows.flatMap((r) => {
    const person = byId.get(r.userId);
    return person ? [{ ...r, claimedAt: now, email: person.email, name: person.name, locale: person.locale, clientName: person.clientName }] : [];
  });
}

/** Écrit l'issue de NOTRE prise (jamais celle d'une reprise par un autre worker). Ne lève jamais. */
async function settle(deps: Deps, item: Claimed, set: Partial<typeof invitations.$inferInsert>): Promise<void> {
  try {
    await deps.db
      .update(invitations)
      .set(set)
      .where(and(eq(invitations.id, item.id), eq(invitations.emailStatus, "sending"), eq(invitations.emailClaimedAt, item.claimedAt)));
  } catch (error) {
    deps.logger.error(`E-mail d'invitation ${item.id}\u00a0: résultat non enregistré (${logNamedError(error)}).`);
  }
}
