// Mécanique commune des files d'envoi d'e-mails du worker (T198) : invitations
// (./invitations.ts, T107a) et informations « adresse changée »
// (./email-change-notices.ts, T151a). Ce fichier ne lit ni n'écrit aucune
// table : chaque file garde sa prise (`claimOne`), son expiration et son
// `settle`, ses constantes et le début de ses lignes de journal (`label`).
// Ce qui est commun, et donc écrit une seule fois ici :
// - un seul passage à la fois (`run`) ; plus rien après l'arrêt (`drain`) ;
//   l'envoi en cours est attendu au plus le délai de `drain`, puis abandonné :
//   l'essai n'est pas compté, l'e-mail repart au prochain démarrage ;
// - délai d'un envoi coupé (`timeoutMs`) ; à la création, contrôle
//   « délai × 2 ≤ délai de reprise » : une prise en cours n'est jamais
//   reprise par un autre worker ;
// - au plus `BATCH` e-mails par passage, un à la fois ;
// - échec : erreur masquée (réglage SMTP et secrets propres à la file : lien,
//   jeton…) AVANT la coupe à 500 caractères (`safeEmailError`), nouvel essai
//   plus tard (1 min, puis délai doublé, 1 h au plus), abandon après
//   `maxAttempts` essais ou quand la file le dit (`expiredAt`) ;
// - état du serveur d'e-mail noté pour /admin (./email-state.ts) ; compteurs
//   `sent` / `failed`.
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import type { WorkerDeps } from "./deps";
import { recordEmailFailure, recordEmailSuccess } from "./email-state";
import { logNamedError } from "./log-text";
import { safeEmailError, type AlertMail, type AlertMailer } from "./notify";

const BACKOFF_START_MS = 60_000;
const BACKOFF_MAX_MS = 3_600_000;
/** E-mails envoyés au plus par passage (un à la fois). */
const BATCH = 5;

export type EmailQueueDeps = Pick<WorkerDeps, "db" | "logger" | "now">;

export interface EmailQueue {
  /** Envoie les e-mails en attente (quelques-uns par passage). Un seul passage à la fois. Ne lève jamais. */
  run(deps: EmailQueueDeps): Promise<{ sent: number; failed: number }>;
  /** Arrêt du worker : plus de nouvel envoi ; l'envoi en cours est attendu au plus `timeoutMs`, puis abandonné. */
  drain(deps: Pick<EmailQueueDeps, "logger">, timeoutMs: number): Promise<void>;
}

/** Colonnes d'issue, mêmes noms dans les deux tables (`invitations`, `email_change_notices`). */
export interface EmailQueueOutcome {
  emailStatus: "pending" | "sent" | "failed";
  emailClaimedAt: null;
  emailAttempts?: number;
  emailSentAt?: Date;
  emailLastError?: string | null;
  emailNextAttemptAt?: Date;
}

/** E-mail prêt à partir (l'expéditeur vient du réglage) et secrets à masquer dans une erreur. */
export interface PreparedEmail {
  mail: Omit<AlertMail, "from">;
  /** Calculés seulement en cas d'échec. */
  secrets?: () => readonly string[];
}

/** E-mail qui ne peut pas partir : `refuse` note l'échec (journal, `settle`) ; compté dans `failed`. */
export interface RefusedEmail {
  refuse(): Promise<void>;
}

export interface EmailQueueSpec<Item extends { id: string; attempts: number }> {
  config: AlertEmailConfig;
  mailer: AlertMailer | null;
  timeoutMs: number;
  claimStaleMs: number;
  maxAttempts: number;
  /** Message levé à la création si `timeoutMs × 2` dépasse `claimStaleMs`. */
  timeoutTooLong: string;
  /** Début de chaque ligne de journal (« E-mail d'invitation »). */
  label: string;
  /** Balayage du début de passage, même sans SMTP réglé. Ne lève jamais. */
  expire(deps: EmailQueueDeps): Promise<void>;
  /** Prend UN e-mail à envoyer (essai compté), ou rien. */
  claimOne(deps: EmailQueueDeps): Promise<Item | null>;
  /** Prépare l'e-mail (sans attente, juste avant l'envoi). */
  prepare(deps: EmailQueueDeps, item: Item): PreparedEmail | RefusedEmail;
  /** Écrit l'issue de NOTRE prise. Ne lève jamais. */
  settle(deps: EmailQueueDeps, item: Item, outcome: EmailQueueOutcome): Promise<void>;
  /** Vrai : plus de nouvel essai après cet échec, même sous `maxAttempts` (lien expiré…). */
  expiredAt?(item: Item, at: Date): boolean;
}

export function createEmailQueue<Item extends { id: string; attempts: number }>(spec: EmailQueueSpec<Item>): EmailQueue {
  const { config, mailer, timeoutMs, label } = spec;
  // Une prise n'est reprise qu'une fois périmée : un envoi doit toujours finir (ou être coupé) bien avant.
  if (!(timeoutMs > 0 && timeoutMs * 2 <= spec.claimStaleMs)) {
    throw new Error(spec.timeoutTooLong);
  }
  let closing = false;
  let running: Promise<{ sent: number; failed: number }> | null = null;
  let abortCurrent: (() => void) | null = null;

  async function pass(deps: EmailQueueDeps): Promise<{ sent: number; failed: number }> {
    const result = { sent: 0, failed: 0 };
    if (closing) return result;
    await spec.expire(deps);
    if (!config.enabled || !mailer) return result;
    for (let n = 0; n < BATCH && !closing; n++) {
      let item: Item | null;
      try {
        item = await spec.claimOne(deps);
      } catch (error) {
        deps.logger.error(`${label}\u00a0: lecture de la file impossible (${logNamedError(error)}).`);
        return result;
      }
      if (!item) break;
      const prepared = spec.prepare(deps, item);
      if (!("mail" in prepared)) {
        await prepared.refuse();
        result.failed++;
        continue;
      }
      const outcome = await send(mailer, { from: config.from, ...prepared.mail });
      const at = deps.now();
      if (outcome === "abandoned") {
        deps.logger.warn(`${label} ${item.id} non envoyé\u00a0: arrêt du worker\u00a0; il repartira au prochain démarrage.`);
        await spec.settle(deps, item, { emailStatus: "pending", emailClaimedAt: null, emailAttempts: item.attempts - 1 });
        continue;
      }
      if (outcome === "sent") {
        deps.logger.info(`${label} ${item.id} envoyé.`);
        await spec.settle(deps, item, { emailStatus: "sent", emailSentAt: at, emailClaimedAt: null, emailLastError: null });
        await recordEmailSuccess(deps, at);
        result.sent++;
        continue;
      }
      // Secrets de la file (lien, jeton…) masqués AVANT la coupe à 500 caractères.
      const error = safeEmailError(outcome.error, config, prepared.secrets?.() ?? []);
      const last = item.attempts >= spec.maxAttempts || (spec.expiredAt?.(item, at) ?? false);
      const delay = Math.min(BACKOFF_START_MS * 2 ** Math.max(0, item.attempts - 1), BACKOFF_MAX_MS);
      deps.logger.error(
        last
          ? `${label} ${item.id} non envoyé (${error})\u00a0; abandon après ${item.attempts} essai(s).`
          : `${label} ${item.id} non envoyé (${error})\u00a0; nouvel essai dans ${Math.round(delay / 60_000)} min.`,
      );
      await recordEmailFailure(deps, at, error);
      await spec.settle(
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

  async function send(via: AlertMailer, mail: AlertMail): Promise<"sent" | "abandoned" | { error: unknown }> {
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
          deps.logger.error(`${label}\u00a0: erreur inattendue (${logNamedError(error)}).`);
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
