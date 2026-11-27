// Point d'entrée du worker : `npm run worker`.
// Utilise la base de DATABASE_URL (accès système) et le client Xibo configuré
// par XIBO_URL / XIBO_CLIENT_ID / XIBO_CLIENT_SECRET (en local : le Xibo
// simulé, `npm run mock:xibo`).
// Un seul worker par base PostgreSQL (T14d) : au démarrage, verrou consultatif
// `pg_try_advisory_lock` (clé `WORKER_LOCK_KEY`, voir ./lock.ts) sur une
// connexion dédiée gardée ouverte ; refusé → message, code de sortie 1, rien
// n'est lancé. Connexion du verrou perdue en route → arrêt propre, code 1 (à
// relancer). PGlite : pas de verrou (un seul processus par base PGlite).
// S'arrête proprement sur Ctrl+C (SIGINT) ou SIGTERM : la tâche en cours se
// termine, l'e-mail d'alerte en cours est attendu 20 s au plus (puis
// abandonné, réservation levée), la base est fermée, puis le verrou relâché.
// Un deuxième signal arrête tout de suite.
// E-mail d'alerte à l'équipe Tevee : ALERT_SMTP_URL / ALERT_EMAIL_TO /
// ALERT_EMAIL_FROM (désactivé, avec un message au démarrage, s'ils manquent).
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { getSystemDatabase } from "@/server/db/unsafe-system";
import { getXiboClient } from "@/server/xibo";
import { readWorkerConfig } from "./config";
import { consoleLogger, errorMessage } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { acquireWorkerLock, openPostgresLockConnection, type WorkerLock } from "./lock";
import { createWorkerLoop, type WorkerLoop } from "./loop";
import { createSmtpMailer } from "./mailer";
import { createAlertNotifier } from "./notify";

async function main(): Promise<void> {
  const config = readWorkerConfig();
  const handle = getSystemDatabase();

  // Un seul worker par base PostgreSQL : verrou pris avant toute synchro ou tâche.
  let loop: WorkerLoop | undefined;
  let lockLost = false;
  let lock: WorkerLock | null = null;
  if (handle.target.kind === "postgres") {
    const url = handle.target.url;
    const result = await acquireWorkerLock(() =>
      openPostgresLockConnection(url, () => {
        consoleLogger.error(
          "Connexion du verrou « un seul worker » perdue (base redémarrée ?) : arrêt après la tâche en cours, relancez le worker.",
        );
        lockLost = true;
        process.exitCode = 1;
        loop?.stop();
      }),
    );
    if (!result.ok) {
      consoleLogger.error(result.message);
      process.exitCode = 1;
      await handle.close();
      return;
    }
    lock = result.lock;
    consoleLogger.info("Verrou « un seul worker » pris sur la base.");
  }

  try {
    if (handle.target.kind === "pglite") {
      // Base embarquée propre à ce processus : on applique les migrations.
      await handle.migrate();
      consoleLogger.warn(
        "Base PGlite : elle n'est pas partagée avec l'application (un seul processus par base PGlite).",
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
    const notifier = createAlertNotifier({
      config: emailConfig,
      mailer: emailConfig.enabled ? createSmtpMailer(emailConfig) : null,
      appUrl: process.env.BETTER_AUTH_URL,
    });
    const workerLoop = createWorkerLoop(
      {
        db: handle.db,
        xibo: getXiboClient(),
        config,
        logger: consoleLogger,
        now: () => new Date(),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      },
      JOB_HANDLERS,
      undefined,
      notifier,
    );
    loop = workerLoop;

    let signals = 0;
    const onSignal = (signal: NodeJS.Signals) => {
      signals++;
      if (signals > 1) {
        consoleLogger.warn(`${signal} reçu une deuxième fois : arrêt immédiat.`);
        process.exit(1);
      }
      consoleLogger.info(`${signal} reçu : arrêt après la tâche en cours…`);
      workerLoop.stop();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    // Rend la main après la tâche en cours et l'e-mail en cours (20 s au plus,
    // puis abandonné) : plus rien n'écrit en base ensuite.
    if (!lockLost) await workerLoop.run();
  } finally {
    // Base fermée d'abord, verrou relâché en dernier : aucun autre worker ne
    // démarre tant que celui-ci peut encore écrire.
    await handle.close();
    await lock?.release();
  }
}

main().catch((error: unknown) => {
  consoleLogger.error(`Le worker n'a pas pu démarrer ou s'est arrêté sur une erreur : ${errorMessage(error)}`);
  process.exitCode = 1;
});
