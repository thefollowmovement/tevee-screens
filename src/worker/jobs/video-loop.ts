// T19a : vidéo seule en boucle sans flash noir (demande de Mehdi, vrai Xibo
// 4.5.6, player Android). Une liste d'écran qui ne contient qu'une vidéo
// courte montre un bref écran noir à chaque boucle (le player recharge la
// vidéo). Contournement : envoyer à Xibo une VERSION LONGUE de la vidéo (la
// même, répétée sans réencodage), pour que le flash ne revienne que rarement.
//
// Règles (docs/decisions.md, « 2026-12-01 — T19a ») :
//   - seulement si la liste de l'écran contient UNE seule vidéo et rien
//     d'autre, sans durée choisie (une période n'empêche rien) ;
//   - environ 10 min, 300 Mo au plus ; rien si la vidéo dure déjà 5 min ou
//     plus, si sa durée est inconnue, ou si 2 répétitions dépassent la limite ;
//   - ffmpeg / ffprobe absents ou en échec, ou fichier refusé par Xibo :
//     fichier d'origine publié (jamais de publication bloquée), noté au journal ;
//   - fichier dérivé, rangé dans le dossier Xibo du client, nom stable
//     (`tevee-media-<id>-boucle`), identifiant gardé sur la ligne du média
//     (`media.loop_xibo_media_id`), jamais montré au commerçant ;
//   - ménage : retirée de Xibo quand plus aucun écran du même client n'a cette
//     vidéo seule dans sa liste (demandée ou publiée), qu'aucune diffusion
//     express du client ne la montre (T19b1 : en attente, en cours, ou encore
//     enregistrée dans Xibo) et qu'aucune campagne du client ne l'a pour seul
//     design (T19b2 : liste demandée, ou contenu enregistré dans Xibo).
//
// T54 (deux files, ./queues.ts) : `findVideoLoop` (retrouver) est rapide et sert
// dans la file générale ; `ensureVideoLoop` (retrouver, sinon fabriquer) peut
// durer des minutes : file vidéo seulement (ou boucle sans files, dans les tests).
// T119 : dans la file vidéo, la version longue fabriquée n'est envoyée que si
// elle sert encore (même règle que le ménage, `mediaNeedingLoop`).
//
// Toutes les écritures Xibo passent par le client protégé de la tâche de
// publication (`guardXiboWrites` : l'écran doit toujours appartenir au client).
import { openAsBlob } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import type { Media } from "@/server/auth";
import {
  campaignMedia,
  campaigns,
  expressBroadcasts,
  media as mediaTable,
  screenItems,
  screens,
} from "@/server/db/schema";
import { newIncomingPath, xiboLoopMediaName } from "@/server/media/paths";
import {
  durationsMatch,
  getMediaTools,
  makeVideoLoop,
  MediaToolError,
  probeMedia,
  type MediaTools,
} from "@/server/media/tools";
import { resolveInStorage } from "@/server/storage";
import {
  findOrCreateClientFolder,
  mediaReleaseState,
  XiboError,
  XiboNotFoundError,
  XiboValidationError,
  type XiboClient,
} from "@/server/xibo";
import { logNamedError, logTail, logValue } from "../log-text";
import { findNamedInXibo, mediaFile, mediaRow } from "./media";
import { isJobClientActive } from "./client-active";
import { conversionWaitActive } from "./media-ready";
import { JobRefusedError, type JobRun } from "./runner";

/** Durée visée pour la version longue (secondes) : environ 10 min. */
export const VIDEO_LOOP_TARGET_SECONDS = 600;
/** Taille maximale de la version longue (octets) : 300 Mo. */
export const VIDEO_LOOP_MAX_BYTES = 300_000_000;
/** Pas de version longue pour une vidéo qui dure déjà au moins 5 min (secondes). */
export const VIDEO_LOOP_MAX_SOURCE_SECONDS = 300;

export interface VideoLoopLimits {
  targetSeconds: number;
  maxBytes: number;
  maxSourceSeconds: number;
}

export const DEFAULT_VIDEO_LOOP_LIMITS: VideoLoopLimits = {
  targetSeconds: VIDEO_LOOP_TARGET_SECONDS,
  maxBytes: VIDEO_LOOP_MAX_BYTES,
  maxSourceSeconds: VIDEO_LOOP_MAX_SOURCE_SECONDS,
};

export interface VideoLoopOptions {
  /** Outils ffmpeg/ffprobe (injectés dans les tests pour simuler leur absence). */
  tools?: () => Promise<MediaTools>;
  /** Limites (réduites dans les tests). */
  limits?: Partial<VideoLoopLimits>;
  /** Délai maximal de ffmpeg et ffprobe (défaut : bail de la tâche moins 2 min, 1 min au moins). */
  toolTimeoutMs?: number;
}

/**
 * Nombre de répétitions de la vidéo dans sa version longue, ou null s'il n'en
 * faut pas : N = min(arrondi(durée visée / durée), plancher(taille max / taille)) ;
 * null si la durée est inconnue, si la vidéo dure déjà `maxSourceSeconds` ou
 * plus, ou si N < 2.
 */
export function loopRepeats(
  media: Pick<Media, "durationMs" | "sizeBytes">,
  limits: VideoLoopLimits = DEFAULT_VIDEO_LOOP_LIMITS,
): number | null {
  const { durationMs, sizeBytes } = media;
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  if (durationMs >= limits.maxSourceSeconds * 1000) return null;
  const byTime = Math.round((limits.targetSeconds * 1000) / durationMs);
  const bySize = sizeBytes > 0 ? Math.floor(limits.maxBytes / sizeBytes) : byTime;
  const repeats = Math.min(byTime, bySize);
  return repeats >= 2 ? repeats : null;
}

/** Élément de liste vu par la règle : le média et la durée choisie. */
export interface LoopCandidate {
  media: Pick<Media, "type">;
  durationSeconds: number | null;
}

/**
 * LA règle de Mehdi, écrite une seule fois (publication, ménage,
 * réconciliation) : la liste contient UN seul élément, sans durée choisie.
 * Renvoie cet élément, ou null. (Seule une vidéo a une version longue :
 * `wantsVideoLoop` vérifie en plus le type quand il est connu.)
 */
export function loneUntimedItem<T extends { durationSeconds: number | null }>(list: readonly T[]): T | null {
  return list.length === 1 && list[0]!.durationSeconds === null ? list[0]! : null;
}

/** Une seule vidéo, rien d'autre, sans durée choisie. */
export function wantsVideoLoop(list: readonly LoopCandidate[]): boolean {
  return loneUntimedItem(list)?.media.type === "video";
}

/** Dernier essai de la tâche : une erreur de plus la ferait échouer. */
function lastAttempt(run: JobRun): boolean {
  return run.job.attempts + 1 >= run.deps.config.jobMaxAttempts;
}

/** Oublie la version longue en base (seulement si elle n'a pas changé entre-temps). */
async function forgetLoop(run: JobRun, media: Pick<Media, "id" | "clientId">, loop: number): Promise<void> {
  await run.deps.db
    .update(mediaTable)
    .set({ loopXiboMediaId: null })
    .where(and(mediaRow(media), eq(mediaTable.loopXiboMediaId, loop)));
}

/**
 * Enregistre l'identifiant de la version longue (écriture système limitée au
 * client du média). Si un autre passage en a déjà enregistré une autre, la
 * nôtre est en trop : retirée de Xibo (au mieux) et la sienne est gardée.
 */
async function saveLoop(run: JobRun, xibo: XiboClient, media: Media, id: number): Promise<number | null> {
  const { db, logger } = run.deps;
  // Jamais sur un média en cours de suppression : `delete_media` a déjà lu
  // la version longue à retirer, celle-ci resterait orpheline dans Xibo.
  const written = await db
    .update(mediaTable)
    .set({ loopXiboMediaId: id })
    .where(and(mediaRow(media), isNull(mediaTable.loopXiboMediaId), isNull(mediaTable.deletingAt)))
    .returning({ id: mediaTable.id });
  if (written.length > 0) return id;
  const [row] = await db
    .select({ loop: mediaTable.loopXiboMediaId, deletingAt: mediaTable.deletingAt })
    .from(mediaTable)
    .where(mediaRow(media));
  if (row?.loop === id) return id;
  const deleting = !row || row.deletingAt !== null;
  logger.warn(
    `Média ${media.id}\u00a0: version longue ${logValue(id)} ${deleting ? "faite pendant la suppression du média" : "en trop dans Xibo"}, retirée.`,
  );
  try {
    await xibo.deleteMedia(id, { forceDelete: false });
  } catch (error) {
    if (error instanceof JobRefusedError) throw error;
    if (!(error instanceof XiboNotFoundError)) {
      logger.warn(`Média ${media.id}\u00a0: version longue ${logValue(id)} en trop non supprimée de Xibo (${logNamedError(error)}).`);
    }
  }
  return deleting ? null : (row.loop ?? null);
}

/**
 * Fabrique la version longue en local (dossier des fichiers temporaires du
 * stockage) et la vérifie (durée ≈ N × durée, taille). Renvoie son chemin, ou
 * null (journalisé) si ce n'est pas possible : le fichier d'origine sera publié.
 */
async function buildLoopFile(
  run: JobRun,
  media: Media,
  repeats: number,
  limits: VideoLoopLimits,
  options: VideoLoopOptions,
): Promise<string | null> {
  const { config, logger } = run.deps;
  const output = resolveInStorage(config.storageDir, newIncomingPath());
  const timeoutMs = options.toolTimeoutMs ?? Math.max(60_000, config.jobLeaseMs - 120_000);
  // Toute erreur de fabrication (outils, fichier, dossier, ffmpeg, vérification) → original publié.
  try {
    const { ffmpeg, ffprobe } = await (options.tools ?? getMediaTools)();
    if (!ffmpeg || !ffprobe) {
      logger.warn(`Média ${media.id}\u00a0: ffmpeg ou ffprobe absent, version longue impossible\u00a0; fichier d'origine publié.`);
      return null;
    }
    const source = mediaFile(config.storageDir, media);
    if (!(await stat(source).catch(() => null))?.isFile()) {
      logger.warn(
        `Média ${media.id}\u00a0: fichier d'origine introuvable sur le serveur, version longue impossible\u00a0; fichier d'origine publié.`,
      );
      return null;
    }
    await mkdir(path.dirname(output), { recursive: true });
    await run.withLeaseHeartbeat(() => makeVideoLoop(ffmpeg, source, output, repeats, timeoutMs));
    const probe = await probeMedia(ffprobe, output, "video", timeoutMs);
    const expected = media.durationMs! * repeats;
    if (probe.durationMs === null || !durationsMatch(expected, probe.durationMs)) {
      throw new MediaToolError(
        "Durée de la version longue inattendue.",
        `${expected} ms attendues, ${probe.durationMs} ms obtenues`,
      );
    }
    const { size } = await stat(output);
    if (size > limits.maxBytes) {
      throw new MediaToolError("Version longue trop lourde.", `${size} octets pour ${limits.maxBytes} au plus`);
    }
    return output;
  } catch (error) {
    await rm(output, { force: true }).catch(() => undefined);
    const details = error instanceof MediaToolError ? ` ${logTail(error.details)}` : "";
    logger.warn(`Média ${media.id}\u00a0: version longue impossible (${logNamedError(error)}${details})\u00a0; fichier d'origine publié.`);
    return null;
  }
}

/**
 * Faut-il encore envoyer la version longue (file vidéo, après la fabrication :
 * d'autres tâches et le commerçant ont pu agir pendant ces minutes) ? Renvoie
 * null si oui, sinon la raison (journal du worker) :
 *   - vidéo supprimée, ou client désactivé ;
 *   - T119 : elle ne sert plus (liste de l'écran changée, diffusion express
 *     annulée ou remplacée…), avec la règle du ménage (`mediaNeedingLoop`
 *     pour le client du média, `beforeUpload`).
 * Une erreur de lecture de la base remonte (jamais d'envoi ni d'abandon au hasard).
 */
async function notSentReason(run: JobRun, media: Media): Promise<string | null> {
  const [row] = await run.deps.db
    .select({ deletingAt: mediaTable.deletingAt })
    .from(mediaTable)
    .where(mediaRow(media));
  if (row === undefined || row.deletingAt !== null || !(await isJobClientActive(run))) {
    return "vidéo supprimée ou client désactivé pendant la fabrication";
  }
  if (!(await mediaNeedingLoop(run, media.clientId, { beforeUpload: true })).has(media.id)) {
    return "vidéo plus utilisée seule (écran, diffusion express ou campagne) après la fabrication";
  }
  return null;
}

/**
 * Version longue de cette vidéo, SANS rien fabriquer (T54) : `{ loop }` (son
 * identifiant Xibo, ou null : l'original est publié), ou `{ repeats }` : il
 * faudrait la fabriquer (nombre de répétitions).
 */
export async function findVideoLoop(
  run: JobRun,
  xibo: XiboClient,
  media: Media,
  options: VideoLoopOptions = {},
): Promise<{ loop: number | null } | { repeats: number }> {
  const { logger } = run.deps;
  const repeats = loopRepeats(media, { ...DEFAULT_VIDEO_LOOP_LIMITS, ...options.limits });
  if (repeats === null) return { loop: null };

  // 1. Déjà enregistrée : encore dans Xibo ? (sinon oubliée, puis refaite)
  if (media.loopXiboMediaId !== null) {
    const loop = media.loopXiboMediaId;
    const found = (await xibo.listMedia({ mediaId: loop })).find((m) => Number(m.mediaId) === loop);
    if (found) {
      // Pas prête dans Xibo (conversion jamais finie, ou refusée « trop grande ») : on ne
      // l'attend que si CETTE tâche l'attend déjà et dans la limite de T20 (envoi tout neuf) ;
      // sinon l'original est publié tout de suite, sans attente, et elle servira une fois prête.
      const state = mediaReleaseState(found);
      if (state === "ready" || (state === "converting" && conversionWaitActive(run, loop))) return { loop };
      logger.warn(
        `Média ${media.id}\u00a0: version longue ${loop} pas prête dans Xibo (${state === "converting" ? "conversion pas finie" : "refusée par Xibo"})\u00a0; fichier d'origine publié.`,
      );
      return { loop: null };
    }
    logger.warn(`Média ${media.id}\u00a0: version longue ${loop} absente de Xibo, elle est refaite.`);
    await forgetLoop(run, media, loop);
  }
  // 2. Déjà envoyée (réponse perdue, ou enregistrement oublié) : retrouvée par son nom.
  const existing = await findNamedInXibo(xibo, xiboLoopMediaName(media.id));
  if (existing.length > 0) return { loop: await saveLoop(run, xibo, media, existing[0]!.mediaId) };
  return { repeats };
}

/**
 * Identifiant Xibo de la version longue de cette vidéo (créée et envoyée si
 * besoin), ou null : pas de version longue (règle de longueur, ffmpeg en échec,
 * fichier refusé par Xibo) → le fichier d'origine est publié.
 *
 * IDEMPOTENTE : identifiant enregistré (s'il est encore dans Xibo), sinon
 * recherche par nom stable (envoi dont la réponse s'est perdue), sinon envoi.
 * Une erreur de Xibo (injoignable…) remonte telle quelle : la publication suit
 * sa règle habituelle (nouvel essai).
 *
 * File vidéo : juste avant l'envoi, rien n'est envoyé (null, fichier fabriqué
 * supprimé) si la vidéo a été supprimée, le client désactivé, ou (T119) si la
 * version longue ne sert plus (`notSentReason`). La tâche suit son chemin
 * habituel : la publication publie la liste ACTUELLE de l'écran, une diffusion
 * express ou une campagne garde l'original.
 */
export async function ensureVideoLoop(
  run: JobRun,
  xibo: XiboClient,
  media: Media,
  options: VideoLoopOptions = {},
): Promise<number | null> {
  const { logger } = run.deps;
  const found = await findVideoLoop(run, xibo, media, options);
  if ("loop" in found) return found.loop;
  const { repeats } = found;
  const limits = { ...DEFAULT_VIDEO_LOOP_LIMITS, ...options.limits };
  const name = xiboLoopMediaName(media.id);

  // 3. Fabrication puis envoi dans le dossier Xibo du client.
  const file = await buildLoopFile(run, media, repeats, limits, options);
  if (file === null) return null;
  let id: number;
  try {
    // File vidéo : d'autres tâches ont pu passer pendant ces minutes (T119 : la vidéo sert-elle encore ?).
    const reason = run.queue === "video" ? await notSentReason(run, media) : null;
    if (reason !== null) {
      logger.info(`Média ${media.id}\u00a0: ${reason}, version longue non envoyée.`);
      return null;
    }
    const folder = await findOrCreateClientFolder(xibo, media.clientId);
    try {
      const uploaded = await run.withLeaseHeartbeat(async () =>
        xibo.uploadMedia({
          file: await openAsBlob(file, { type: "video/mp4" }),
          fileName: `${name}.mp4`,
          name,
          folderId: folder.id,
        }),
      );
      id = uploaded.mediaId;
    } catch (error) {
      if (error instanceof XiboError && error.resultatIncertain) {
        // Xibo l'a peut-être reçue : on la cherche avant de renoncer (pas de doublon).
        const found = await findNamedInXibo(xibo, name).catch(() => []);
        if (found.length === 0) throw error;
        id = found[0]!.mediaId;
      } else if (error instanceof XiboValidationError || (error instanceof XiboError && error.status === 413)) {
        // Fichier refusé par Xibo, ou trop lourd pour son serveur web (413) : on publie l'original.
        logger.warn(
          `Média ${media.id}\u00a0: version longue refusée par Xibo (${logNamedError(error)})\u00a0; fichier d'origine publié.`,
        );
        return null;
      } else {
        throw error;
      }
    }
  } catch (error) {
    // Panne durable de Xibo pendant l'envoi : au dernier essai, l'original est publié
    // (une version longue ne bloque jamais la publication) ; avant, nouvel essai habituel.
    if (error instanceof XiboError && lastAttempt(run)) {
      logger.warn(
        `Média ${media.id}\u00a0: envoi de la version longue impossible après plusieurs essais (${logNamedError(error)})\u00a0; fichier d'origine publié.`,
      );
      return null;
    }
    throw error;
  } finally {
    await rm(file, { force: true }).catch(() => undefined);
  }
  logger.info(`Média ${media.id}\u00a0: version longue envoyée (${repeats} répétitions, média Xibo n° ${logValue(id)}).`);
  return saveLoop(run, xibo, media, id);
}

/** Écran en cours de publication et la liste qu'on vient de lui envoyer. */
export interface CurrentScreenList {
  screenId: string;
  list: readonly { mediaId: string; durationSeconds: number | null }[];
}

/**
 * Vidéos du client dont la version longue sert encore : un écran du client a
 * cette vidéo seule, sans durée choisie, dans sa liste DEMANDÉE ou PUBLIÉE.
 * Pour l'écran en cours de publication (`current`), seule la liste qu'on vient
 * d'envoyer compte (son instantané publié est écrit juste après).
 * T19b1 : ou une diffusion express du client la montre (une diffusion n'a
 * qu'un visuel, jamais de durée choisie) : en attente, en cours (même fin
 * passée, pas encore retirée), ou encore enregistrée dans Xibo.
 * T19b2 : ou une campagne du client l'a pour seul design (une campagne n'a
 * jamais de durée choisie). Toute ligne de campagne compte — active, en pause,
 * programmée, terminée, en cours de suppression (son contenu reste dans Xibo
 * jusqu'à la suppression de la ligne) — par sa liste DEMANDÉE ou par le
 * contenu ENREGISTRÉ dans Xibo (`xibo_content_key` d'un seul média).
 *
 * Options (T168 : un objet plutôt que des arguments en position) :
 *   - `current` : écran en cours de publication (ménage après une publication
 *     seulement) ; absent, tous les écrans du client comptent par leurs deux listes ;
 *   - `beforeUpload` (T119 : vérification avant l'envoi d'une version longue
 *     toute neuve, `notSentReason` ; JAMAIS pour le ménage) : une diffusion
 *     express ne compte que si elle est en attente ou en cours. Une diffusion
 *     annulée ou remplacée, encore enregistrée dans Xibo, montre l'original et
 *     ne passera jamais à la version longue (son prochain passage la retire) ;
 *     rien dans Xibo ne peut se servir d'une version longue pas encore envoyée.
 *     Le reste de la règle est le même.
 */
async function mediaNeedingLoop(
  run: JobRun,
  clientId: string,
  { current, beforeUpload = false }: { current?: CurrentScreenList; beforeUpload?: boolean } = {},
): Promise<Set<string>> {
  const { db } = run.deps;
  const needed = new Set<string>();
  const single = (list: readonly { mediaId: string; durationSeconds: number | null }[]) => {
    const lone = loneUntimedItem(list);
    if (lone) needed.add(lone.mediaId);
  };
  if (current) single(current.list);
  const onAir = inArray(expressBroadcasts.status, ["pending", "active"]);
  const express = await db
    .select({ mediaId: expressBroadcasts.mediaId })
    .from(expressBroadcasts)
    .where(and(eq(expressBroadcasts.clientId, clientId), beforeUpload ? onAir : or(onAir, isNotNull(expressBroadcasts.xiboEventId))));
  for (const x of express) if (x.mediaId !== null) needed.add(x.mediaId);
  await campaignsNeedingLoop(run, clientId, single, needed);
  const rows = await db
    .select({ id: screens.id, published: screens.publishedItems })
    .from(screens)
    .where(eq(screens.clientId, clientId));
  const others = rows.filter((r) => r.id !== current?.screenId);
  for (const r of others) single(Array.isArray(r.published) ? r.published : []);
  if (others.length > 0) {
    const items = await db
      .select({
        screenId: screenItems.screenId,
        mediaId: screenItems.mediaId,
        durationSeconds: screenItems.durationSeconds,
      })
      .from(screenItems)
      .where(
        inArray(
          screenItems.screenId,
          others.map((r) => r.id),
        ),
      );
    const byScreen = new Map<string, typeof items>();
    for (const item of items) byScreen.set(item.screenId, [...(byScreen.get(item.screenId) ?? []), item]);
    for (const list of byScreen.values()) single(list);
  }
  return needed;
}

/** Préfixe des clés de contenu : `CONTENT_FORMAT` de campaign.ts (voir `xiboMediaOfContentKey`). */
const CONTENT_KEY_PREFIX = "playlist:";
/** Identifiant Xibo écrit en chiffres décimaux seuls, sans zéro en tête. */
const XIBO_ID_TEXT = /^[1-9][0-9]*$/;
/** Plus grand identifiant de la colonne `xibo_media_id` (entier 32 bits). */
const MAX_XIBO_ID = 2_147_483_647;

/**
 * Médias Xibo d'une clé de contenu de campagne, au format fabriqué par
 * `contentKey` de `src/worker/jobs/campaign.ts` (`playlist:<id>,<id>…`, préfixe
 * `CONTENT_FORMAT`), ou numéros seuls (`<id>,<id>…`) avant T22. Relu sans
 * importer campaign.ts (cycle) : si ce format change, changer ici aussi (accord
 * vérifié par `src/worker/jobs/content-key.t147.test.ts`).
 * T194 : lecture stricte, chaque identifiant en chiffres décimaux seuls, sans
 * zéro en tête, entre 1 et 2 147 483 647 ; toute autre clé → `[]` (une clé
 * changée à la main ne fait plus échouer la lecture du ménage).
 */
export function xiboMediaOfContentKey(key: string): number[] {
  const list = key.startsWith(CONTENT_KEY_PREFIX) ? key.slice(CONTENT_KEY_PREFIX.length) : key;
  const parts = list.split(",");
  const valid = parts.every((p) => XIBO_ID_TEXT.test(p) && Number(p) <= MAX_XIBO_ID);
  return valid ? parts.map(Number) : [];
}

/** T19b2 : vidéos seules des campagnes du client (voir `mediaNeedingLoop`). Lectures limitées au client. */
async function campaignsNeedingLoop(
  run: JobRun,
  clientId: string,
  single: (list: readonly { mediaId: string; durationSeconds: number | null }[]) => void,
  needed: Set<string>,
): Promise<void> {
  const { db } = run.deps;
  const rows = await db
    .select({ id: campaigns.id, key: campaigns.xiboContentKey })
    .from(campaigns)
    .where(eq(campaigns.clientId, clientId));
  if (rows.length === 0) return;
  // Liste demandée (une campagne n'a jamais de durée choisie).
  const items = await db
    .select({ campaignId: campaignMedia.campaignId, mediaId: campaignMedia.mediaId })
    .from(campaignMedia)
    .innerJoin(campaigns, eq(campaigns.id, campaignMedia.campaignId))
    .where(eq(campaigns.clientId, clientId));
  const byCampaign = new Map<string, { mediaId: string; durationSeconds: null }[]>();
  for (const item of items) {
    byCampaign.set(item.campaignId, [...(byCampaign.get(item.campaignId) ?? []), { mediaId: item.mediaId, durationSeconds: null }]);
  }
  for (const list of byCampaign.values()) single(list);
  // Contenu enregistré dans Xibo (pas encore mis à jour ni nettoyé) : un seul design.
  const recorded = rows.flatMap((r) => {
    const ids = r.key === null ? [] : xiboMediaOfContentKey(r.key);
    return ids.length === 1 ? ids : [];
  });
  if (recorded.length === 0) return;
  const owners = await db
    .select({ id: mediaTable.id })
    .from(mediaTable)
    .where(and(eq(mediaTable.clientId, clientId), inArray(mediaTable.xiboMediaId, recorded)));
  for (const m of owners) needed.add(m.id);
}

/**
 * Ménage après une publication (ou, T19b1, après le retrait d'une diffusion
 * express ; T19b2, après un changement de contenu, une pause ou la
 * suppression d'une campagne : `current` absent) : retire de Xibo les versions
 * longues du client dont plus aucun écran, aucune diffusion express ni aucune
 * campagne ne se sert (sans forcer :
 * Xibo refuse si elle est encore utilisée). Ne fait JAMAIS échouer la tâche
 * (sauf écran plus attribué au client : la garde arrête la tâche) ; un échec
 * est journalisé et retenté au prochain ménage d'un écran ou d'une diffusion
 * de ce client.
 */
export async function cleanUnusedVideoLoops(
  run: JobRun,
  xibo: XiboClient,
  clientId: string,
  current?: CurrentScreenList,
): Promise<void> {
  const { db, logger } = run.deps;
  try {
    const loops = await db
      .select({
        id: mediaTable.id,
        clientId: mediaTable.clientId,
        loop: mediaTable.loopXiboMediaId,
      })
      .from(mediaTable)
      .where(and(eq(mediaTable.clientId, clientId), isNotNull(mediaTable.loopXiboMediaId)));
    if (loops.length === 0) return;
    // Jamais `beforeUpload` ici : les règles du ménage ne changent pas (T119).
    const needed = await mediaNeedingLoop(run, clientId, { current });
    for (const row of loops) {
      if (needed.has(row.id) || row.loop === null) continue;
      try {
        // Copies éventuelles (envoi à la réponse perdue) d'abord, la version enregistrée en dernier.
        const copies = (await findNamedInXibo(xibo, xiboLoopMediaName(row.id)))
          .map((m) => m.mediaId)
          .filter((id) => id !== row.loop);
        for (const id of [...copies, row.loop]) {
          try {
            await xibo.deleteMedia(id, { forceDelete: false });
          } catch (error) {
            if (!(error instanceof XiboNotFoundError)) throw error;
          }
        }
        await forgetLoop(run, row, row.loop);
        logger.info(`Média ${row.id}\u00a0: version longue ${row.loop} retirée de Xibo (plus utilisée).`);
      } catch (error) {
        if (error instanceof JobRefusedError) throw error;
        logger.warn(
          `Média ${row.id}\u00a0: version longue ${row.loop} pas encore retirée de Xibo (${logNamedError(error)})\u00a0; nouvel essai à la prochaine mise à jour des écrans du client.`,
        );
      }
    }
  } catch (error) {
    if (error instanceof JobRefusedError) throw error;
    logger.warn(
      `Ménage des versions longues du client ${clientId} impossible (${logNamedError(error)})\u00a0; nouvel essai à la prochaine mise à jour des écrans du client.`,
    );
  }
}
