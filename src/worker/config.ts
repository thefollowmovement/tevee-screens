// Réglages du worker, lus depuis les variables d'environnement (voir .env.example).
import { readCampaignAdviceSettings } from "@/server/campaigns/advice-settings";
import { DEFAULT_COLLECT_INTERVAL_MINUTES } from "@/server/health/rules";
import { readMediaToolPaths } from "@/server/media/tool-paths";
import { getStorageDir } from "@/server/storage";
import { DEFAULT_STORAGE_LIMITS, readStorageLimits, type StorageLimits } from "@/server/storage/limits";
import { readOfflineAfterMinutes } from "@/server/screens/status";

export interface WorkerConfig {
  /** Intervalle de synchro des états des écrans (WORKER_SYNC_INTERVAL_MS, défaut 60 s). */
  syncIntervalMs: number;
  /** Fréquence de recherche de nouveaux jobs (WORKER_JOB_POLL_MS, défaut 2 s). */
  jobPollMs: number;
  /** Hors ligne après ce nombre de minutes sans contact (SCREEN_OFFLINE_AFTER_MIN, défaut 10). */
  offlineAfterMinutes: number;
  /** Intervalle de contact des écrans, en minutes (SCREEN_COLLECT_INTERVAL_MIN, défaut 5) : voir `nextHeartbeat` (T74). */
  collectIntervalMinutes: number;
  /** Dossier des fichiers stockés (STORAGE_DIR, défaut ./.storage). */
  storageDir: string;
  /** Nombre maximal de tentatives en erreur avant l'échec définitif d'un job. */
  jobMaxAttempts: number;
  /** Bail d'un job en cours : passé ce délai, un autre worker peut le reprendre. */
  jobLeaseMs: number;
  /** Délai avant une nouvelle tentative après une erreur (doublé à chaque fois). */
  jobRetryBaseMs: number;
  /** Délai entre deux vérifications d'un job en attente (ex. écran hors ligne). */
  waitingRecheckMs: number;
  /** Attente maximale de l'image après une demande de capture. */
  screenshotWaitMs: number;
  /** Intervalle de vérification pendant cette attente. */
  screenshotPollMs: number;
  /** Une demande de capture en attente (écran hors ligne) est abandonnée après ce délai. */
  screenshotGiveUpAfterMs: number;
  /**
   * Publication (T08a) : attente maximale du téléchargement par l'écran
   * (`mediaInventoryStatus = 1`) après l'envoi (PUBLISH_DOWNLOAD_TIMEOUT_MS,
   * défaut 15 min). Écran hors ligne : la tâche passe « en attente », sans limite.
   */
  publishDownloadTimeoutMs: number;
  /** Intervalle de vérification pendant l'attente faite sur place (T50). */
  publishPollMs: number;
  /**
   * T50 : durée d'attente sur place juste après l'envoi (un écran rapide finit
   * d'un trait) ; au-delà, la tâche rend la main aux autres tâches.
   */
  publishInlineWaitMs: number;
  /** T50 : délai avant la lecture suivante de l'écran, une fois la main rendue. */
  publishRecheckMs: number;
  /** T86 : attente avant de relire un événement que Xibo semble ne pas avoir modifié (réponse en cache). */
  scheduleRecheckMs: number;
  /**
   * Réconciliation base ↔ Xibo (T13a) : intervalle entre deux vérifications
   * (RECONCILE_INTERVAL_MS, défaut 15 min). Lecture seule côté Xibo.
   */
  reconcileIntervalMs: number;
  /**
   * T20 : attente maximale qu'un média soit prêt dans Xibo (conversion après
   * l'envoi), comptée depuis la première fois où la tâche l'a trouvé « en cours
   * de conversion ». Au-delà, échec définitif avec un message clair. 15 min.
   */
  mediaConversionWaitMs: number;
  /** Délai entre deux vérifications pendant cette attente. */
  mediaConversionRecheckMs: number;
  /** T66 : seuils de place libre du disque de `storageDir` (STORAGE_LOW_FREE_MB, STORAGE_RESERVE_MB). */
  storageLimits: StorageLimits;
  /** T71 : dossier des sauvegardes à regarder (BACKUP_DIR), nul si la sauvegarde n'est pas réglée. */
  backupDir: string | null;
}

export const DEFAULT_WORKER_CONFIG: Omit<WorkerConfig, "storageDir"> = {
  syncIntervalMs: 60_000,
  jobPollMs: 2_000,
  offlineAfterMinutes: 10,
  collectIntervalMinutes: DEFAULT_COLLECT_INTERVAL_MINUTES,
  jobMaxAttempts: 3,
  jobLeaseMs: 10 * 60_000,
  jobRetryBaseMs: 30_000,
  waitingRecheckMs: 60_000,
  screenshotWaitMs: 30_000,
  screenshotPollMs: 2_000,
  screenshotGiveUpAfterMs: 24 * 3_600_000,
  publishDownloadTimeoutMs: 15 * 60_000,
  publishPollMs: 5_000,
  publishInlineWaitMs: 10_000,
  publishRecheckMs: 10_000,
  scheduleRecheckMs: 2_000,
  reconcileIntervalMs: 15 * 60_000,
  mediaConversionWaitMs: 15 * 60_000,
  mediaConversionRecheckMs: 20_000,
  storageLimits: DEFAULT_STORAGE_LIMITS,
  backupDir: null,
};

function positiveInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} doit être un nombre entier supérieur à 0 (reçu « ${raw} »).`);
  }
  return value;
}

export function readWorkerConfig(env: Record<string, string | undefined> = process.env): WorkerConfig {
  // T14e : FFMPEG_PATH / FFPROBE_PATH invalides refusés dès le démarrage (lus
  // ensuite par `detectMediaTools`, au premier média).
  readMediaToolPaths(env);
  return {
    ...DEFAULT_WORKER_CONFIG,
    syncIntervalMs: positiveInt(env, "WORKER_SYNC_INTERVAL_MS", DEFAULT_WORKER_CONFIG.syncIntervalMs),
    jobPollMs: positiveInt(env, "WORKER_JOB_POLL_MS", DEFAULT_WORKER_CONFIG.jobPollMs),
    offlineAfterMinutes: readOfflineAfterMinutes(env),
    collectIntervalMinutes: readCampaignAdviceSettings(env).collectIntervalMinutes,
    publishDownloadTimeoutMs: positiveInt(
      env,
      "PUBLISH_DOWNLOAD_TIMEOUT_MS",
      DEFAULT_WORKER_CONFIG.publishDownloadTimeoutMs,
    ),
    reconcileIntervalMs: positiveInt(env, "RECONCILE_INTERVAL_MS", DEFAULT_WORKER_CONFIG.reconcileIntervalMs),
    storageDir: getStorageDir(env),
    storageLimits: readStorageLimits(env),
    backupDir: env.BACKUP_DIR?.trim() || null,
  };
}
