// Boucle du worker : synchro des états toutes les `syncIntervalMs`, et entre
// deux synchros, exécution des jobs disponibles. `stop()` termine le job en
// cours puis rend la main (arrêt propre sur SIGINT/SIGTERM). Une tâche au
// moins est tentée à chaque tour, même si la synchro a dépassé l'intervalle.
// Deux files (T54, jobs/queues.ts) : la boucle principale (synchro et file
// générale) et, si l'étape `runVideoJob` est fournie, une seconde boucle qui ne
// prend que la file vidéo (ffmpeg, plusieurs minutes), une tâche à la fois.
// `stop()` arrête les deux ; `run()` attend la tâche en cours de chacune. Une
// erreur dans l'une est journalisée et n'arrête ni l'une ni l'autre.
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
// Place libre du disque (T66) : au premier tour, puis toutes les
// `STORAGE_CHECK_INTERVAL_MS`, avant l'e-mail des nouvelles alertes.
// Sauvegardes (T71) : regardées au premier tour, puis toutes les
// `BACKUP_CHECK_INTERVAL_MS`, avant l'e-mail elles aussi. Le premier contrôle
// est signalé (T75a) : il n'ouvre pas d'alerte, une sauvegarde se rattrape peut-être.
// E-mail d'essai demandé sur /admin (T66) : cherché à chaque tour, en
// arrière-plan ; à l'arrêt, attendu en même temps que l'e-mail d'alerte.
// Signe de vie (T65) : écrit juste après chaque synchro, réussie ou non.
import { maintainScreenshotJobs } from "./alerts";
import { BACKUP_CHECK_INTERVAL_MS, checkBackups } from "./backup-check";
import type { WorkerDeps } from "./deps";
import type { EmailTester } from "./email-test";
import type { EmailChangeNoticeSender } from "./email-change-notices";
import type { InvitationSender } from "./invitations";
import { logNamedError } from "./log-text";
import { recordHeartbeat } from "./heartbeat";
import { cleanIncomingParts, INCOMING_CLEANUP_INTERVAL_MS } from "./incoming-cleanup";
import { cleanOrphanFiles, ORPHAN_CLEANUP_INTERVAL_MS } from "./orphan-files-cleanup";
import { scheduleCampaignFormatMigrations } from "./jobs/campaign";
import { scheduleExpressCleanups } from "./jobs/express";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { disabledNotifier, SHUTDOWN_EMAIL_WAIT_MS, type AlertNotifier } from "./notify";
import { reconcileScreens } from "./reconcile";
import { checkStorageSpace, STORAGE_CHECK_INTERVAL_MS } from "./storage-space";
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
  /** Tâche suivante : de la file générale si `runVideoJob` est fournie, sinon de toutes. */
  runJob: typeof runNextJob;
  /** Tâche suivante de la file vidéo (T54), dans une seconde boucle en parallèle. */
  runVideoJob?: typeof runNextVideoJob;
  /** Signe de vie en base (T65), après chaque synchro. */
  heartbeat?: typeof recordHeartbeat;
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
  /** Place libre sur le disque des fichiers (T66). */
  checkStorage?: (deps: WorkerDeps) => Promise<void>;
  /** Dernière sauvegarde (T71). */
  checkBackups?: typeof checkBackups;
}

/** Prend et exécute la prochaine tâche de la file vidéo (T54). */
export function runNextVideoJob(deps: WorkerDeps, handlers: JobHandlers): Promise<boolean> {
  return runNextJob(deps, handlers, { queue: "video" });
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
  runVideoJob: runNextVideoJob,
  heartbeat: recordHeartbeat,
  maintain: maintainScreenshotJobs,
  expressCleanups: scheduleExpressCleanups,
  campaignMigrations: scheduleCampaignFormatMigrations,
  reconcile: reconcileScreens,
  cleanIncoming: cleanIncomingParts,
  cleanOrphans: cleanOrphanFiles,
  checkStorage: checkStorageSpace,
  checkBackups,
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
    /** Réglage des e-mails noté en base, et e-mail d'essai demandé sur /admin (T66). */
    emailTester?: EmailTester;
    /** E-mails d'invitation des commerçants (T107a). */
    invitationSender?: InvitationSender;
    /** E-mails d'information « adresse du compte changée » (T151a). */
    emailChangeNoticeSender?: EmailChangeNoticeSender;
  } = {},
): WorkerLoop {
  const shutdownEmailWaitMs = options.shutdownEmailWaitMs ?? SHUTDOWN_EMAIL_WAIT_MS;
  const { emailTester, invitationSender, emailChangeNoticeSender } = options;
  let stopped = false;
  let sending: Promise<unknown> | null = null;

  /** Lance l'envoi des e-mails d'alerte en arrière-plan (sauf si un envoi est déjà en cours). */
  const notifyInBackground = () => {
    if (sending) return;
    sending = notifier
      .run(deps)
      .catch((error: unknown) => deps.logger.error(`E-mail d'alerte\u00a0: erreur inattendue (${logNamedError(error)}).`))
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
      .catch((error: unknown) => deps.logger.error(`Réconciliation\u00a0: erreur inattendue (${logNamedError(error)}).`))
      .finally(() => {
        reconciling = null;
      });
  };
  /** Pauses en cours (une par boucle au plus). */
  const wakes = new Set<() => void>();

  /** Pause interrompue immédiatement par `stop()`. */
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        wakes.delete(done);
        resolve();
      }
      wakes.add(done);
    });

  /** Seconde boucle (T54) : la file vidéo, jusqu'à `stop()`. Ne lève jamais d'erreur. */
  const runVideoQueue = async (runVideoJob: NonNullable<WorkerSteps["runVideoJob"]>) => {
    while (!stopped) {
      try {
        while (!stopped && (await runVideoJob(deps, handlers))) {
          // On enchaîne les tâches disponibles.
        }
      } catch (error) {
        deps.logger.error(`Exécution des tâches vidéo interrompue\u00a0: ${logNamedError(error)}`);
      }
      if (!stopped) await pause(deps.config.jobPollMs);
    }
  };
  /** Tâche suivante de la boucle principale : sans la file vidéo si elle a sa propre boucle. */
  const runJob = () =>
    steps.runVideoJob ? steps.runJob(deps, handlers, { queue: "general" }) : steps.runJob(deps, handlers);

  return {
    stop() {
      stopped = true;
      reconcileAbort.abort();
      for (const wake of [...wakes]) wake();
    },

    async run() {
      const { config, logger } = deps;
      logger.info(
        `Démarrage\u00a0: synchro toutes les ${Math.round(config.syncIntervalMs / 1000)} s, hors ligne après ${config.offlineAfterMinutes} min${steps.reconcile ? `, réconciliation avec Xibo toutes les ${Math.round(config.reconcileIntervalMs / 60_000)} min` : ""}.`,
      );
      const videoQueue = steps.runVideoJob ? runVideoQueue(steps.runVideoJob) : Promise.resolve();
      let nextSync = 0;
      let nextReconcile = Date.now() + Math.min(config.reconcileIntervalMs, RECONCILE_FIRST_DELAY_MS);
      let nextIncomingCleanup = Number.NEGATIVE_INFINITY;
      let nextOrphanCleanup = Number.NEGATIVE_INFINITY;
      let nextStorageCheck = Number.NEGATIVE_INFINITY;
      let lastBackupCheck = Number.NEGATIVE_INFINITY;
      while (!stopped) {
        void emailTester?.run(deps);
        void invitationSender?.run(deps);
        void emailChangeNoticeSender?.run(deps);
        if (Date.now() >= nextSync) {
          nextSync = Date.now() + config.syncIntervalMs;
          let syncOk = false;
          try {
            syncOk = (await steps.sync(deps)).ok;
          } catch (error) {
            logger.error(`Synchro des écrans interrompue\u00a0: ${logNamedError(error)}`);
          }
          await steps.heartbeat?.(deps, syncOk);
          // `stop()` reçu pendant la synchro (T14p) : ni entretien, ni fin des
          // diffusions express, ni nettoyage, ni nouvel e-mail, ni réconciliation.
          if (stopped) break;
          try {
            await steps.maintain?.(deps);
          } catch (error) {
            logger.error(`Entretien des tâches interrompu\u00a0: ${logNamedError(error)}`);
          }
          try {
            await steps.expressCleanups?.(deps);
          } catch (error) {
            logger.error(`Fin des diffusions express interrompue\u00a0: ${logNamedError(error)}`);
          }
          try {
            await steps.campaignMigrations?.(deps);
          } catch (error) {
            logger.error(`Passage des campagnes au plein écran interrompu\u00a0: ${logNamedError(error)}`);
          }
          if (steps.cleanIncoming && deps.now().getTime() >= nextIncomingCleanup) {
            nextIncomingCleanup = deps.now().getTime() + INCOMING_CLEANUP_INTERVAL_MS;
            try {
              await steps.cleanIncoming(deps);
            } catch (error) {
              logger.error(`Nettoyage des fichiers d'envoi interrompu\u00a0: ${logNamedError(error)}`);
            }
          }
          // `stop()` reçu pendant le nettoyage des fichiers d'envoi : pas de
          // nettoyage des orphelins (même règle que T14p).
          if (!stopped && steps.cleanOrphans && deps.now().getTime() >= nextOrphanCleanup) {
            nextOrphanCleanup = deps.now().getTime() + ORPHAN_CLEANUP_INTERVAL_MS;
            try {
              await steps.cleanOrphans(deps);
            } catch (error) {
              logger.error(`Nettoyage des fichiers orphelins interrompu\u00a0: ${logNamedError(error)}`);
            }
          }
          if (!stopped && steps.checkStorage && deps.now().getTime() >= nextStorageCheck) {
            nextStorageCheck = deps.now().getTime() + STORAGE_CHECK_INTERVAL_MS;
            try {
              await steps.checkStorage(deps);
            } catch (error) {
              logger.error(`Contrôle de la place sur le disque interrompu\u00a0: ${logNamedError(error)}`);
            }
          }
          // Écart en valeur absolue : une horloge en avance, puis remise à l'heure, n'arrête pas ce contrôle.
          if (!stopped && steps.checkBackups && Math.abs(deps.now().getTime() - lastBackupCheck) >= BACKUP_CHECK_INTERVAL_MS) {
            const afterStart = lastBackupCheck === Number.NEGATIVE_INFINITY;
            lastBackupCheck = deps.now().getTime();
            try {
              await steps.checkBackups(deps, undefined, undefined, afterStart);
            } catch (error) {
              logger.error(`Contrôle des sauvegardes interrompu\u00a0: ${logNamedError(error)}`);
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
          while (!stopped && (first || Date.now() < nextSync) && (await runJob())) {
            // On enchaîne les jobs disponibles.
            first = false;
          }
        } catch (error) {
          logger.error(`Exécution des tâches interrompue\u00a0: ${logNamedError(error)}`);
        }
        if (!stopped) await pause(Math.max(0, Math.min(config.jobPollMs, nextSync - Date.now())));
      }
      try {
        // E-mail en cours d'envoi : attendu au plus `shutdownEmailWaitMs`, puis
        // abandonné (réservation levée) ; aucun nouvel envoi ensuite.
        await Promise.all([
          notifier.drain?.(deps, shutdownEmailWaitMs),
          emailTester?.drain(deps, shutdownEmailWaitMs),
          invitationSender?.drain(deps, shutdownEmailWaitMs),
          emailChangeNoticeSender?.drain(deps, shutdownEmailWaitMs),
        ]);
        if (sending) await sending;
        // Une réconciliation en cours s'arrête au prochain écran.
        if (reconciling) await reconciling;
      } finally {
        // Tâche vidéo en cours (T54) : attendue jusqu'au bout, comme toute tâche.
        await videoQueue;
      }
      logger.info("Arrêt propre du worker.");
    },
  };
}
