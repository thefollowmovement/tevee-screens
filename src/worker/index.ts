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
import {
  describeDatabaseError,
  lateDatabaseMessage,
  NEWER_DATABASE_MESSAGE,
  readPostgresMigrationState,
} from "@/server/db/migration-state";
import { getSystemDatabase } from "@/server/db/unsafe-system";
import { getXiboClient } from "@/server/xibo";
import { readWorkerConfig } from "./config";
import { consoleLogger } from "./deps";
import { createEmailTester } from "./email-test";
import { logNamedError } from "./log-text";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runWorkerProcess } from "./lifecycle";
import { acquireWorkerLock, openPostgresLockConnection } from "./lock";
import { createWorkerLoop, workerStepsFor } from "./loop";
import { createSmtpMailer } from "./mailer";
import { createAlertNotifier } from "./notify";

/** Raison de ne pas démarrer sur cette base PostgreSQL, ou `null` (T63). */
async function checkPostgresDatabase(url: string): Promise<string | null> {
  try {
    const state = await readPostgresMigrationState(url);
    if (state.status === "late") return `Le worker ne démarre pas. ${lateDatabaseMessage(state.missing)}`;
    if (state.status === "newer") consoleLogger.warn(NEWER_DATABASE_MESSAGE);
    return null;
  } catch (error) {
    return `Le worker ne démarre pas : ${describeDatabaseError(error)}`;
  }
}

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
    checkDatabase: target.kind === "postgres" ? () => checkPostgresDatabase(target.url) : undefined,
    closeDatabase: () => handle.close(),
    async createLoop() {
      if (target.kind === "pglite") {
        // Base embarquée propre à ce processus : on applique les migrations.
        await handle.migrate();
        consoleLogger.warn(
          "Base PGlite : elle n'est pas partagée avec l'application (un seul processus par base PGlite).",
        );
        consoleLogger.warn(
          "Base PGlite : nettoyage des fichiers orphelins du stockage désactivé (cette base ne connaît pas les fichiers de l'application).",
        );
      }
      const emailConfig = readAlertEmailConfig();
      if (emailConfig.enabled) {
        // Serveur sans identifiants (jamais l'adresse complète, qui contient le mot de passe).
        consoleLogger.info(
          `E-mail d'alerte activé : envoi à ${emailConfig.to.join(", ")} par ${emailConfig.server}.`,
        );
      } else {
        consoleLogger.warn(
          `E-mail d'alerte DÉSACTIVÉ (${emailConfig.reason}) : les alertes restent visibles dans l'app, aucun e-mail n'est envoyé.`,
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
        { emailTester: createEmailTester(emailOptions) },
      );

      let signals = 0;
      const onSignal = (signal: NodeJS.Signals) => {
        signals++;
        if (signals > 1) {
          consoleLogger.warn(`${signal} reçu une deuxième fois : arrêt immédiat.`);
          process.exit(1);
        }
        consoleLogger.info(`${signal} reçu : arrêt après la tâche en cours…`);
        loop.stop();
      };
      process.on("SIGINT", onSignal);
      process.on("SIGTERM", onSignal);
      return loop;
    },
  });
}

main().catch((error: unknown) => {
  consoleLogger.error(`Le worker n'a pas pu démarrer ou s'est arrêté sur une erreur : ${logNamedError(error)}`);
  process.exitCode = 1;
});
