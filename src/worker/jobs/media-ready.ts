// T20 : média « en cours de conversion » dans Xibo (constaté sur Xibo 4.5.6).
//
// Xibo traite un média APRÈS l'envoi ; tant que ce n'est pas fini, il refuse
// de s'en servir dans une mise en page (« … is pending conversion »). Règles
// (docs/decisions.md, T20) :
//   - avant d'utiliser un média (mise en page plein écran d'une diffusion
//     express ou d'une campagne, ajout à la liste d'un écran), on relit son
//     état dans Xibo (`GET /library` filtré sur `mediaId`) ;
//   - en cours de conversion → la tâche ATTEND et réessaie plus tard (statut
//     « en attente », pas un échec, pas un résultat incertain), au plus
//     `mediaConversionWaitMs` (15 min) depuis la première fois où CETTE tâche
//     l'a trouvé en conversion (heure enregistrée dans le payload de la tâche,
//     par média) ; au-delà, échec définitif avec un message clair ;
//   - image trop grande (released = 2) → échec définitif immédiat ;
//   - refus de Xibo malgré tout : relecture du média (indépendante de la
//     langue du CMS) ; en conversion → attente. Sinon, en dernier recours, le
//     texte anglais d'origine « is pending conversion » → attente.
// La lecture ne porte que sur les médias de la tâche, relus via la garde avec
// le contexte du client de la tâche (l'appelant fournit l'identifiant Xibo).
import { eq, sql } from "drizzle-orm";
import { jobs } from "@/server/db/schema";
import {
  mediaReleaseState,
  XIBO_PENDING_CONVERSION_TEXT,
  XiboValidationError,
  type XiboClient,
  type XiboMediaReleaseState,
} from "@/server/xibo";
import { logError, logValue } from "../log-text";
import { JobRefusedError, type JobOutcome, type JobRun } from "./runner";

/** Clé du payload : `{ "<id média Xibo>": "<début de l'attente, ISO>" }`. */
export const MEDIA_CONVERSION_KEY = "mediaConversionSince";

/** Le média n'est pas encore utilisable dans Xibo : la tâche doit attendre. */
export class MediaConvertingError extends Error {
  override name = "MediaConvertingError";
  constructor(
    readonly xiboMediaId: number,
    detail: string,
    /** Nom du média (pour un message d'échec qui le nomme), si l'appelant le connaît. */
    readonly mediaName: string | null = null,
  ) {
    super(detail);
  }
}

/** Média refusé par Xibo (released = 2, « trop grand ») : échec définitif, sauf repli prévu par l'appelant (T19a). */
export class MediaTooLargeError extends JobRefusedError {
  override name = "MediaTooLargeError";
  constructor(
    message: string,
    readonly xiboMediaId: number,
  ) {
    super(message);
  }
}

/** Messages (commerçant) propres à chaque type de tâche. */
export interface MediaReadyMessages {
  /** Image trop grande (échec définitif immédiat). */
  tooLarge: string;
  /** Pendant l'attente (statut « en attente » de la tâche). */
  waiting: string;
  /** Toujours pas prêt après la limite (échec définitif). */
  timeout: string;
}

/** État du média dans Xibo ; introuvable → « prêt » (Xibo décidera, comme avant T20). */
export async function readMediaState(xibo: XiboClient, xiboMediaId: number): Promise<XiboMediaReleaseState> {
  const found = (await xibo.listMedia({ mediaId: xiboMediaId })).find((m) => Number(m.mediaId) === xiboMediaId);
  return found ? mediaReleaseState(found) : "ready";
}

function raise(state: XiboMediaReleaseState, xiboMediaId: number, messages: Pick<MediaReadyMessages, "tooLarge">): void {
  if (state === "converting") {
    throw new MediaConvertingError(xiboMediaId, `média Xibo n° ${xiboMediaId} en cours de conversion`);
  }
  if (state === "tooLarge") throw new MediaTooLargeError(messages.tooLarge, xiboMediaId);
}

/** Vérifie que le média est prêt avant de l'utiliser (sinon attente ou échec définitif). */
export async function assertMediaReady(
  xibo: XiboClient,
  xiboMediaId: number,
  messages: Pick<MediaReadyMessages, "tooLarge">,
): Promise<void> {
  raise(await readMediaState(xibo, xiboMediaId), xiboMediaId, messages);
}

/**
 * Exécute une action Xibo qui utilise le média. Un refus de données
 * (`XiboValidationError`) est relu : média en conversion → attente ; image
 * trop grande → échec clair ; sinon texte « is pending conversion » → attente ;
 * sinon l'erreur d'origine (y compris si la relecture elle-même échoue : le
 * refus de Xibo reste la meilleure explication). Une action refusée n'a rien
 * créé dans Xibo (hypothèse à vérifier par Mehdi).
 */
export async function usingMedia<T>(
  xibo: XiboClient,
  xiboMediaId: number,
  messages: Pick<MediaReadyMessages, "tooLarge">,
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof XiboValidationError)) throw error;
    const pendingText = error.message.includes(XIBO_PENDING_CONVERSION_TEXT);
    let state: XiboMediaReleaseState;
    try {
      state = await readMediaState(xibo, xiboMediaId);
    } catch {
      if (pendingText) throw new MediaConvertingError(xiboMediaId, error.message);
      // Relecture impossible et refus sans rapport avec la conversion : l'erreur d'origine.
      throw error;
    }
    raise(state, xiboMediaId, messages);
    if (pendingText) throw new MediaConvertingError(xiboMediaId, error.message);
    throw error;
  }
}

/** Écrit le début de l'attente de ce média dans le payload de la tâche (les autres clés et médias ne sont pas touchés). */
async function recordWaitStart(run: JobRun, xiboMediaId: number, since: Date): Promise<void> {
  const current = sql`(CASE WHEN jsonb_typeof(${jobs.payload} -> ${MEDIA_CONVERSION_KEY}::text) = 'object' THEN ${jobs.payload} -> ${MEDIA_CONVERSION_KEY}::text ELSE '{}'::jsonb END)`;
  await run.deps.db
    .update(jobs)
    .set({
      payload: sql`${jobs.payload} || jsonb_build_object(${MEDIA_CONVERSION_KEY}::text, ${current} || jsonb_build_object(${String(xiboMediaId)}::text, ${since.toISOString()}::text))`,
    })
    .where(eq(jobs.id, run.job.id));
}

/**
 * T54 : cette tâche vient d'envoyer ce média à Xibo (version longue faite dans
 * la file vidéo) : son attente de conversion commence, pour que la suite de la
 * publication, dans la file générale, l'attende au lieu de prendre l'original.
 */
export async function startConversionWait(run: JobRun, xiboMediaId: number): Promise<void> {
  await recordWaitStart(run, xiboMediaId, run.deps.now());
}

function waitStarts(run: JobRun): Record<string, unknown> {
  const stored = run.job.payload[MEDIA_CONVERSION_KEY];
  return stored !== null && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, unknown>) : {};
}

/**
 * Cette tâche attend-elle déjà la conversion de ce média, et la limite
 * d'attente n'est-elle pas encore dépassée ? (T19a : sinon la version longue
 * n'est plus attendue et l'original est publié.)
 */
export function conversionWaitActive(run: JobRun, xiboMediaId: number): boolean {
  const recorded = waitStarts(run)[String(xiboMediaId)];
  if (typeof recorded !== "string") return false;
  const since = new Date(recorded).getTime();
  if (Number.isNaN(since)) return false;
  return run.deps.now().getTime() - since < run.deps.config.mediaConversionWaitMs;
}

/**
 * Média en conversion : attente (outcome « waiting ») tant que la limite
 * n'est pas atteinte, sinon `JobRefusedError(timeout)` (échec définitif,
 * même chemin que les autres refus du handler).
 */
export async function waitForMedia(
  run: JobRun,
  error: MediaConvertingError,
  messages: Pick<MediaReadyMessages, "waiting" | "timeout">,
): Promise<JobOutcome> {
  const { deps, job } = run;
  const key = String(error.xiboMediaId);
  const now = deps.now();
  const recorded = waitStarts(run)[key];
  let since = typeof recorded === "string" ? new Date(recorded) : null;
  // Absente, illisible ou dans le futur (horloge reculée, valeur abîmée) : l'attente commence maintenant.
  if (since === null || Number.isNaN(since.getTime()) || since.getTime() > now.getTime()) {
    since = now;
    await recordWaitStart(run, error.xiboMediaId, now);
  }
  const waited = now.getTime() - since.getTime();
  if (waited >= deps.config.mediaConversionWaitMs) {
    deps.logger.warn(
      `Tâche ${job.id} (${job.type})\u00a0: média Xibo n° ${logValue(key)} toujours en cours de conversion après ${Math.round(waited / 60_000)} min\u00a0; abandon.`,
    );
    throw new JobRefusedError(messages.timeout);
  }
  deps.logger.info(`Tâche ${job.id} (${job.type})\u00a0: média Xibo n° ${logValue(key)} en cours de conversion (${logError(error)})\u00a0; nouvel essai prévu.`);
  const remaining = deps.config.mediaConversionWaitMs - waited;
  return { status: "waiting", message: messages.waiting, retryInMs: Math.max(1, Math.min(deps.config.mediaConversionRecheckMs, remaining)) };
}
