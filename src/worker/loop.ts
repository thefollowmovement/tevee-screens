// Boucle du worker : synchro des états toutes les `syncIntervalMs`, et entre
// deux synchros, exécution des jobs disponibles. `stop()` termine le job en
// cours puis rend la main (arrêt propre sur SIGINT/SIGTERM).
import { errorMessage, type WorkerDeps } from "./deps";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { syncScreens } from "./sync";

export interface WorkerLoop {
  /** Tourne jusqu'à `stop()`. */
  run(): Promise<void>;
  stop(): void;
}

/** Fonctions appelées par la boucle (remplaçables dans les tests). */
export interface WorkerSteps {
  sync: typeof syncScreens;
  runJob: typeof runNextJob;
}

export function createWorkerLoop(
  deps: WorkerDeps,
  handlers: JobHandlers,
  steps: WorkerSteps = { sync: syncScreens, runJob: runNextJob },
): WorkerLoop {
  let stopped = false;
  let wake: (() => void) | undefined;

  /** Pause interrompue immédiatement par `stop()`. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      }
      wake = done;
    });

  return {
    stop() {
      stopped = true;
      wake?.();
    },

    async run() {
      const { config, logger } = deps;
      logger.info(
        `Démarrage : synchro toutes les ${Math.round(config.syncIntervalMs / 1000)} s, hors ligne après ${config.offlineAfterMinutes} min.`,
      );
      let nextSync = 0;
      while (!stopped) {
        if (Date.now() >= nextSync) {
          nextSync = Date.now() + config.syncIntervalMs;
          try {
            await steps.sync(deps);
          } catch (error) {
            logger.error(`Synchro des écrans interrompue : ${errorMessage(error)}`);
          }
        }
        try {
          while (!stopped && Date.now() < nextSync && (await steps.runJob(deps, handlers))) {
            // On enchaîne les jobs disponibles.
          }
        } catch (error) {
          logger.error(`Exécution des tâches interrompue : ${errorMessage(error)}`);
        }
        if (!stopped) await pause(Math.max(0, Math.min(config.jobPollMs, nextSync - Date.now())));
      }
      logger.info("Arrêt propre du worker.");
    },
  };
}
