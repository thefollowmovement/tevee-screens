// Boucle du worker : synchro des états toutes les `syncIntervalMs`, et entre
// deux synchros, exécution des jobs disponibles. `stop()` termine le job en
// cours puis rend la main (arrêt propre sur SIGINT/SIGTERM). Une tâche au
// moins est tentée à chaque tour, même si la synchro a dépassé l'intervalle.
// Après chaque synchro : entretien des tâches de capture, puis e-mail des
// nouvelles alertes (T12) — l'envoi tourne en arrière-plan et ne retient
// jamais la boucle (un seul envoi à la fois). Avant l'envoi : tâches de fin
// des diffusions express dont l'heure de fin est passée (T10a).
import { maintainScreenshotJobs } from "./alerts";
import { errorMessage, type WorkerDeps } from "./deps";
import { scheduleExpressCleanups } from "./jobs/express";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { disabledNotifier, type AlertNotifier } from "./notify";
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
  maintain?: typeof maintainScreenshotJobs;
  /** Fin des diffusions express (T10a) : tâche de retrait quand la fin est passée. */
  expressCleanups?: typeof scheduleExpressCleanups;
}

export function createWorkerLoop(
  deps: WorkerDeps,
  handlers: JobHandlers,
  steps: WorkerSteps = {
    sync: syncScreens,
    runJob: runNextJob,
    maintain: maintainScreenshotJobs,
    expressCleanups: scheduleExpressCleanups,
  },
  notifier: AlertNotifier = disabledNotifier,
): WorkerLoop {
  let stopped = false;
  let sending: Promise<unknown> | null = null;

  /** Lance l'envoi des e-mails d'alerte en arrière-plan (sauf si un envoi est déjà en cours). */
  const notifyInBackground = () => {
    if (sending) return;
    sending = notifier
      .run(deps)
      .catch((error: unknown) => deps.logger.error(`E-mail d'alerte : erreur inattendue (${errorMessage(error)}).`))
      .finally(() => {
        sending = null;
      });
  };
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
          try {
            await steps.maintain?.(deps);
          } catch (error) {
            logger.error(`Entretien des tâches interrompu : ${errorMessage(error)}`);
          }
          try {
            await steps.expressCleanups?.(deps);
          } catch (error) {
            logger.error(`Fin des diffusions express interrompue : ${errorMessage(error)}`);
          }
          notifyInBackground();
        }
        try {
          // Au moins une tâche par tour, même si la synchro et ses étapes ont
          // dépassé l'intervalle (Xibo lent) : sinon les tâches n'avancent plus.
          let first = true;
          while (!stopped && (first || Date.now() < nextSync) && (await steps.runJob(deps, handlers))) {
            // On enchaîne les jobs disponibles.
            first = false;
          }
        } catch (error) {
          logger.error(`Exécution des tâches interrompue : ${errorMessage(error)}`);
        }
        if (!stopped) await pause(Math.max(0, Math.min(config.jobPollMs, nextSync - Date.now())));
      }
      // Un e-mail en cours d'envoi se termine (délais SMTP courts).
      if (sending) await sending;
      logger.info("Arrêt propre du worker.");
    },
  };
}
