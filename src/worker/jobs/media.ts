// Jobs de la médiathèque :
// - `upload_media` : vignette, métadonnées (ffprobe), recompression des
//   vidéos (ffmpeg) si elles ne sont pas déjà au bon format (sinon contrôle
//   du décodage), puis envoi dans le dossier Xibo du client ;
// - `delete_media` : suppression dans Xibo, puis en base, puis des fichiers,
//   sous l'état « en cours de suppression » (`media.deleting_at`).
// Vignette ratée faute de place (T73) : refaite une fois, quand la place revient.
//
// Idempotence : le média porte dans Xibo un nom stable (`tevee-media-<id>`).
// Avant tout envoi, on cherche ce nom dans Xibo : une réponse perdue
// (résultat incertain) ne crée jamais de doublon. Le média est relu VIA LA
// GARDE avec le contexte du client du job (payload non fiable) ; les écritures
// (identifiant Xibo, vignette, métadonnées) sont faites en accès système.
import { openAsBlob } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { spaceSpellings } from "@/i18n";
import { findMediaUsage, NotFoundError, THUMBNAIL_RETRY_KEY, type Media } from "@/server/auth";
import { clients, jobs, media as mediaTable, type JobStep } from "@/server/db/schema";
import { mediaInUseText } from "@/server/media/delete";
import {
  formatForMime,
  isQuickTimeMovie,
  MOV_NEEDS_CONVERSION,
  SERVER_FULL_VIDEO,
  SERVER_PROCESSING_ERROR,
  SNIFF_BYTES,
} from "@/server/media/formats";
import { mediaFilePath, newIncomingPath, newThumbnailPath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import {
  checkDecodes,
  durationsMatch,
  getMediaTools,
  inputTypeOf,
  isAlreadyOptimized,
  isFastStart,
  makeThumbnail,
  MediaToolError,
  probeMedia,
  readHead,
  recompressVideo,
  type MediaProbe,
  type MediaTools,
} from "@/server/media/tools";
import { isDiskFullError } from "@/server/storage/free-space";
import { isThumbnailPath, isUuid, removeStoredFile, resolveInStorage } from "@/server/storage";
import {
  findOrCreateClientFolder,
  XiboError,
  XiboNotFoundError,
  XiboUnavailableError,
  XiboValidationError,
  type XiboClient,
} from "@/server/xibo";
import { errorMessage, type WorkerDeps } from "../deps";
import { logNamedError, logTail, logValue } from "../log-text";
import { JobRefusedError, JobRetryableError, type JobHandler, type JobRun } from "./runner";

export interface MediaHandlerOptions {
  /** Outils ffmpeg/ffprobe (injectés dans les tests pour simuler leur absence). */
  tools?: () => Promise<MediaTools>;
  /** Délai maximal de la recompression et du contrôle de décodage (défaut : bail du job moins 2 min, 1 min au moins). */
  recompressTimeoutMs?: number;
}

export const NO_FFMPEG_NOTE = "ffmpeg absent sur le serveur";
export const VIDEO_UNREADABLE =
  "La vidéo n'a pas pu être convertie\u00a0: le fichier semble abîmé. Importez-la de nouveau ou essayez un autre fichier.";

type StepKey = "thumbnail" | "optimize" | "upload";

function step(key: StepKey, label: string, status: JobStep["status"]): JobStep {
  return { key, label, status };
}

/** Relit le média du job via la garde, limité au client du job. */
async function readMedia(run: JobRun): Promise<Media> {
  const mediaId = run.job.payload.mediaId;
  if (!isUuid(mediaId)) throw new JobRefusedError("Tâche invalide\u00a0: média non précisé.");
  const media = await run.data.media.get(run.access, mediaId);
  if (media.clientId !== run.job.clientId) throw new JobRefusedError("Média introuvable.");
  return media;
}

export function mediaFile(storageDir: string, media: Media): string {
  const relative = mediaFilePath(media);
  if (!relative) throw new JobRefusedError("Média invalide\u00a0: format inconnu.");
  return resolveInStorage(storageDir, relative);
}

/** Médias Xibo portant exactement ce nom (le filtre `media` de Xibo est partiel), le plus ancien d'abord. */
export async function findNamedInXibo(xibo: XiboClient, name: string) {
  const found = await xibo.listMedia({ media: name });
  return found.filter((m) => m.name === name).sort((a, b) => a.mediaId - b.mediaId);
}

/** Médias Xibo portant le nom stable de ce média. */
async function findInXibo(xibo: XiboClient, mediaId: string) {
  return findNamedInXibo(xibo, xiboMediaName(mediaId));
}

/** Écriture système sur la ligne du média, limitée au client du job. */
export function mediaRow(media: Pick<Media, "id" | "clientId">) {
  return and(eq(mediaTable.id, media.id), eq(mediaTable.clientId, media.clientId));
}

const isDiskFull = (error: unknown) => (error instanceof MediaToolError ? error.diskFull : isDiskFullError(error));

/**
 * Échec d'un outil pendant le traitement d'une vidéo → erreur définitive au
 * message lisible. Disque plein (T66) : la vidéo n'est pas en cause, nouvel essai.
 */
function toolFailure(error: unknown, timeoutMs: number): JobRefusedError | JobRetryableError {
  if (isDiskFull(error)) return new JobRetryableError(SERVER_FULL_VIDEO);
  if (!(error instanceof MediaToolError)) throw error;
  if (error.timedOut) {
    return new JobRefusedError(
      `La vidéo est trop longue à préparer (plus de ${Math.max(1, Math.round(timeoutMs / 60_000))} min)\u00a0: raccourcissez-la ou réduisez sa qualité, puis importez-la de nouveau.`,
    );
  }
  return new JobRefusedError(error.crashed ? SERVER_PROCESSING_ERROR : VIDEO_UNREADABLE);
}

const THUMBNAIL_LABEL = "Vignette";
const THUMBNAIL_NO_SPACE = `${THUMBNAIL_LABEL}\u00a0: non créée (plus assez de place sur le serveur)`;

/**
 * Crée la vignette et l'enregistre, sauf si le média est supprimé ou en cours de
 * suppression (T75b : fichier retiré). Fichier illisible ou disque plein : étape « non créée », sans erreur.
 */
async function createThumbnail(
  { deps }: JobRun,
  media: Media,
  file: string,
  ffmpeg: string,
  durationMs: number | null | undefined,
): Promise<JobStep> {
  const { db, config, logger } = deps;
  const relative = newThumbnailPath();
  const output = resolveInStorage(config.storageDir, relative);
  try {
    await mkdir(path.dirname(output), { recursive: true });
    await makeThumbnail(ffmpeg, { file, kind: media.type, mimeType: media.mimeType, durationMs }, output);
    const updated = await db
      .update(mediaTable)
      .set({ thumbnailPath: relative })
      .where(and(mediaRow(media), isNull(mediaTable.thumbnailPath), isNull(mediaTable.deletingAt)))
      .returning({ id: mediaTable.id });
    if (updated.length === 0) await removeStoredFile(config.storageDir, relative);
    return step("thumbnail", THUMBNAIL_LABEL, "succeeded");
  } catch (error) {
    await removeStoredFile(config.storageDir, relative);
    const full = isDiskFull(error);
    if (!full && !(error instanceof MediaToolError)) throw error;
    const details = error instanceof MediaToolError ? ` ${logTail(error.details)}` : "";
    logger.warn(`Média ${media.id}\u00a0: vignette impossible (${logNamedError(error)}${details}).`);
    return step("thumbnail", full ? THUMBNAIL_NO_SPACE : `${THUMBNAIL_LABEL}\u00a0: non créée (fichier illisible)`, "skipped");
  }
}

/**
 * Médias partis sans vignette parce que le disque était plein (T73) : une tâche
 * refait la vignette, une seule fois par média (pas de boucle si le disque se
 * remplit de nouveau). Appelée quand la place est revenue (../storage-space.ts).
 */
export async function scheduleThumbnailRetries({ db }: Pick<WorkerDeps, "db">): Promise<void> {
  const tasks = sql`SELECT 1 FROM ${jobs} j
    WHERE j.type = 'upload_media' AND j.client_id = ${mediaTable.clientId} AND j.payload ->> 'mediaId' = ${mediaTable.id}`;
  // T100a : libellé cherché sous ses trois écritures (espace ordinaire, insécable ou fine insécable avant « : »).
  const noSpace = or(
    ...spaceSpellings(THUMBNAIL_NO_SPACE).map(
      (label) => sql`j.steps @> ${JSON.stringify([{ key: "thumbnail", label }])}::jsonb`,
    ),
  )!;
  const due = await db
    .select({ id: mediaTable.id, clientId: mediaTable.clientId })
    .from(mediaTable)
    .where(
      sql`${mediaTable.thumbnailPath} IS NULL AND ${mediaTable.xiboMediaId} IS NOT NULL AND ${mediaTable.deletingAt} IS NULL
        AND EXISTS (SELECT 1 FROM ${clients} cl WHERE cl.id = ${mediaTable.clientId} AND cl.active)
        AND EXISTS (${tasks} AND (${noSpace}))
        AND NOT EXISTS (${tasks} AND j.payload ->> ${THUMBNAIL_RETRY_KEY} = 'true')`,
    )
    .limit(100);
  if (due.length === 0) return;
  // Tâche déjà active sur ce média (suppression…) : refusée par l'index unique, revue au passage suivant.
  await db
    .insert(jobs)
    .values(
      due.map((m) => ({
        type: "upload_media" as const,
        clientId: m.clientId,
        createdByRole: "system" as const,
        payload: { mediaId: m.id, [THUMBNAIL_RETRY_KEY]: true },
      })),
    )
    .onConflictDoNothing();
}

/**
 * Supprime de Xibo les copies portant le nom de ce média, sauf `keep`.
 * Renvoie les identifiants qui n'ont pas pu être supprimés.
 */
async function removeOtherCopies(xibo: XiboClient, mediaId: string, keep: number): Promise<number[]> {
  const failed: number[] = [];
  for (const copy of await findInXibo(xibo, mediaId)) {
    if (copy.mediaId === keep) continue;
    try {
      await xibo.deleteMedia(copy.mediaId, { forceDelete: false });
    } catch (error) {
      if (!(error instanceof XiboNotFoundError)) failed.push(copy.mediaId);
    }
  }
  return failed;
}

export function createUploadMediaHandler(options: MediaHandlerOptions = {}): JobHandler {
  const getTools = options.tools ?? getMediaTools;

  return {
    // L'envoi cherche toujours le média dans Xibo (par son nom) avant
    // d'envoyer : on peut relancer sans risque de doublon.
    verifyUncertain: async () => "retry",

    async run(run) {
      const { deps, job } = run;
      const { db, xibo, config, logger } = deps;
      const media = await readMedia(run);
      const file = mediaFile(config.storageDir, media);
      const isVideo = media.type === "video";
      const labels = {
        thumbnail: THUMBNAIL_LABEL,
        optimize: "Optimisation de la vidéo (H.264, 1080p au plus)",
        upload: "Envoi vers la médiathèque des écrans",
      };
      const state: Record<StepKey, JobStep> = {
        thumbnail: step("thumbnail", labels.thumbnail, "pending"),
        optimize: step("optimize", labels.optimize, "pending"),
        upload: step("upload", labels.upload, "pending"),
      };
      const save = (current: StepKey | null) =>
        run.setSteps(
          (["thumbnail", ...(isVideo ? (["optimize"] as const) : []), "upload"] as StepKey[]).map((k) => state[k]),
          current,
        );

      if (media.xiboMediaId !== null) {
        // Déjà envoyé (tâche relancée) : rien à refaire, sauf retirer de Xibo
        // une copie laissée par une tentative précédente (au mieux).
        try {
          const left = await removeOtherCopies(xibo, media.id, media.xiboMediaId);
          if (left.length > 0) {
            logger.warn(`Média ${media.id}\u00a0: copie(s) en double encore dans Xibo (${logValue(left.join(", "))}), à supprimer à la main.`);
          }
        } catch (error) {
          logger.warn(`Média ${media.id}\u00a0: recherche des copies en double impossible (${logNamedError(error)}).`);
        }
        for (const k of Object.keys(state) as StepKey[]) state[k].status = "succeeded";
        if (job.payload[THUMBNAIL_RETRY_KEY] === true && !isThumbnailPath(media.thumbnailPath)) {
          // Seconde chance d'une vignette (T73) : le média est déjà en service, un raté n'est pas un échec.
          const { ffmpeg } = await getTools();
          state.thumbnail = ffmpeg
            ? await createThumbnail(run, media, file, ffmpeg, media.durationMs)
            : step("thumbnail", `${labels.thumbnail}\u00a0: non créée (${NO_FFMPEG_NOTE})`, "skipped");
        }
        await save(null);
        return { status: "succeeded" };
      }
      if (!(await stat(file).catch(() => null))?.isFile()) {
        throw new JobRefusedError("Le fichier de ce média est introuvable sur le serveur\u00a0: importez-le de nouveau.");
      }
      const tools = await getTools();
      // Délai maximal de la recompression et du contrôle de décodage.
      const toolTimeoutMs = options.recompressTimeoutMs ?? Math.max(60_000, config.jobLeaseMs - 120_000);
      // MOV (iPhone) : rangé comme MP4 à l'import, toujours converti ici.
      const quickTime = isVideo && isQuickTimeMovie(await readHead(file, SNIFF_BYTES));

      // Métadonnées (durée, dimensions) lues par ffprobe.
      let probe: MediaProbe | null = null;
      if (tools.ffprobe) {
        try {
          probe = await probeMedia(tools.ffprobe, file, inputTypeOf(media));
        } catch (error) {
          logger.warn(`Média ${media.id}\u00a0: lecture des métadonnées impossible (${logNamedError(error)}).`);
        }
      }

      // 1. Vignette (écrite uniquement ici, par le système).
      if (isThumbnailPath(media.thumbnailPath)) {
        state.thumbnail.status = "succeeded";
      } else if (!tools.ffmpeg) {
        state.thumbnail = step("thumbnail", `${labels.thumbnail}\u00a0: non créée (${NO_FFMPEG_NOTE})`, "skipped");
      } else {
        state.thumbnail.status = "running";
        await save("thumbnail");
        state.thumbnail = await createThumbnail(run, media, file, tools.ffmpeg, probe?.durationMs);
      }

      // 2. Vidéos : recompression si nécessaire (une seule fois : l'étape
      //    réussie est mémorisée dans le job), sinon contrôle du décodage.
      const alreadyOptimized = job.steps.some((s) => s.key === "optimize" && s.status === "succeeded");
      const canEncode = tools.ffmpeg !== null && tools.canEncodeH264;
      if (isVideo && alreadyOptimized) {
        state.optimize.status = "succeeded";
      } else if (isVideo && quickTime && !canEncode) {
        throw new JobRefusedError(MOV_NEEDS_CONVERSION);
      } else if (isVideo && tools.ffmpeg) {
        const ffmpeg = tools.ffmpeg;
        const needed = quickTime || probe === null || !isAlreadyOptimized(probe, await isFastStart(file));
        state.optimize.status = "running";
        await save("optimize");
        if (needed && canEncode) {
          const output = resolveInStorage(config.storageDir, newIncomingPath());
          try {
            await mkdir(path.dirname(output), { recursive: true });
            await run.withLeaseHeartbeat(() =>
              recompressVideo(ffmpeg, file, output, probe ?? { width: null, height: null }, toolTimeoutMs),
            );
            // Vidéo convertie plus courte que l'originale (plus de 5 %) : fichier coupé.
            const converted = tools.ffprobe ? await probeMedia(tools.ffprobe, output, "video") : null;
            if (converted && !durationsMatch(probe?.durationMs ?? null, converted.durationMs)) {
              throw new MediaToolError(
                "Durée de la vidéo convertie différente de l'originale.",
                `${probe?.durationMs} ms → ${converted.durationMs} ms`,
              );
            }
            await rename(output, file);
            if (converted) probe = converted;
          } catch (error) {
            await rm(output, { force: true }).catch(() => undefined);
            if (error instanceof MediaToolError) {
              logger.warn(`Média ${media.id}\u00a0: recompression en échec (${logNamedError(error)} ${logTail(error.details)}).`);
            }
            throw toolFailure(error, toolTimeoutMs);
          }
          const { size } = await stat(file);
          await db.update(mediaTable).set({ sizeBytes: size }).where(mediaRow(media));
          state.optimize.status = "succeeded";
        } else {
          // Pas de recompression (inutile, ou impossible sans encodeur
          // H.264) : la vidéo d'origine doit au moins se lire sans erreur.
          try {
            await run.withLeaseHeartbeat(() => checkDecodes(ffmpeg, file, "video", toolTimeoutMs));
          } catch (error) {
            if (error instanceof MediaToolError) {
              logger.warn(`Média ${media.id}\u00a0: vidéo illisible (${logNamedError(error)} ${logTail(error.details)}).`);
            }
            throw toolFailure(error, toolTimeoutMs);
          }
          state.optimize = needed
            ? step("optimize", `${labels.optimize}\u00a0: non faite (ffmpeg sans encodeur H.264 sur le serveur), fichier d'origine envoyé`, "skipped")
            : step("optimize", `${labels.optimize}\u00a0: inutile, la vidéo est déjà au bon format`, "skipped");
        }
        await save("upload");
      } else if (isVideo) {
        state.optimize = step("optimize", `${labels.optimize}\u00a0: non faite (${NO_FFMPEG_NOTE}), fichier d'origine envoyé`, "skipped");
      }

      if (probe) {
        await db
          .update(mediaTable)
          .set({
            durationMs: isVideo ? probe.durationMs : null,
            width: probe.width,
            height: probe.height,
          })
          .where(mediaRow(media));
      }

      // 3. Envoi vers Xibo, sans doublon (bail renouvelé pendant l'envoi).
      state.upload.status = "running";
      await save("upload");
      const name = xiboMediaName(media.id);
      const { xiboMediaId, uploadedNow } = await run.withLeaseHeartbeat(async () => {
        const existing = await findInXibo(xibo, media.id);
        if (existing.length > 0) {
          if (existing.length > 1) {
            logger.warn(`Média ${media.id}\u00a0: ${existing.length} copies dans Xibo (${logValue(existing.map((m) => m.mediaId).join(", "))}), la première est gardée.`);
          }
          return { xiboMediaId: existing[0]!.mediaId, uploadedNow: false };
        }
        const folder = await findOrCreateClientFolder(xibo, media.clientId);
        const format = formatForMime(media.mimeType)!;
        const uploaded = await xibo.uploadMedia({
          file: await openAsBlob(file, { type: format.mimeType }),
          fileName: `${name}.${format.extension}`,
          name,
          folderId: folder.id,
        });
        return { xiboMediaId: uploaded.mediaId, uploadedNow: true };
      });

      const written = await db
        .update(mediaTable)
        .set({ xiboMediaId })
        .where(and(mediaRow(media), isNull(mediaTable.xiboMediaId)))
        .returning({ id: mediaTable.id });
      if (written.length === 0) {
        const [row] = await db.select().from(mediaTable).where(mediaRow(media));
        if (!row) {
          // Le média a disparu pendant l'envoi : on ne laisse pas d'orphelin dans Xibo.
          await xibo.deleteMedia(xiboMediaId).catch(() => undefined);
          throw new JobRefusedError("Média supprimé pendant l'envoi.");
        }
        if (row.xiboMediaId !== null && row.xiboMediaId !== xiboMediaId) {
          // Un autre worker (bail expiré) a enregistré sa copie avant nous :
          // la nôtre est en trop, on la retire de Xibo.
          logger.warn(`Média ${media.id}\u00a0: déjà relié au média Xibo ${row.xiboMediaId}, copie ${logValue(xiboMediaId)} supprimée.`);
          try {
            await xibo.deleteMedia(xiboMediaId, { forceDelete: false });
          } catch (error) {
            if (!(error instanceof XiboNotFoundError)) {
              throw new JobRetryableError(
                `Copie en double du média dans Xibo (${xiboMediaId}) non supprimée\u00a0: nouvel essai prévu (${errorMessage(error)}).`,
              );
            }
          }
          if (!uploadedNow) logger.warn(`Média ${media.id}\u00a0: la copie ${logValue(xiboMediaId)} existait déjà dans Xibo.`);
        }
      }
      state.upload.status = "succeeded";
      await save(null);
      return { status: "succeeded" };
    },
  };
}

export const IN_USE_IN_XIBO =
  "Xibo indique que ce média est encore utilisé sur un écran\u00a0: l'équipe Tevee doit vérifier avant de le supprimer.";

/** Le média Xibo `id` existe-t-il encore ? (lecture rejouable, GET) */
async function presentInXibo(xibo: XiboClient, id: number): Promise<boolean> {
  const found = await xibo.listMedia({ mediaId: id });
  return found.some((m) => m.mediaId === id);
}

/**
 * Après un échec de la suppression dans Xibo : peut-on rendre le média de
 * nouveau utilisable ? Oui s'il n'a pas d'id Xibo, s'il est confirmé présent,
 * ou si rien n'a pu le supprimer (aucune réponse incertaine sur lui). Sinon on
 * relit Xibo ; dans le doute, non.
 */
async function canStopDeleting(
  xibo: XiboClient,
  linked: number | null,
  maybeGone: boolean,
  confirmedPresent: boolean,
): Promise<boolean> {
  if (linked === null || confirmedPresent || !maybeGone) return true;
  return (await presentInXibo(xibo, linked).catch(() => false)) === true;
}

export function createDeleteMediaHandler(): JobHandler {
  return {
    // Supprimer est sans risque à refaire (un média déjà absent est ignoré).
    verifyUncertain: async () => "retry",

    async run(run) {
      const { deps } = run;
      const { db, xibo, config } = deps;
      let media: Media;
      try {
        media = await readMedia(run);
      } catch (error) {
        if (!(error instanceof NotFoundError) || !isUuid(run.job.payload.mediaId)) throw error;
        // Déjà supprimé (tâche relancée après coup) : rien à faire. Mais un
        // média qui existe chez un autre client reste « introuvable » (échec).
        const [other] = await db
          .select({ id: mediaTable.id })
          .from(mediaTable)
          .where(eq(mediaTable.id, run.job.payload.mediaId));
        if (other) throw error;
        return { status: "succeeded" };
      }
      const steps = (xiboStatus: JobStep["status"], localStatus: JobStep["status"]) => [
        { key: "xibo", label: "Suppression de la médiathèque des écrans", status: xiboStatus },
        { key: "local", label: "Suppression des fichiers", status: localStatus },
      ];
      const setDeleting = (tx: Pick<typeof db, "update">, value: Date | null) =>
        tx.update(mediaTable).set({ deletingAt: value }).where(mediaRow(media));

      // 1. Sous verrou : contrôle d'usage et état « en cours de suppression ».
      //    Ensuite la garde refuse toute nouvelle utilisation du média.
      const usage = await db.transaction(async (tx) => {
        const [row] = await tx.select().from(mediaTable).where(mediaRow(media)).for("update");
        if (!row) return null;
        const found = await findMediaUsage(tx, run.access, media.id);
        if (found.length > 0) await setDeleting(tx, null);
        else if (row.deletingAt === null) await setDeleting(tx, deps.now());
        return found;
      });
      if (usage === null) return { status: "succeeded" };
      if (usage.length > 0) {
        return {
          status: "failed",
          message: mediaInUseText(usage),
        };
      }

      // 2. Suppression dans Xibo : la version longue (T19a, vidéo répétée)
      //    et ses copies d'abord, puis les copies éventuelles du média (envoi
      //    à la réponse perdue), le média relié en dernier. Une version longue
      //    refusée par Xibo (encore utilisée) arrête tout : le média reste.
      //    Réponse incertaine (5xx, coupure, délai : Xibo a peut-être supprimé)
      //    → lecture rejouable : disparu = supprimé, on continue ; encore là =
      //    échec, l'état est levé et le média reste utilisable ; lecture
      //    impossible = on ne sait pas, l'état « en cours de suppression » est
      //    gardé (sinon le média pourrait revenir sur un écran alors que son id
      //    Xibo n'existe plus). L'état n'est levé que si le média relié est
      //    sûrement encore dans Xibo.
      await run.setSteps(steps("running", "pending"), "xibo");
      const linked = media.xiboMediaId;
      // Une tentative précédente n'a pas pu trancher (ou le worker s'est arrêté) :
      // le média relié a peut-être déjà été supprimé de Xibo.
      let linkedMaybeGone = run.job.resultUncertain;
      let linkedConfirmedPresent = false;
      let undecided = false;
      // Identifiants Xibo supprimés (ou déjà absents) pendant cette étape.
      const gone = new Set<number>();
      try {
        // Une seule lecture : le filtre `media` de Xibo est partiel, le nom du
        // média ramène aussi celui de sa version longue (`…-boucle`).
        const loop = media.loopXiboMediaId;
        const named = await xibo.listMedia({ media: xiboMediaName(media.id) });
        const byName = (name: string) =>
          named.filter((m) => m.name === name).sort((a, b) => a.mediaId - b.mediaId).map((m) => m.mediaId);
        const loopCopies = byName(xiboLoopMediaName(media.id)).filter((id) => id !== loop);
        const loops = loop === null ? loopCopies : [...loopCopies, loop];
        const copies = byName(xiboMediaName(media.id)).filter((id) => id !== linked);
        const ids = [...loops, ...(linked === null ? copies : [...copies, linked])];
        for (const id of ids) {
          try {
            await xibo.deleteMedia(id, { forceDelete: false });
            gone.add(id);
            if (id === loop) await clearLoop(db, media, loop);
          } catch (error) {
            if (error instanceof XiboNotFoundError) {
              gone.add(id);
              if (id === loop) await clearLoop(db, media, loop);
              continue;
            }
            if (error instanceof XiboValidationError) {
              // Xibo refuse : le média est encore utilisé chez lui, donc présent.
              if (id === linked) linkedConfirmedPresent = true;
              throw new JobRefusedError(IN_USE_IN_XIBO);
            }
            if (!(error instanceof XiboError && error.resultatIncertain)) throw error;
            if (id === linked) linkedMaybeGone = true;
            const present = await presentInXibo(xibo, id).catch(() => null);
            if (present === null) {
              undecided = true;
              throw error;
            }
            if (!present) {
              // Xibo l'a bien supprimé : réponse perdue.
              gone.add(id);
              if (id === loop) await clearLoop(db, media, loop);
              continue;
            }
            if (id === linked) linkedConfirmedPresent = true;
            throw new JobRetryableError(
              `Xibo n'a pas supprimé le média\u00a0: il est toujours dans la médiathèque des écrans (${error.status ? `Xibo en erreur, code ${error.status}` : "pas de réponse de Xibo"}).`,
            );
          }
        }
      } catch (error) {
        if (!undecided && (await canStopDeleting(xibo, linked, linkedMaybeGone, linkedConfirmedPresent))) {
          await setDeleting(db, null).catch(() => undefined);
          throw error;
        }
        // État gardé : la tentative suivante doit savoir que le doute demeure
        // (le runner mémorise `result_uncertain` d'après la dernière erreur).
        if (error instanceof JobRefusedError || (error instanceof XiboError && error.resultatIncertain)) throw error;
        throw new XiboUnavailableError(
          `${error instanceof Error ? error.message : String(error)} On ne sait pas encore si Xibo a déjà supprimé le média\u00a0: il reste « en cours de suppression ».`,
          { resultatIncertain: true },
        );
      }
      // T19a : version longue enregistrée par une publication entre la lecture du média et
      // l'état « en cours de suppression » → retirée aussi (jamais oubliée sans l'être de Xibo).
      const [late] = await db
        .select({ loop: mediaTable.loopXiboMediaId })
        .from(mediaTable)
        .where(mediaRow(media));
      if (late?.loop != null) {
        if (!gone.has(late.loop)) {
          try {
            await xibo.deleteMedia(late.loop, { forceDelete: false });
          } catch (error) {
            if (!(error instanceof XiboNotFoundError)) throw error;
          }
        }
        await clearLoop(db, media, late.loop);
      }
      // La base reflète Xibo avant la suppression de la ligne.
      await db.update(mediaTable).set({ xiboMediaId: null }).where(mediaRow(media));

      // 3. Sous verrou : dernier contrôle d'usage, puis suppression de la ligne.
      await run.setSteps(steps("succeeded", "running"), "local");
      // Relue sous verrou : une vignette a pu être enregistrée depuis la lecture du média (T75b).
      let thumbnailPath = media.thumbnailPath;
      try {
        await db.transaction(async (tx) => {
          const [row] = await tx.select({ thumbnailPath: mediaTable.thumbnailPath }).from(mediaTable).where(mediaRow(media)).for("update");
          if (!row) return;
          thumbnailPath = row.thumbnailPath;
          if ((await findMediaUsage(tx, run.access, media.id)).length > 0) throw new MediaUsedMeanwhileError();
          await tx.delete(mediaTable).where(mediaRow(media));
        });
      } catch (error) {
        if (error instanceof MediaUsedMeanwhileError || isForeignKeyViolation(error)) {
          throw new JobRefusedError(
            "Ce média vient d'être ajouté à un écran, une campagne ou une diffusion\u00a0: il n'a pas été supprimé de la base, mais il n'est plus dans la médiathèque des écrans. L'équipe Tevee doit vérifier.",
          );
        }
        throw error;
      }
      const relative = mediaFilePath(media);
      if (relative) await removeStoredFile(config.storageDir, relative);
      await removeStoredFile(config.storageDir, thumbnailPath);
      await run.setSteps(steps("succeeded", "succeeded"), null);
      return { status: "succeeded" };
    },
  };
}

/** T19a : la version longue n'est plus dans Xibo, la base l'oublie (seulement si elle n'a pas changé). */
async function clearLoop(db: JobRun["deps"]["db"], media: Media, loop: number): Promise<void> {
  await db
    .update(mediaTable)
    .set({ loopXiboMediaId: null })
    .where(and(mediaRow(media), eq(mediaTable.loopXiboMediaId, loop)));
}

/** Utilisation apparue malgré l'état « en cours de suppression » (ne devrait pas arriver). */
class MediaUsedMeanwhileError extends Error {}

/**
 * Suppression refusée par une clé étrangère, y compris enveloppée par Drizzle
 * (`DrizzleQueryError.cause`) : 23503 (foreign_key_violation) ou 23001
 * (restrict_violation, renvoyé pour `ON DELETE RESTRICT` — vérifié avec PGlite).
 */
export function isForeignKeyViolation(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  if ("code" in error && (error.code === "23503" || error.code === "23001")) return true;
  return "cause" in error && isForeignKeyViolation(error.cause, depth + 1);
}
