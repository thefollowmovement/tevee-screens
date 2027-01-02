// E-mail d'essai (T66). L'équipe Tevee le demande sur /admin, la demande est
// écrite en base et c'est le worker qui l'envoie : c'est son réglage qu'on
// essaie. Toujours aux destinataires réglés, jamais à une adresse saisie.
//
// - À part des vraies alertes : ni réservation, ni attente progressive partagée.
// - Demande prise dans une seule écriture conditionnelle : deux workers ne
//   l'envoient pas deux fois. Jamais prise après 10 min (`EMAIL_TEST_EXPIRES_MS`).
// - Arrêt du worker (T14d) : l'envoi en cours est attendu au plus le délai
//   donné, puis abandonné (connexion fermée) et la demande remise en attente ;
//   ensuite, plus aucune écriture en base.
import { and, eq, gte } from "drizzle-orm";
import type { AlertEmailConfig } from "@/server/alerts/email-config";
import { serviceState } from "@/server/db/schema";
import { EMAIL_TEST_EXPIRES_MS } from "@/server/health/service-state";
import type { WorkerDeps } from "./deps";
import { recordEmailConfig, recordEmailFailure, recordEmailSuccess } from "./email-state";
import { logNamedError } from "./log-text";
import { rejectedAddresses, safeEmailError, type AlertMail, type AlertMailer } from "./notify";

/** Au-delà, l'envoi de l'essai est abandonné et compté en échec. */
export const EMAIL_TEST_TIMEOUT_MS = 60_000;

type Deps = Pick<WorkerDeps, "db" | "logger" | "now">;

export interface EmailTester {
  /** Enregistre le réglage (une fois), puis envoie l'essai demandé s'il y en a un. Un seul à la fois. Ne lève jamais. */
  run(deps: Deps): Promise<void>;
  /** Arrêt du worker : plus de nouvel essai ; une fois la promesse résolue, plus aucune écriture en base. */
  drain(deps: Pick<Deps, "logger">, timeoutMs: number): Promise<void>;
}

class AbandonedError extends Error {
  override name = "AbandonedError";
}

export function createEmailTester(options: {
  config: AlertEmailConfig;
  mailer: AlertMailer | null;
  appUrl?: string;
  timeoutMs?: number;
}): EmailTester {
  const { config, mailer } = options;
  const timeoutMs = options.timeoutMs ?? EMAIL_TEST_TIMEOUT_MS;
  let configRecorded = false;
  /** Base en erreur : écrit au journal une seule fois, pas à chaque tour. */
  let databaseFailed = false;
  let closing = false;
  let running: Promise<void> | null = null;
  /** Abandonne l'envoi en cours (arrêt du worker). */
  let abandon: (() => void) | null = null;

  async function attempt(deps: Deps): Promise<void> {
    let testId: string | null = null;
    try {
      if (!configRecorded) {
        await recordEmailConfig(deps, config);
        configRecorded = true;
      }
      if (config.enabled && mailer && !closing) testId = await claim(deps);
      databaseFailed = false;
    } catch (error) {
      if (!databaseFailed) deps.logger.error(`E-mail d'essai\u00a0: lecture de la demande impossible (${logNamedError(error)}).`);
      databaseFailed = true;
      return;
    }
    if (testId === null || !config.enabled || !mailer) return;

    const outcome = closing ? "abandoned" : await send(mailer, buildMail(config, options.appUrl));
    if (outcome === "abandoned") {
      deps.logger.warn("E-mail d'essai non envoyé\u00a0: arrêt du worker\u00a0; la demande reste en attente.");
      return finish(deps, testId, { emailTestStatus: "pending" });
    }
    const at = deps.now();
    if ("rejected" in outcome) {
      const { rejected } = outcome;
      if (rejected) deps.logger.warn(`E-mail d'essai parti, sauf pour ces adresses, refusées par le serveur d'e-mail\u00a0: ${rejected}`);
      else deps.logger.info("E-mail d'essai envoyé.");
      await recordEmailSuccess(deps, at);
      return finish(deps, testId, { emailTestStatus: "sent", emailTestFinishedAt: at, emailTestError: rejected });
    }
    const error = safeEmailError(outcome.error, config);
    deps.logger.error(`E-mail d'essai non envoyé (${error}).`);
    await recordEmailFailure(deps, at, error);
    return finish(deps, testId, { emailTestStatus: "failed", emailTestFinishedAt: at, emailTestError: error });
  }

  async function send(via: AlertMailer, mail: AlertMail): Promise<"abandoned" | { rejected: string | null } | { error: unknown }> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`délai d'envoi dépassé (${Math.round(timeoutMs / 1000)} s)`)),
        timeoutMs,
      );
      abandon = () => reject(new AbandonedError());
    });
    try {
      return { rejected: rejectedAddresses(await Promise.race([Promise.resolve().then(() => via.send(mail, abort.signal)), stopped])) };
    } catch (error) {
      // Ferme la connexion : un envoi abandonné ne peut plus aboutir.
      abort.abort();
      return error instanceof AbandonedError ? "abandoned" : { error };
    } finally {
      clearTimeout(timer);
      abandon = null;
    }
  }

  return {
    run(deps) {
      if (closing) return running ?? Promise.resolve();
      running ??= attempt(deps).finally(() => {
        running = null;
      });
      return running;
    },

    async drain(deps, waitMs) {
      closing = true;
      if (!running) return;
      const current = running;
      if (abandon) {
        deps.logger.info(
          `Arrêt\u00a0: un e-mail d'essai est en cours d'envoi, attente de ${Math.round(waitMs / 1000)} s au plus avant de fermer la base…`,
        );
      }
      const timer = setTimeout(() => abandon?.(), waitMs);
      await current;
      clearTimeout(timer);
    },
  };
}

/** Prend la demande en attente la plus récente, si elle n'a pas expiré. Renvoie son identifiant, ou nul. */
async function claim(deps: Deps): Promise<string | null> {
  const [row] = await deps.db
    .update(serviceState)
    .set({ emailTestStatus: "sending" })
    .where(
      and(
        eq(serviceState.emailTestStatus, "pending"),
        gte(serviceState.emailTestRequestedAt, new Date(deps.now().getTime() - EMAIL_TEST_EXPIRES_MS)),
      ),
    )
    .returning({ id: serviceState.emailTestId });
  return row?.id ?? null;
}

/** Écrit l'issue de CETTE demande (jamais celle d'une demande plus récente). Ne lève jamais. */
async function finish(deps: Deps, testId: string, set: Partial<typeof serviceState.$inferInsert>): Promise<void> {
  try {
    await deps.db
      .update(serviceState)
      .set(set)
      .where(and(eq(serviceState.emailTestId, testId), eq(serviceState.emailTestStatus, "sending")));
  } catch (error) {
    deps.logger.error(`E-mail d'essai\u00a0: résultat non enregistré (${logNamedError(error)}).`);
  }
}

function buildMail(config: Extract<AlertEmailConfig, { enabled: true }>, appUrl: string | undefined): AlertMail {
  const link = appUrl ? `\n\nPage d'administration\u00a0: ${appUrl.replace(/\/+$/, "")}/admin` : "";
  return {
    from: config.from,
    to: config.to,
    subject: "[Tevee Screens] E-mail d'essai",
    text: `Ceci est un e-mail d'essai, demandé depuis la page d'administration de Tevee Screens.\n\nSi vous le lisez, les e-mails d'alerte arrivent bien à cette adresse. Il n'y a rien à faire.${link}\n`,
  };
}
