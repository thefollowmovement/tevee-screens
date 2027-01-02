// T19b1 / T19b2 : version longue (T19a) d'une vidéo seule dans un contenu
// plein écran (diffusion express, campagne à un seul design), SANS JAMAIS
// L'ATTENDRE. Mécanique commune aux deux tâches (`sync_express`,
// `sync_campaign`) :
//   1. file générale : `chooseLoop` cherche la version longue sans rien
//      fabriquer (`findVideoLoop`). Prête → utilisée tout de suite ; pas prête
//      ou erreur → l'original. À fabriquer → le contenu est mis en place avec
//      l'original, puis la tâche passe dans la file vidéo (`toLoopQueue`, marque
//      « à fabriquer ») ;
//   2. file vidéo : `buildLoopPass` fabrique et envoie la version longue
//      (`ensureVideoLoop`), sans toucher au contenu ; toute erreur → journal du
//      worker, jamais d'échec ; puis retour dans la file générale (marque
//      « fabrication faite ») ;
//   3. file générale : version longue prête → la playlist bascule dessus
//      (`withLoopFallback` : toute erreur de Xibo → l'original) ; sinon rien ne
//      change.
// Garde contre la boucle sans fin entre les files : jamais deux fois la même
// marque « à fabriquer » pour un même média (voir `chooseLoop`). La file
// vidéo ne prend la tâche que si aucune nouvelle demande n'est arrivée depuis
// la marque (queues.ts) : une nouvelle demande pendant l'attente l'emporte.
import { isDeepStrictEqual } from "node:util";
import type { Media } from "@/server/auth";
import { XiboError, type XiboClient } from "@/server/xibo";
import { logError } from "../log-text";
import { MediaConvertingError, MediaTooLargeError } from "./media-ready";
import { JobLeaseLostError, type JobOutcome, type JobRun } from "./runner";
import { cleanUnusedVideoLoops, ensureVideoLoop, findVideoLoop, wantsVideoLoop, type VideoLoopOptions } from "./video-loop";

/** Marque du payload (`EXPRESS_VIDEO_KEY`, `CAMPAIGN_VIDEO_KEY`, voir queues.ts). */
export interface LoopPassMark {
  step: "build" | "done";
  mediaId: string;
  requests: unknown;
}

/** Marque lue dans le payload de la tâche (clé `key`) ; null si absente ou illisible. */
export function readLoopMark(run: JobRun, key: string): LoopPassMark | null {
  const value = run.job.payload[key];
  if (typeof value !== "object" || value === null) return null;
  const { step, mediaId, requests } = value as Record<string, unknown>;
  if ((step !== "build" && step !== "done") || typeof mediaId !== "string") return null;
  return { step, mediaId, requests: requests ?? null };
}

/** La marque répond-elle à ces demandes (compteur absent = null) ? */
export const sameLoopRequests = (mark: LoopPassMark, requests: unknown) => isDeepStrictEqual(mark.requests, requests ?? null);

/**
 * La tâche doit-elle faire son passage de file vidéo ? Dans la file vidéo
 * (T54), ou sans files (boucle des tests) avec une marque « à fabriquer » à jour.
 */
export function isLoopVideoPass(run: JobRun, mark: LoopPassMark | null, requests: unknown): boolean {
  return run.queue === "video" || (run.queue === undefined && mark?.step === "build" && sameLoopRequests(mark, requests));
}

/** Change la tâche de file (T54) : reprise immédiate, aucun essai compté. */
export function toLoopQueue(key: string, message: string, mark: LoopPassMark): JobOutcome {
  return { status: "waiting", message, retryInMs: 0, payloadKey: { key, value: mark } };
}

/**
 * Marque « à fabriquer » périmée vue par la file générale (nouvelle demande
 * arrivée pendant l'attente) : effacée dès le début du passage, pour que la
 * tâche en cours ne change pas de file (clause `running` de queues.ts).
 * T167 : seulement si ce worker détient encore le bail (`run.writePayloadKey`,
 * comme `clearStaleBuildMark` depuis T125) ; perdu → `JobLeaseLostError`, la
 * tâche s'arrête là et la marque posée par le worker qui l'a reprise reste.
 */
export async function clearLoopMark(run: JobRun, key: string): Promise<void> {
  await run.writePayloadKey(key, undefined);
}

/**
 * Ce que montre le contenu. `list` : médias du contenu, dans l'ordre (jamais
 * de durée choisie : diffusion express, campagne). `loop` : version longue
 * existante et prête dans Xibo (sinon null : l'original) ; `build` : il
 * faudrait la fabriquer (pas encore faite, et pas déjà tentée par cette
 * tâche). Ne fabrique rien, n'attend jamais (version longue en conversion →
 * l'original). Toute erreur → l'original (journal du worker).
 *
 * Jamais deux fois la même marque « à fabriquer » (sinon la tâche tournerait
 * sans fin dans la file générale) : déjà une marque pour ce média → pas de
 * fabrication, sauf marque « à fabriquer » dont les demandes ont changé
 * (nouvelle demande arrivée pendant l'attente : la nouvelle marque, à jour,
 * est prise par la file vidéo ; borné par le nombre de demandes).
 */
export async function chooseLoop(
  run: JobRun,
  xibo: XiboClient,
  list: readonly Media[],
  mark: LoopPassMark | null,
  requests: unknown,
  options: VideoLoopOptions,
  warn: (message: string) => void,
): Promise<{ loop: number | null; build: boolean }> {
  // La règle de T19a (une seule vidéo, sans durée choisie : il n'y en a pas ici).
  if (!wantsVideoLoop(list.map((media) => ({ media, durationSeconds: null })))) return { loop: null, build: false };
  const m = list[0]!;
  let found: Awaited<ReturnType<typeof findVideoLoop>>;
  try {
    found = await findVideoLoop(run, xibo, m, options);
  } catch (error) {
    warn(`version longue du média ${m.id} non recherchée (${logError(error)})\u00a0; fichier d'origine diffusé.`);
    return { loop: null, build: false };
  }
  if ("loop" in found) return { loop: found.loop, build: false };
  const marked = mark?.mediaId === m.id && (mark.step === "done" || sameLoopRequests(mark, requests));
  return { loop: null, build: !marked };
}

/**
 * Met en place le contenu avec la version longue `loop` si elle est donnée
 * (`put` : contenu plein écran d'un média Xibo). Toute erreur de Xibo pendant
 * sa mise en place (pas prête, trop grande, refusée, introuvable — supprimée
 * à la main —, panne, délai) → l'original (journal du worker) : la version
 * longue ne fait jamais échouer la tâche. Si l'original échoue aussi, l'erreur
 * d'origine remonte (nouvel essai habituel). Le nouveau widget est ajouté
 * avant le retrait de l'ancien (fullscreen-content.ts) : la playlist n'est
 * jamais vide.
 */
export async function withLoopFallback<T>(
  original: number,
  loop: number | null,
  put: (xiboMediaId: number) => Promise<T>,
  warn: (message: string) => void,
): Promise<T> {
  if (loop === null) return put(original);
  try {
    return await put(loop);
  } catch (error) {
    const notReady = (error instanceof MediaConvertingError || error instanceof MediaTooLargeError) && error.xiboMediaId === loop;
    if (!notReady && !(error instanceof XiboError)) throw error;
    warn(`version longue ${loop} non utilisable dans Xibo (${logError(error)})\u00a0; fichier d'origine diffusé.`);
    try {
      return await put(original);
    } catch (fallbackError) {
      // T174 : bail perdu pendant le repli (marque du layout créé) : la tâche est à un autre worker ;
      // l'erreur de la version longue ne doit pas la remplacer (sinon échec définitif à tort).
      if (fallbackError instanceof JobLeaseLostError) throw fallbackError;
      warn(`fichier d'origine ${original} non remis en place (${logError(fallbackError)}).`);
      throw error;
    }
  }
}

/**
 * Passage dans la file vidéo (contenu déjà en place avec l'original) :
 * fabrique et envoie la version longue (`ensureVideoLoop`, T19a) de la vidéo
 * renvoyée par `load` (null : plus rien à fabriquer — contenu retiré, client
 * désactivé, visuel supprimé…), sans rien changer au contenu. Toute erreur est
 * notée au journal du worker (`keeps` : ce qui reste à l'écran) et ne fait
 * jamais échouer la tâche (pas de nouvel essai).
 */
export async function buildLoopPass(
  run: JobRun,
  xibo: XiboClient,
  mediaId: string,
  load: () => Promise<Media | null>,
  options: VideoLoopOptions,
  warn: (message: string) => void,
  keeps: string,
): Promise<void> {
  try {
    const m = await load();
    if (m && wantsVideoLoop([{ media: m, durationSeconds: null }])) await ensureVideoLoop(run, xibo, m, options);
  } catch (error) {
    warn(`version longue du média ${mediaId} non préparée (${logError(error)})\u00a0; ${keeps}.`);
  }
}

/** Ménage des versions longues du client (`cleanUnusedVideoLoops`), qui n'échoue jamais la tâche. */
export async function cleanLoopsQuietly(
  run: JobRun,
  xibo: XiboClient,
  clientId: string,
  warn: (message: string) => void,
): Promise<void> {
  try {
    await cleanUnusedVideoLoops(run, xibo, clientId);
  } catch (error) {
    warn(`ménage des versions longues impossible (${logError(error)}).`);
  }
}
