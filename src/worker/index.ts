// Point d'entrée du worker : `npm run worker`.
// Utilise la base de DATABASE_URL (accès système) et le client Xibo configuré
// par XIBO_URL / XIBO_CLIENT_ID / XIBO_CLIENT_SECRET (en local : le Xibo
// simulé, `npm run mock:xibo`). S'arrête proprement sur Ctrl+C (SIGINT) ou
// SIGTERM : le job en cours se termine, puis la base est fermée.
import { getSystemDatabase } from "@/server/db/unsafe-system";
import { getXiboClient } from "@/server/xibo";
import { readWorkerConfig } from "./config";
import { consoleLogger, errorMessage } from "./deps";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createWorkerLoop } from "./loop";

async function main(): Promise<void> {
  const config = readWorkerConfig();
  const handle = getSystemDatabase();
  if (handle.target.kind === "pglite") {
    // Base embarquée propre à ce processus : on applique les migrations.
    await handle.migrate();
    consoleLogger.warn(
      "Base PGlite : elle n'est pas partagée avec l'application (un seul processus par base PGlite).",
    );
  }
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

  await loop.run();
  await handle.close();
}

main().catch((error: unknown) => {
  consoleLogger.error(`Le worker n'a pas pu démarrer ou s'est arrêté sur une erreur : ${errorMessage(error)}`);
  process.exitCode = 1;
});
