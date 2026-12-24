// Vérification de la configuration au démarrage du serveur (appelée par
// src/instrumentation.ts, uniquement sous Node.js).
import { checkDatabaseUrl } from "@/server/db/database-url";
import {
  compatibilityLogLines,
  DATABASE_ATTEMPT_MS,
  describeDatabaseError,
  isDatabaseUnreachable,
  lateDatabaseMessage,
  NEWER_DATABASE_MESSAGE,
  readPostgresMigrationState,
} from "@/server/db/migration-state";
import { readMediaToolPaths } from "@/server/media/tool-paths";
import { readStorageLimits } from "@/server/storage/limits";
import { assertXiboClientSecret } from "@/server/xibo/secret";
import { assertAuthConfig, authConfigWarnings } from "./config";

/**
 * Journalise un message clair et arrête le processus si la configuration est
 * dangereuse ; journalise un avertissement si elle est seulement risquée.
 * T14c : vérifie aussi DATABASE_URL (obligatoire en production) et, s'il est
 * renseigné, la longueur de XIBO_CLIENT_SECRET ; T14e : FFMPEG_PATH et
 * FFPROBE_PATH (que des espaces ou caractère de contrôle refusés) ; T66 :
 * STORAGE_LOW_FREE_MB et STORAGE_RESERVE_MB.
 * Renvoie `false` si la configuration est refusée.
 */
export function exitOnInvalidConfig(
  exit: (code: number) => void = (code) => process.exit(code),
  warn: (message: string) => void = (message) => console.warn(message),
): boolean {
  try {
    assertAuthConfig();
    checkDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);
    const xiboSecret = process.env.XIBO_CLIENT_SECRET;
    if (xiboSecret?.trim()) assertXiboClientSecret(xiboSecret);
    readMediaToolPaths(process.env); // T14e : FFMPEG_PATH / FFPROBE_PATH invalides
    readStorageLimits(process.env); // T66 : STORAGE_LOW_FREE_MB / STORAGE_RESERVE_MB invalides
  } catch (error) {
    console.error(`Configuration invalide, le serveur ne démarre pas\u00a0: ${error instanceof Error ? error.message : error}`);
    exit(1);
    return false;
  }
  for (const message of authConfigWarnings()) warn(`Attention\u00a0: ${message}`);
  return true;
}

/** Essais au démarrage si PostgreSQL ne répond pas : 10 s au plus en tout. */
export const DATABASE_STARTUP_RETRY = { totalMs: 10_000, attemptMs: DATABASE_ATTEMPT_MS, pauseMs: 2_000 };

/**
 * T63 : base PostgreSQL en retard sur le code (migrations pas appliquées) →
 * message clair et arrêt. Base plus récente : avertissement seulement. Base
 * injoignable : quelques essais courts, puis avertissement et démarrage quand
 * même (PostgreSQL peut démarrer après l'app). PGlite : rien à vérifier, l'app
 * applique elle-même ses migrations. N'écrit rien dans la base, ne lève jamais.
 * T14zd : base en version, encodage ou LC_CTYPE qui gênent la recherche de la
 * médiathèque → une ligne d'avertissement par problème, le serveur démarre.
 */
export async function exitOnOutdatedDatabase(
  exit: (code: number) => void = (code) => process.exit(code),
  warn: (message: string) => void = (message) => console.warn(message),
  retry: { totalMs: number; attemptMs: number; pauseMs: number } = DATABASE_STARTUP_RETRY,
): Promise<void> {
  const url = checkDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);
  if (url === "" || url.startsWith("pglite:")) return;
  const deadline = Date.now() + retry.totalMs;
  for (;;) {
    try {
      const state = await readPostgresMigrationState(url, Math.min(retry.attemptMs, deadline - Date.now()));
      if (state.status === "late") {
        console.error(`Le serveur ne démarre pas. ${lateDatabaseMessage(state.missing)}`);
        exit(1);
        return;
      }
      if (state.status === "newer") warn(`Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`);
      // T14zd : base peu compatible avec la recherche de la médiathèque → une
      // ligne par problème, jamais d'arrêt (une recherche cassée vaut mieux
      // qu'une app arrêtée).
      for (const line of compatibilityLogLines(state.compatibility)) warn(`Attention\u00a0: ${line}`);
      return;
    } catch (error) {
      if (!isDatabaseUnreachable(error) || Date.now() + retry.pauseMs >= deadline) {
        warn(`Attention\u00a0: impossible de vérifier que la base est à jour, ${describeDatabaseError(error)} Le serveur démarre quand même.`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, retry.pauseMs));
    }
  }
}
