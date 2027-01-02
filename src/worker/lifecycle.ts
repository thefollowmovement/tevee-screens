// Vie du processus worker (T14d) : verrou « un seul worker », boucle, arrêt.
// Séparé de index.ts pour être testé avec de faux composants.
//
// Ordre garanti :
// 1. verrou (PostgreSQL) — refusé : base fermée, code 1 ; exception : base fermée,
//    l'erreur remonte ; dans les deux cas rien n'est lancé ;
//    puis vérification de la base (T63) — en retard ou illisible : code 1, rien n'est lancé ;
// 2. préparation (`createLoop` : migrations PGlite, notificateur, signaux) puis
//    `loop.run()` (rend la main après la tâche en cours et l'e-mail en cours) ;
// 3. base fermée, PUIS verrou relâché — même si la fermeture de la base
//    échoue (sinon un processus vivant garderait le verrou).
import type { Logger } from "./deps";
import type { WorkerLockResult } from "./lock";
import type { WorkerLoop } from "./loop";

export const LOCK_LOST_MESSAGE =
  "Connexion du verrou « un seul worker » perdue (base redémarrée\u00a0?)\u00a0: arrêt après la tâche en cours, relancez le worker.";

export interface WorkerProcessParts {
  logger: Logger;
  /** Prise du verrou ; `null` = pas de verrou (PGlite). `onLost` : la connexion du verrou est tombée. */
  acquireLock: ((onLost: () => void) => Promise<WorkerLockResult>) | null;
  /** T63 : raison (en français) de ne pas démarrer sur cette base, ou `null`. Appelé une fois le verrou pris. */
  checkDatabase?: () => Promise<string | null>;
  /** Prépare la boucle (appelé seulement si le verrou est pris et la base à jour). */
  createLoop: () => Promise<WorkerLoop>;
  closeDatabase: () => Promise<void>;
}

/** Fait tourner le worker jusqu'à l'arrêt ; renvoie le code de sortie (0 ou 1). Les erreurs inattendues remontent. */
export async function runWorkerProcess(parts: WorkerProcessParts): Promise<number> {
  const { logger } = parts;
  let loop: WorkerLoop | undefined;
  let lockLost = false;
  let lock: { release(): Promise<void> } | null = null;

  // Tout dans le même `try` (T14e) : la base est fermée même si la prise du
  // verrou lève une exception (ou si le verrou est refusé : fermée une seule fois).
  try {
    if (parts.acquireLock) {
      const result = await parts.acquireLock(() => {
        logger.error(LOCK_LOST_MESSAGE);
        lockLost = true;
        loop?.stop();
      });
      if (!result.ok) {
        logger.error(result.message);
        return 1;
      }
      lock = result.lock;
      logger.info("Verrou « un seul worker » pris sur la base.");
    }

    const refusal = (await parts.checkDatabase?.()) ?? null;
    if (refusal !== null) {
      logger.error(refusal);
      return 1;
    }

    loop = await parts.createLoop();
    // Verrou perdu pendant la préparation : on ne démarre pas.
    if (!lockLost) await loop.run();
  } finally {
    // Base fermée d'abord, verrou relâché en dernier (aucun autre worker ne
    // démarre tant que celui-ci peut encore écrire), et relâché même si la
    // fermeture de la base échoue.
    try {
      await parts.closeDatabase();
    } finally {
      await lock?.release();
    }
  }
  return lockLost ? 1 : 0;
}
