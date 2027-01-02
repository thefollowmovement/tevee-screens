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
  type PostgresDatabaseState,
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
 * T121 : relecture de la base en arrière-plan quand elle était injoignable au
 * démarrage. `setTimer` / `clearTimer` / `log` : remplaçables par les tests.
 */
export type DatabaseRecheck = {
  intervalMs: number;
  attemptMs: number;
  log?: (message: string) => void;
  setTimer?: (run: () => void, ms: number) => RecheckTimer;
  clearTimer?: (timer: RecheckTimer) => void;
};
type RecheckTimer = { unref(): unknown };

/** T121 : un essai toutes les 30 s, 3 s au plus chacun, sans limite de durée. */
export const DATABASE_RECHECK: DatabaseRecheck = { intervalMs: 30_000, attemptMs: DATABASE_ATTEMPT_MS };

export const DATABASE_BACK_MESSAGE = "La base de données répond de nouveau et elle est à jour.";

/**
 * T170 : l'arrêt de la relecture en cours est rangé sur `globalThis`, à la
 * place que lui donnerait `processSingleton("databaseRecheck", …)`
 * (src/server/db/process-singleton.ts) : une seule relecture par processus,
 * même si ce module était chargé deux fois (deux paquets de Next). Pas
 * d'import de process-singleton : il importe "server-only", qui lève une
 * erreur dans un processus Node lancé sans `--conditions=react-server` ;
 * comme ses voisins (config.ts, migration-state.ts, compatibility.ts), ce
 * module est chargé par l'instrumentation et n'importe pas "server-only".
 * T220 : la forme `{ stop }` rangée sous `Symbol.for("tevee.databaseRecheck")`
 * doit rester celle qu'attendrait `processSingleton("databaseRecheck", …)` si
 * on l'appelait un jour ailleurs. Le test « l'arrêt est rangé à la place de
 * processSingleton… » de demarrage-base-arriere-plan.t170.test.ts le fige.
 */
type RecheckSlot = { stop: (() => void) | null };
const RECHECK_SLOT = Symbol.for("tevee.databaseRecheck");
function recheckSlot(): RecheckSlot {
  const store = globalThis as unknown as Record<symbol, RecheckSlot | undefined>;
  let slot = store[RECHECK_SLOT];
  if (slot === undefined) {
    slot = { stop: null };
    store[RECHECK_SLOT] = slot;
  }
  return slot;
}

/** T121 : arrête la relecture en arrière-plan en cours. Vrai s'il y en avait une. */
export function stopDatabaseRecheck(): boolean {
  const slot = recheckSlot();
  const stop = slot.stop;
  slot.stop = null;
  stop?.();
  return stop !== null;
}

/** Début des messages « en retard » et « plus récente », selon le moment de la lecture. */
type StatePrefixes = { late: string; newer: string };
const STARTUP_PREFIXES: StatePrefixes = { late: "Le serveur ne démarre pas.", newer: "Attention\u00a0:" };
// T170 : à la relecture, « plus récente » dit aussi d'où vient l'avertissement.
const RECHECK_PREFIXES: StatePrefixes = {
  late: "La base de données répond de nouveau, mais le serveur s'arrête.",
  newer: "La base de données répond de nouveau. Attention\u00a0:",
};

/**
 * Journal de l'état lu (démarrage ou relecture T121). Base en retard : message
 * clair et `exit(1)`, renvoie `false`. Sinon avertissements éventuels, `true`.
 */
function reportDatabaseState(
  state: PostgresDatabaseState,
  exit: (code: number) => void,
  warn: (message: string) => void,
  prefixes: StatePrefixes,
): boolean {
  if (state.status === "late") {
    console.error(`${prefixes.late} ${lateDatabaseMessage(state.missing)}`);
    exit(1);
    return false;
  }
  if (state.status === "newer") warn(`${prefixes.newer} ${NEWER_DATABASE_MESSAGE}`);
  // T14zd : base peu compatible avec la recherche de la médiathèque → une
  // ligne par problème, jamais d'arrêt (une recherche cassée vaut mieux
  // qu'une app arrêtée).
  for (const line of compatibilityLogLines(state.compatibility)) warn(`Attention\u00a0: ${line}`);
  return true;
}

/**
 * T121 : relit la base toutes les `intervalMs` tant qu'elle est injoignable.
 * Minuterie `unref()` (ne retient pas le processus), une seule lecture à la
 * fois (la minuterie suivante n'est posée qu'après la lecture), aucune limite
 * de durée. Première lecture réussie : comme au démarrage (base en retard →
 * arrêt), puis plus rien. Autre erreur : un avertissement, puis plus rien.
 */
function startDatabaseRecheck(
  url: string,
  exit: (code: number) => void,
  warn: (message: string) => void,
  recheck: DatabaseRecheck,
): void {
  stopDatabaseRecheck();
  const setTimer = recheck.setTimer ?? ((run, ms) => setTimeout(run, ms));
  const clearTimer = recheck.clearTimer ?? ((timer) => clearTimeout(timer as NodeJS.Timeout));
  const log = recheck.log ?? ((message: string) => console.log(message));
  let stopped = false;
  let reading = false;
  let timer: RecheckTimer | undefined;
  const slot = recheckSlot();
  const finish = () => {
    stopped = true;
    if (slot.stop === stop) slot.stop = null;
  };
  const read = async () => {
    timer = undefined;
    if (stopped || reading) return;
    reading = true;
    let again = false;
    try {
      const state = await readPostgresMigrationState(url, recheck.attemptMs);
      if (stopped) return;
      finish();
      if (!reportDatabaseState(state, exit, warn, RECHECK_PREFIXES)) return;
      if (state.status === "current") log(DATABASE_BACK_MESSAGE);
    } catch (error) {
      if (stopped) return;
      if (isDatabaseUnreachable(error)) {
        again = true;
      } else {
        finish();
        warn(`Attention\u00a0: impossible de vérifier que la base est à jour, ${describeDatabaseError(error)} La vérification en arrière-plan s'arrête.`);
      }
    } finally {
      reading = false;
    }
    // T170 : la minuterie suivante n'est posée qu'une fois `reading` remis à
    // faux (une minuterie qui appelle `read` tout de suite trouve la voie libre).
    if (again) schedule();
  };
  const schedule = () => {
    if (stopped) return;
    timer = setTimer(() => void read().catch(() => {}), recheck.intervalMs);
    timer.unref();
  };
  const stop = () => {
    stopped = true;
    if (timer) clearTimer(timer);
    timer = undefined;
  };
  slot.stop = stop;
  schedule();
}

/**
 * T63 : base PostgreSQL en retard sur le code (migrations pas appliquées) →
 * message clair et arrêt. Base plus récente : avertissement seulement. Base
 * injoignable : quelques essais courts, puis avertissement et démarrage quand
 * même (PostgreSQL peut démarrer après l'app). PGlite : rien à vérifier, l'app
 * applique elle-même ses migrations. N'écrit rien dans la base, ne lève jamais.
 * T14zd : base en version, encodage ou LC_CTYPE qui gênent la recherche de la
 * médiathèque → une ligne d'avertissement par problème, le serveur démarre.
 * T121 : avec `recheck` (donné par src/instrumentation.ts), base encore
 * injoignable après les essais → relecture en arrière-plan, sans allonger le
 * démarrage. Sans `recheck` : comportement d'avant (aucune minuterie).
 */
export async function exitOnOutdatedDatabase(
  exit: (code: number) => void = (code) => process.exit(code),
  warn: (message: string) => void = (message) => console.warn(message),
  retry: { totalMs: number; attemptMs: number; pauseMs: number } = DATABASE_STARTUP_RETRY,
  recheck?: DatabaseRecheck,
): Promise<void> {
  stopDatabaseRecheck();
  const url = checkDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);
  if (url === "" || url.startsWith("pglite:")) return;
  const deadline = Date.now() + retry.totalMs;
  for (;;) {
    try {
      const state = await readPostgresMigrationState(url, Math.min(retry.attemptMs, deadline - Date.now()));
      reportDatabaseState(state, exit, warn, STARTUP_PREFIXES);
      return;
    } catch (error) {
      const unreachable = isDatabaseUnreachable(error);
      if (!unreachable || Date.now() + retry.pauseMs >= deadline) {
        const later = unreachable && recheck ? " La base sera revérifiée en arrière-plan jusqu'à ce qu'elle réponde." : "";
        warn(`Attention\u00a0: impossible de vérifier que la base est à jour, ${describeDatabaseError(error)} Le serveur démarre quand même.${later}`);
        if (unreachable && recheck) startDatabaseRecheck(url, exit, warn, recheck);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, retry.pauseMs));
    }
  }
}
