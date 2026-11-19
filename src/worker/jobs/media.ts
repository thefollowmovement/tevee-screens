// Jobs de la médiathèque :
// - `upload_media` : vignette, métadonnées (ffprobe), recompression des
//   vidéos (ffmpeg), puis envoi dans le dossier Xibo du client ;
// - `delete_media` : suppression dans Xibo, puis en base, puis des fichiers.
//
// Idempotence : le média porte dans Xibo un nom stable (`tevee-media-<id>`).
// Avant tout envoi, on cherche ce nom dans Xibo : une réponse perdue
// (résultat incertain) ne crée jamais de doublon. Le média est relu VIA LA
// GARDE avec le contexte du client du job (payload non fiable) ; les écritures
// (identifiant Xibo, vignette, métadonnées) sont faites en accès système.
import { openAsBlob } from "node:fs";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { and, eq, isNull } from "drizzle-orm";
import { NotFoundError, type Media } from "@/server/auth";
import { media as mediaTable, type JobStep } from "@/server/db/schema";
import { describeUsage } from "@/server/media/delete";
import { formatForMime } from "@/server/media/formats";
import { mediaFilePath, newIncomingPath, newThumbnailPath, xiboMediaName } from "@/server/media/paths";
import {
  getMediaTools,
  makeThumbnail,
  MediaToolError,
  probeMedia,
  recompressVideo,
  type MediaProbe,
  type MediaTools,
} from "@/server/media/tools";
import { isThumbnailPath, isUuid, removeStoredFile, resolveInStorage } from "@/server/storage";
import {
  findOrCreateClientFolder,
  XiboNotFoundError,
  XiboValidationError,
  type XiboClient,
} from "@/server/xibo";
import { errorMessage } from "../deps";
import { JobRefusedError, type JobHandler, type JobRun } from "./runner";

export interface MediaHandlerOptions {
  /** Outils ffmpeg/ffprobe (injectés dans les tests pour simuler leur absence). */
  tools?: () => Promise<MediaTools>;
  /** Délai maximal de la recompression (défaut : bail du job moins 2 min, 1 min au moins). */
  recompressTimeoutMs?: number;
}

export const NO_FFMPEG_NOTE = "ffmpeg absent sur le serveur";
export const VIDEO_UNREADABLE =
  "La vidéo n'a pas pu être convertie : le fichier semble abîmé. Importez-la de nouveau ou essayez un autre fichier.";

type StepKey = "thumbnail" | "optimize" | "upload";

function step(key: StepKey, label: string, status: JobStep["status"]): JobStep {
  return { key, label, status };
}

/** Relit le média du job via la garde, limité au client du job. */
async function readMedia(run: JobRun): Promise<Media> {
  const mediaId = run.job.payload.mediaId;
  if (!isUuid(mediaId)) throw new JobRefusedError("Tâche invalide : média non précisé.");
  const media = await run.data.media.get(run.access, mediaId);
  if (media.clientId !== run.job.clientId) throw new JobRefusedError("Média introuvable.");
  return media;
}

function mediaFile(storageDir: string, media: Media): string {
  const relative = mediaFilePath(media);
  if (!relative) throw new JobRefusedError("Média invalide : format inconnu.");
  return resolveInStorage(storageDir, relative);
}

/** Médias Xibo portant le nom stable de ce média (le filtre `media` de Xibo est partiel). */
async function findInXibo(xibo: XiboClient, mediaId: string) {
  const name = xiboMediaName(mediaId);
  const found = await xibo.listMedia({ media: name });
  return found.filter((m) => m.name === name).sort((a, b) => a.mediaId - b.mediaId);
}

/** Écriture système sur la ligne du média, limitée au client du job. */
function mediaRow(media: Media) {
  return and(eq(mediaTable.id, media.id), eq(mediaTable.clientId, media.clientId));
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
        thumbnail: "Vignette",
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
        // Déjà envoyé (tâche relancée) : rien à refaire.
        for (const k of Object.keys(state) as StepKey[]) state[k].status = "succeeded";
        await save(null);
        return { status: "succeeded" };
      }
      if (!(await stat(file).catch(() => null))?.isFile()) {
        throw new JobRefusedError("Le fichier de ce média est introuvable sur le serveur : importez-le de nouveau.");
      }
      const tools = await getTools();

      // Métadonnées (durée, dimensions) lues par ffprobe.
      let probe: MediaProbe | null = null;
      if (tools.ffprobe) {
        try {
          probe = await probeMedia(tools.ffprobe, file);
        } catch (error) {
          logger.warn(`Média ${media.id} : lecture des métadonnées impossible (${errorMessage(error)}).`);
        }
      }

      // 1. Vignette (écrite uniquement ici, par le système).
      if (isThumbnailPath(media.thumbnailPath)) {
        state.thumbnail.status = "succeeded";
      } else if (!tools.ffmpeg) {
        state.thumbnail = step("thumbnail", `${labels.thumbnail} : non créée (${NO_FFMPEG_NOTE})`, "skipped");
      } else {
        state.thumbnail.status = "running";
        await save("thumbnail");
        const relative = newThumbnailPath();
        const output = resolveInStorage(config.storageDir, relative);
        await mkdir(path.dirname(output), { recursive: true });
        try {
          await makeThumbnail(tools.ffmpeg, { file, kind: media.type, durationMs: probe?.durationMs }, output);
          const updated = await db
            .update(mediaTable)
            .set({ thumbnailPath: relative })
            .where(and(mediaRow(media), isNull(mediaTable.thumbnailPath)))
            .returning({ id: mediaTable.id });
          if (updated.length === 0) await removeStoredFile(config.storageDir, relative);
          state.thumbnail.status = "succeeded";
        } catch (error) {
          await removeStoredFile(config.storageDir, relative);
          if (!(error instanceof MediaToolError)) throw error;
          logger.warn(`Média ${media.id} : vignette impossible (${errorMessage(error)} ${error.details}).`);
          state.thumbnail = step("thumbnail", `${labels.thumbnail} : non créée (fichier illisible)`, "skipped");
        }
      }

      // 2. Recompression des vidéos (une seule fois : l'étape réussie est mémorisée dans le job).
      const alreadyOptimized = job.steps.some((s) => s.key === "optimize" && s.status === "succeeded");
      if (isVideo && alreadyOptimized) {
        state.optimize.status = "succeeded";
      } else if (isVideo && (!tools.ffmpeg || !tools.canEncodeH264)) {
        const why = tools.ffmpeg ? "ffmpeg sans encodeur H.264 sur le serveur" : NO_FFMPEG_NOTE;
        state.optimize = step("optimize", `${labels.optimize} : non faite (${why}), fichier d'origine envoyé`, "skipped");
      } else if (isVideo && tools.ffmpeg) {
        state.optimize.status = "running";
        await save("optimize");
        const timeoutMs = options.recompressTimeoutMs ?? Math.max(60_000, config.jobLeaseMs - 120_000);
        const output = resolveInStorage(config.storageDir, newIncomingPath());
        await mkdir(path.dirname(output), { recursive: true });
        try {
          await recompressVideo(tools.ffmpeg, file, output, probe ?? { width: null, height: null }, timeoutMs);
          await rename(output, file);
        } catch (error) {
          await rm(output, { force: true }).catch(() => undefined);
          if (!(error instanceof MediaToolError)) throw error;
          logger.warn(`Média ${media.id} : recompression en échec (${errorMessage(error)} ${error.details}).`);
          throw new JobRefusedError(
            error.timedOut
              ? `La vidéo est trop longue à préparer (plus de ${Math.round(timeoutMs / 60_000)} min) : raccourcissez-la ou réduisez sa qualité, puis importez-la de nouveau.`
              : VIDEO_UNREADABLE,
          );
        }
        if (tools.ffprobe) probe = await probeMedia(tools.ffprobe, file).catch(() => probe);
        const { size } = await stat(file);
        await db.update(mediaTable).set({ sizeBytes: size }).where(mediaRow(media));
        state.optimize.status = "succeeded";
        await save("upload");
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

      // 3. Envoi vers Xibo, sans doublon.
      state.upload.status = "running";
      await save("upload");
      const name = xiboMediaName(media.id);
      const existing = await findInXibo(xibo, media.id);
      let xiboMediaId: number;
      if (existing.length > 0) {
        xiboMediaId = existing[0]!.mediaId;
        if (existing.length > 1) {
          logger.warn(`Média ${media.id} : ${existing.length} copies dans Xibo (${existing.map((m) => m.mediaId).join(", ")}), la première est gardée.`);
        }
      } else {
        const folder = await findOrCreateClientFolder(xibo, media.clientId);
        const format = formatForMime(media.mimeType)!;
        const uploaded = await xibo.uploadMedia({
          file: await openAsBlob(file, { type: format.mimeType }),
          fileName: `${name}.${format.extension}`,
          name,
          folderId: folder.id,
        });
        xiboMediaId = uploaded.mediaId;
      }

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
        if (row.xiboMediaId !== xiboMediaId) {
          logger.warn(`Média ${media.id} : déjà relié au média Xibo ${row.xiboMediaId}, ${xiboMediaId} ignoré.`);
        }
      }
      state.upload.status = "succeeded";
      await save(null);
      return { status: "succeeded" };
    },
  };
}

export const IN_USE_IN_XIBO =
  "Xibo indique que ce média est encore utilisé sur un écran : l'équipe Tevee doit vérifier avant de le supprimer.";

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

      // Utilisé entre la demande et maintenant ? On ne touche à rien.
      const usage = await run.data.media.usage(run.access, media.id);
      if (usage.length > 0) {
        return {
          status: "failed",
          message: `Ce média est encore utilisé : ${usage.map(describeUsage).join(", ")}. Retirez-le d'abord de ces endroits.`,
        };
      }

      await run.setSteps(steps("running", "pending"), "xibo");
      const ids = new Set<number>();
      if (media.xiboMediaId !== null) ids.add(media.xiboMediaId);
      // Copies éventuelles laissées par un envoi à la réponse perdue.
      for (const m of await findInXibo(xibo, media.id)) ids.add(m.mediaId);
      for (const id of ids) {
        try {
          await xibo.deleteMedia(id, { forceDelete: false });
        } catch (error) {
          if (error instanceof XiboNotFoundError) continue;
          if (error instanceof XiboValidationError) throw new JobRefusedError(IN_USE_IN_XIBO);
          throw error;
        }
      }
      // La base reflète Xibo avant la suppression de la ligne.
      await db.update(mediaTable).set({ xiboMediaId: null }).where(mediaRow(media));

      await run.setSteps(steps("succeeded", "running"), "local");
      try {
        await db.delete(mediaTable).where(mediaRow(media));
      } catch (error) {
        if (isForeignKeyViolation(error)) {
          throw new JobRefusedError(
            "Ce média vient d'être ajouté à un écran, une campagne ou une diffusion : il n'a pas été supprimé.",
          );
        }
        throw error;
      }
      const relative = mediaFilePath(media);
      if (relative) await removeStoredFile(config.storageDir, relative);
      await removeStoredFile(config.storageDir, media.thumbnailPath);
      await run.setSteps(steps("succeeded", "succeeded"), null);
      return { status: "succeeded" };
    },
  };
}

/** Violation de clé étrangère (code PostgreSQL 23503), y compris enveloppée par Drizzle. */
function isForeignKeyViolation(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  if ("code" in error && error.code === "23503") return true;
  return "cause" in error && isForeignKeyViolation(error.cause, depth + 1);
}
