// Point d'entrée du worker : `npm run worker` (en service : `node --conditions=react-server --import tsx src/worker/index.ts`, voir README).
// Ordre de démarrage et d'arrêt : ./lifecycle.ts.
// Utilise la base de DATABASE_URL (accès système) et le client Xibo configuré
// par XIBO_URL / XIBO_CLIENT_ID / XIBO_CLIENT_SECRET (en local : le Xibo
// simulé, `npm run mock:xibo`).
// Un seul worker par base PostgreSQL (T14d) : au démarrage, verrou consultatif
// `pg_try_advisory_lock` (clé `WORKER_LOCK_KEY`, voir ./lock.ts) sur une
// connexion dédiée gardée ouverte ; refusé → message, code de sortie 1, rien
// n'est lancé. Connexion du verrou perdue en route → arrêt propre, code 1 (à
// relancer). PGlite : pas de verrou (un seul processus par base PGlite).
// S'arrête proprement sur Ctrl+C (SIGINT) ou SIGTERM : la tâche en cours de chaque file (T54) se
// termine, l'e-mail d'alerte en cours est attendu 20 s au plus (puis
// abandonné, réservation levée), la base est fermée, puis le verrou relâché.
// Un deuxième signal arrête tout de suite.
// E-mail d'alerte à l'équipe Tevee : ALERT_SMTP_URL / ALERT_EMAIL_TO /
// ALERT_EMAIL_FROM (désactivé, avec un message au démarrage, s'ils manquent).
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { resolveBaseURL, resolveSecret } from "@/server/auth/config";
import { getSystemDatabase } from "@/server/db/unsafe-system";
import { getXiboClient } from "@/server/xibo";
import { readWorkerConfig } from "./config";
import { checkPostgresDatabase } from "./database-check";
import { consoleLogger } from "./deps";
import { createEmailChangeNoticeSender } from "./email-change-notices";
import { createEmailTester } from "./email-test";
import { createInvitationSender } from "./invitations";
import { logNamedError } from "./log-text";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runWorkerProcess } from "./lifecycle";
import { acquireWorkerLock, openPostgresLockConnection } from "./lock";
import { createWorkerLoop, workerStepsFor } from "./loop";
import { createSmtpMailer } from "./mailer";
import { createAlertNotifier } from "./notify";

async function main(): Promise<void> {
  const config = readWorkerConfig();
  const handle = getSystemDatabase({ backgroundProgram: true });
  const target = handle.target;

  process.exitCode = await runWorkerProcess({
    logger: consoleLogger,
    // Un seul worker par base PostgreSQL : verrou pris avant toute synchro ou tâche.
    acquireLock:
      target.kind === "postgres"
        ? (onLost) => acquireWorkerLock(() => openPostgresLockConnection(target.url, onLost))
        : null,
    // T63 ; T14zd : base peu compatible avec la recherche → avertissement, démarrage quand même.
    checkDatabase: target.kind === "postgres" ? () => checkPostgresDatabase(target.url, consoleLogger) : undefined,
    closeDatabase: () => handle.close(),
    async createLoop() {
      if (target.kind === "pglite") {
        // Base embarquée propre à ce processus : on applique les migrations.
        await handle.migrate();
        consoleLogger.warn(
          "Base PGlite\u00a0: elle n'est pas partagée avec l'application (un seul processus par base PGlite).",
        );
        consoleLogger.warn(
          "Base PGlite\u00a0: nettoyage des fichiers orphelins du stockage désactivé (cette base ne connaît pas les fichiers de l'application).",
        );
      }
      const emailConfig = readAlertEmailConfig();
      if (emailConfig.enabled) {
        // Serveur sans identifiants (jamais l'adresse complète, qui contient le mot de passe).
        consoleLogger.info(
          `E-mail d'alerte activé\u00a0: envoi à ${emailConfig.to.join(", ")} par ${emailConfig.server}.`,
        );
      } else {
        consoleLogger.warn(
          `E-mail d'alerte DÉSACTIVÉ (${emailConfig.reason})\u00a0: les alertes restent visibles dans l'app, aucun e-mail n'est envoyé.`,
        );
      }
      const emailOptions = {
        config: emailConfig,
        mailer: emailConfig.enabled ? createSmtpMailer(emailConfig) : null,
        appUrl: process.env.BETTER_AUTH_URL,
      };
      const notifier = createAlertNotifier(emailOptions);
      const loop = createWorkerLoop(
        {
          db: handle.db,
          xibo: getXiboClient(),
          config,
          logger: consoleLogger,
          now: () => new Date(),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        },
        JOB_HANDLERS,
        workerStepsFor(target.kind),
        notifier,
        {
          emailTester: createEmailTester(emailOptions),
          // Invitations (T107a) : même réglage SMTP ; adresse et secret de l'app pour écrire le lien.
          invitationSender: invitationSenderFor(emailConfig, emailOptions.mailer),
          // Informations « adresse du compte changée » (T151a) : même réglage SMTP.
          emailChangeNoticeSender: createEmailChangeNoticeSender({ config: emailConfig, mailer: emailOptions.mailer }),
        },
      );

      let signals = 0;
      const onSignal = (signal: NodeJS.Signals) => {
        signals++;
        if (signals > 1) {
          consoleLogger.warn(`${signal} reçu une deuxième fois\u00a0: arrêt immédiat.`);
          process.exit(1);
        }
        consoleLogger.info(`${signal} reçu\u00a0: arrêt après la tâche en cours…`);
        loop.stop();
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      return loop;
    },
  });
}

/**
 * Envoi des invitations (T107a) : sans BETTER_AUTH_URL / BETTER_AUTH_SECRET
 * valides, le worker démarre quand même (rien d'autre n'en dépend) et les
 * invitations restent « en attente d'envoi », avec un avertissement, jusqu'à
 * l'expiration de leur lien (« échec »).
 */
function invitationSenderFor(
  config: ReturnType<typeof readAlertEmailConfig>,
  mailer: ReturnType<typeof createSmtpMailer> | null,
): ReturnType<typeof createInvitationSender> {
  try {
    return createInvitationSender({
      config,
      mailer,
      appUrl: resolveBaseURL(process.env.BETTER_AUTH_URL),
      secret: resolveSecret(process.env.BETTER_AUTH_SECRET),
    });
  } catch (error) {
    consoleLogger.warn(
      `E-mails d'invitation DÉSACTIVÉS\u00a0: ${logNamedError(error)} (le worker doit voir les mêmes BETTER_AUTH_URL et BETTER_AUTH_SECRET que l'application).`,
    );
    // Sans SMTP utilisable : aucun e-mail ne part (adresse et secret jamais lus),
    // mais les liens expirés avant l'envoi passent quand même en « échec ».
    return createInvitationSender({ config, mailer: null, appUrl: "", secret: "" });
  }
}

main().catch((error: unknown) => {
  consoleLogger.error(`Le worker n'a pas pu démarrer ou s'est arrêté sur une erreur\u00a0: ${logNamedError(error)}`);
  process.exitCode = 1;
});
