// Boucle du worker : synchro des états toutes les `syncIntervalMs`, et entre
// deux synchros, exécution des jobs disponibles. `stop()` termine le job en
// cours puis rend la main (arrêt propre sur SIGINT/SIGTERM). Une tâche au
// moins est tentée à chaque tour, même si la synchro a dépassé l'intervalle.
// Après chaque synchro : entretien des tâches de capture, puis e-mail des
// nouvelles alertes (T12) — l'envoi tourne en arrière-plan et ne retient
// jamais la boucle (un seul envoi à la fois). Avant l'envoi : tâches de fin
// des diffusions express dont l'heure de fin est passée (T10a).
// Réconciliation base ↔ Xibo (T13a) : toutes les `reconcileIntervalMs`
// (première fois une minute au plus après le démarrage), en arrière-plan comme
// l'e-mail : elle ne retient jamais les tâches, une seule à la fois, et
// s'arrête entre deux écrans quand le worker s'arrête.
// Arrêt (T14d) : après la tâche en cours, l'e-mail en cours d'envoi est
// attendu au plus `SHUTDOWN_EMAIL_WAIT_MS` puis abandonné ; quand `run()` rend
// la main, plus rien n'écrit en base (la base peut être fermée).
// Fichiers d'envoi abandonnés (T14g) : nettoyés au premier tour, puis au plus
// une fois par `INCOMING_CLEANUP_INTERVAL_MS` (horloge `deps.now`).
// Fichiers orphelins du stockage (T35) : même rythme, juste après, au plus
// une fois par `ORPHAN_CLEANUP_INTERVAL_MS` ; pas démarré si `stop()` est
// arrivé pendant le nettoyage des fichiers d'envoi.
import { maintainScreenshotJobs } from "./alerts";
import type { WorkerDeps } from "./deps";
import { logNamedError } from "./log-text";
import { cleanIncomingParts, INCOMING_CLEANUP_INTERVAL_MS } from "./incoming-cleanup";
import { cleanOrphanFiles, ORPHAN_CLEANUP_INTERVAL_MS } from "./orphan-files-cleanup";
import { scheduleCampaignFormatMigrations } from "./jobs/campaign";
import { scheduleExpressCleanups } from "./jobs/express";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { disabledNotifier, SHUTDOWN_EMAIL_WAIT_MS, type AlertNotifier } from "./notify";
import { reconcileScreens } from "./reconcile";
import { syncScreens } from "./sync";

/** Première réconciliation au plus tard une minute après le démarrage. */
export const RECONCILE_FIRST_DELAY_MS = 60_000;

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
  /** Passage au plein écran des campagnes d'avant T22 (une tâche par campagne, une seule fois). */
  campaignMigrations?: typeof scheduleCampaignFormatMigrations;
  /** Réconciliation base ↔ Xibo (T13a), en arrière-plan. */
  reconcile?: typeof reconcileScreens;
  /** Nettoyage des fichiers d'envoi `.part` abandonnés (T14g). */
  cleanIncoming?: typeof cleanIncomingParts;
  /** Nettoyage des fichiers orphelins du stockage (T35). */
  cleanOrphans?: typeof cleanOrphanFiles;
}

/**
 * Étapes de la boucle en service, avec une base PostgreSQL partagée avec
 * l'application : le nettoyage des fichiers orphelins (`cleanOrphans`, T35)
 * en fait partie. Un appelant dont la base est PGlite doit passer
 * `workerStepsFor("pglite")` (sinon les fichiers de l'application seraient
 * vus comme orphelins).
 */
export const DEFAULT_WORKER_STEPS: Readonly<WorkerSteps> = {
  sync: syncScreens,
  runJob: runNextJob,
  maintain: maintainScreenshotJobs,
  expressCleanups: scheduleExpressCleanups,
  campaignMigrations: scheduleCampaignFormatMigrations,
  reconcile: reconcileScreens,
  cleanIncoming: cleanIncomingParts,
  cleanOrphans: cleanOrphanFiles,
};

/**
 * Étapes selon la base du worker (T35). Base PGlite : elle n'est jamais
 * partagée avec l'application (un seul processus par base PGlite), alors que
 * le stockage l'est ; elle ne connaît donc pas les fichiers de l'application
 * et le nettoyage des fichiers orphelins les effacerait : il est désactivé.
 */
export function workerStepsFor(databaseKind: "pglite" | "postgres"): WorkerSteps {
  return databaseKind === "pglite" ? { ...DEFAULT_WORKER_STEPS, cleanOrphans: undefined } : { ...DEFAULT_WORKER_STEPS };
}

/**
 * Boucle du worker. `steps` vaut par défaut `DEFAULT_WORKER_STEPS`, qui
 * inclut le nettoyage des fichiers orphelins (`cleanOrphans`) : un appelant
 * sur PGlite doit passer `workerStepsFor(kind)` (voir `src/worker/index.ts`).
 */
export function createWorkerLoop(
  deps: WorkerDeps,
  handlers: JobHandlers,
  steps: WorkerSteps = DEFAULT_WORKER_STEPS,
  notifier: AlertNotifier = disabledNotifier,
  options: {
    /** Attente maximale de l'e-mail en cours à l'arrêt (20 s par défaut). */
    shutdownEmailWaitMs?: number;
  } = {},
): WorkerLoop {
  const shutdownEmailWaitMs = options.shutdownEmailWaitMs ?? SHUTDOWN_EMAIL_WAIT_MS;
  let stopped = false;
  let sending: Promise<unknown> | null = null;

  /** Lance l'envoi des e-mails d'alerte en arrière-plan (sauf si un envoi est déjà en cours). */
  const notifyInBackground = () => {
    if (sending) return;
    sending = notifier
      .run(deps)
      .catch((error: unknown) => deps.logger.error(`E-mail d'alerte : erreur inattendue (${logNamedError(error)}).`))
      .finally(() => {
        sending = null;
      });
  };
  let reconciling: Promise<unknown> | null = null;
  const reconcileAbort = new AbortController();

  /** Lance la réconciliation en arrière-plan (sauf si une est déjà en cours). */
  const reconcileInBackground = () => {
    const reconcile = steps.reconcile;
    if (reconciling || !reconcile) return;
    reconciling = reconcile(deps, { signal: reconcileAbort.signal })
      .catch((error: unknown) => deps.logger.error(`Réconciliation : erreur inattendue (${logNamedError(error)}).`))
      .finally(() => {
        reconciling = null;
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
      reconcileAbort.abort();
      wake?.();
    },

    async run() {
      const { config, logger } = deps;
      logger.info(
        `Démarrage : synchro toutes les ${Math.round(config.syncIntervalMs / 1000)} s, hors ligne après ${config.offlineAfterMinutes} min${steps.reconcile ? `, réconciliation avec Xibo toutes les ${Math.round(config.reconcileIntervalMs / 60_000)} min` : ""}.`,
      );
      let nextSync = 0;
      let nextReconcile = Date.now() + Math.min(config.reconcileIntervalMs, RECONCILE_FIRST_DELAY_MS);
      let nextIncomingCleanup = Number.NEGATIVE_INFINITY;
      let nextOrphanCleanup = Number.NEGATIVE_INFINITY;
      while (!stopped) {
        if (Date.now() >= nextSync) {
          nextSync = Date.now() + config.syncIntervalMs;
          try {
            await steps.sync(deps);
          } catch (error) {
            logger.error(`Synchro des écrans interrompue : ${logNamedError(error)}`);
          }
          // `stop()` reçu pendant la synchro (T14p) : ni entretien, ni fin des
          // diffusions express, ni nettoyage, ni nouvel e-mail, ni réconciliation.
          if (stopped) break;
          try {
            await steps.maintain?.(deps);
          } catch (error) {
            logger.error(`Entretien des tâches interrompu : ${logNamedError(error)}`);
          }
          try {
            await steps.expressCleanups?.(deps);
          } catch (error) {
            logger.error(`Fin des diffusions express interrompue : ${logNamedError(error)}`);
          }
          try {
            await steps.campaignMigrations?.(deps);
          } catch (error) {
            logger.error(`Passage des campagnes au plein écran interrompu : ${logNamedError(error)}`);
          }
          if (steps.cleanIncoming && deps.now().getTime() >= nextIncomingCleanup) {
            nextIncomingCleanup = deps.now().getTime() + INCOMING_CLEANUP_INTERVAL_MS;
            try {
              await steps.cleanIncoming(deps);
            } catch (error) {
              logger.error(`Nettoyage des fichiers d'envoi interrompu : ${logNamedError(error)}`);
            }
          }
          // `stop()` reçu pendant le nettoyage des fichiers d'envoi : pas de
          // nettoyage des orphelins (même règle que T14p).
          if (!stopped && steps.cleanOrphans && deps.now().getTime() >= nextOrphanCleanup) {
            nextOrphanCleanup = deps.now().getTime() + ORPHAN_CLEANUP_INTERVAL_MS;
            try {
              await steps.cleanOrphans(deps);
            } catch (error) {
              logger.error(`Nettoyage des fichiers orphelins interrompu : ${logNamedError(error)}`);
            }
          }
          notifyInBackground();
          if (Date.now() >= nextReconcile) {
            nextReconcile = Date.now() + config.reconcileIntervalMs;
            reconcileInBackground();
          }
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
          logger.error(`Exécution des tâches interrompue : ${logNamedError(error)}`);
        }
        if (!stopped) await pause(Math.max(0, Math.min(config.jobPollMs, nextSync - Date.now())));
      }
      // E-mail en cours d'envoi : attendu au plus `shutdownEmailWaitMs`, puis
      // abandonné (réservation levée) ; aucun nouvel envoi ensuite.
      await notifier.drain?.(deps, shutdownEmailWaitMs);
      if (sending) await sending;
      // Une réconciliation en cours s'arrête au prochain écran.
      if (reconciling) await reconciling;
      logger.info("Arrêt propre du worker.");
    },
  };
}
