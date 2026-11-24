// Médiathèque vue par l'interface (T07b) : liste des médias du client avec
// l'état de chacun (envoi, prêt, échec, suppression), et relance d'un envoi.
// Tout passe par la garde (contexte de la session) : un autre client ne voit
// rien et obtient « introuvable ».
//
// Les messages d'erreur des tâches sont écrits pour l'équipe Tevee (ils
// peuvent citer Xibo, un code HTTP…). Le commerçant ne voit que les messages
// connus et compréhensibles ; tous les autres sont remplacés par un message
// générique. Le détail reste disponible pour l'équipe Tevee (`technical`).
import "server-only";
import { AccessDeniedError, ValidationError, type AccessContext, type Job, type Media } from "@/server/auth";
import { MOV_NEEDS_CONVERSION, SERVER_PROCESSING_ERROR } from "./formats";
import { assertMediaId, defaultMediaDeps, type MediaServiceDeps } from "./import";
import { lstat } from "node:fs/promises";
import { isThumbnailPath, resolveInStorage } from "@/server/storage";
import { mediaFilePath } from "./paths";

export type MediaState =
  /** Tâche d'envoi active (en attente, en cours, ou nouvel essai prévu). */
  | { kind: "uploading" }
  /** Dans la médiathèque des écrans. */
  | { kind: "ready" }
  /** Pas dans la médiathèque des écrans, sans tâche (ex. données de démonstration). */
  | { kind: "not_sent" }
  | { kind: "upload_failed"; message: string; technical: string | null }
  | { kind: "deleting" }
  | { kind: "delete_failed"; message: string; technical: string | null; blocked: boolean };

export interface LibraryItem {
  id: string;
  name: string;
  type: Media["type"];
  sizeBytes: number;
  durationMs: number | null;
  createdAt: Date;
  /**
   * Aperçu affiché : la vignette, sinon l'image d'origine (image dont le
   * fichier est bien là), sinon une icône.
   */
  preview: "thumbnail" | "original" | "none";
  state: MediaState;
}

export const UPLOAD_FAILED_GENERIC =
  "Le serveur des écrans n'a pas répondu correctement. Réessayez dans quelques minutes ; si cela continue, contactez l'équipe Tevee.";
export const DELETE_FAILED_GENERIC =
  "La suppression n'a pas pu se faire pour le moment. Réessayez dans quelques minutes ; si cela continue, contactez l'équipe Tevee.";
export const DELETE_NEEDS_TEVEE =
  "Ce média est peut-être encore affiché sur un écran : l'équipe Tevee doit vérifier avant de le supprimer.";
export const NOT_SENT_MESSAGE = "Ce média n'a pas encore été envoyé vers vos écrans.";

/**
 * Messages d'échec des tâches que le commerçant peut lire tels quels (pas de
 * jargon, pas de code). Comparaison exacte ou par début de phrase.
 */
const READABLE_EXACT = new Set([
  MOV_NEEDS_CONVERSION,
  SERVER_PROCESSING_ERROR,
  "Le fichier de ce média est introuvable sur le serveur : importez-le de nouveau.",
  "La vidéo n'a pas pu être convertie : le fichier semble abîmé. Importez-la de nouveau ou essayez un autre fichier.",
]);
const READABLE_PREFIXES = ["La vidéo est trop longue à préparer (", "Ce média est encore utilisé : "];

/** Message d'une tâche en échec, lisible par le commerçant. */
export function clientMessageForJob(job: Pick<Job, "type" | "error">): string {
  const error = job.error?.trim() ?? "";
  if (READABLE_EXACT.has(error) || READABLE_PREFIXES.some((p) => error.startsWith(p))) return error;
  if (job.type === "delete_media") {
    // Xibo refuse : le média est encore utilisé chez lui (voir IN_USE_IN_XIBO).
    if (error.startsWith("Xibo indique que ce média est encore utilisé")) return DELETE_NEEDS_TEVEE;
    return DELETE_FAILED_GENERIC;
  }
  return UPLOAD_FAILED_GENERIC;
}

const ACTIVE = new Set(["pending", "running", "waiting"]);
const MEDIA_JOB_TYPES = new Set(["upload_media", "delete_media"]);

/** Dernière tâche (envoi ou suppression) de chaque média, et tâche active éventuelle. */
function jobsByMedia(jobs: Job[]) {
  const latest = new Map<string, Job>();
  const active = new Map<string, Job>();
  // `jobs` est trié du plus récent au plus ancien.
  for (const job of jobs) {
    if (!MEDIA_JOB_TYPES.has(job.type)) continue;
    const mediaId = job.payload.mediaId;
    if (typeof mediaId !== "string") continue;
    if (!latest.has(mediaId)) latest.set(mediaId, job);
    if (ACTIVE.has(job.status) && !active.has(mediaId)) active.set(mediaId, job);
  }
  return { latest, active };
}

/** État d'un média d'après sa ligne et ses tâches. */
export function mediaState(media: Media, latest: Job | undefined, active: Job | undefined): MediaState {
  if (active?.type === "delete_media") return { kind: "deleting" };
  if (media.deletingAt !== null) {
    // État « en cours de suppression » sans tâche active : la tâche a échoué
    // sans pouvoir le lever (Xibo n'a pas répondu clairement).
    const failed = latest?.type === "delete_media" ? latest : undefined;
    return {
      kind: "delete_failed",
      message: failed ? clientMessageForJob(failed) : DELETE_FAILED_GENERIC,
      technical: failed?.error ?? null,
      blocked: true,
    };
  }
  if (active?.type === "upload_media") return { kind: "uploading" };
  if (latest?.type === "delete_media" && latest.status === "failed") {
    return { kind: "delete_failed", message: clientMessageForJob(latest), technical: latest.error, blocked: false };
  }
  if (media.xiboMediaId !== null) return { kind: "ready" };
  if (latest?.type === "upload_media" && latest.status === "failed") {
    return { kind: "upload_failed", message: clientMessageForJob(latest), technical: latest.error };
  }
  return { kind: "not_sent" };
}

async function previewOf(media: Media, storageDir: string): Promise<LibraryItem["preview"]> {
  if (isThumbnailPath(media.thumbnailPath)) return "thumbnail";
  if (media.type !== "image") return "none";
  const relative = mediaFilePath(media);
  if (!relative) return "none";
  try {
    const info = await lstat(resolveInStorage(storageDir, relative));
    return info.isFile() ? "original" : "none";
  } catch {
    return "none";
  }
}

/**
 * Médias du client du contexte (ou de tous les clients pour l'admin global),
 * les plus récents d'abord, filtrés par nom si `search` est donné.
 */
export async function listLibrary(
  ctx: AccessContext,
  options: { search?: string } = {},
  deps: Pick<MediaServiceDeps, "data" | "storageDir"> = defaultMediaDeps(),
): Promise<LibraryItem[]> {
  const [rows, uploads, deletions] = await Promise.all([
    deps.data.media.list(ctx, { search: options.search }),
    deps.data.jobs.list(ctx, { type: "upload_media" }),
    deps.data.jobs.list(ctx, { type: "delete_media" }),
  ]);
  const jobs = [...uploads, ...deletions].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const { latest, active } = jobsByMedia(jobs);
  return Promise.all(
    rows.map(async (media) => ({
      id: media.id,
      name: media.name,
      type: media.type,
      sizeBytes: media.sizeBytes,
      durationMs: media.durationMs,
      createdAt: media.createdAt,
      preview: await previewOf(media, deps.storageDir),
      state: mediaState(media, latest.get(media.id), active.get(media.id)),
    })),
  );
}

/**
 * État d'UN média (vérification répétée du dépôt de fichier, T08d) : lit
 * seulement ce média et ses tâches d'envoi/suppression, sans toucher aux
 * fichiers. Un média d'un autre client : « introuvable » (garde).
 */
export async function mediaStateById(
  ctx: AccessContext,
  mediaId: string,
  deps: Pick<MediaServiceDeps, "data"> = defaultMediaDeps(),
): Promise<{ media: Media; state: MediaState }> {
  assertMediaId(mediaId);
  const media = await deps.data.media.get(ctx, mediaId);
  // Les tâches d'un média sont toujours créées après lui.
  const jobs = (await deps.data.jobs.list(ctx, { createdSince: media.createdAt })).filter(
    (job) => job.payload.mediaId === media.id,
  );
  const { latest, active } = jobsByMedia(jobs);
  return { media, state: mediaState(media, latest.get(media.id), active.get(media.id)) };
}

/** Violation d'un index unique (code PostgreSQL 23505), y compris enveloppée par Drizzle. */
function isUniqueViolation(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  if ("code" in error && error.code === "23505") return true;
  return "cause" in error && isUniqueViolation(error.cause, depth + 1);
}

/**
 * Relance l'envoi d'un média vers les écrans (« Réessayer »). Un média d'un
 * autre client : « introuvable ». Déjà envoyé : rien à faire (renvoie null).
 * Une tâche d'envoi déjà active est réutilisée ; une suppression en cours est
 * refusée.
 */
export async function retryUpload(
  ctx: AccessContext,
  mediaId: string,
  deps: Pick<MediaServiceDeps, "data"> = defaultMediaDeps(),
): Promise<Job | null> {
  assertMediaId(mediaId);
  const media = await deps.data.media.get(ctx, mediaId);
  if (media.deletingAt !== null) throw new ValidationError("Ce média est en cours de suppression.");
  if (media.xiboMediaId !== null) return null;
  const findActive = async () =>
    (await deps.data.jobs.list(ctx, { activeOnly: true })).find(
      (job) => MEDIA_JOB_TYPES.has(job.type) && job.payload.mediaId === media.id,
    );
  const reuse = (job: Job) => {
    if (job.type === "upload_media") return job;
    throw new ValidationError("Ce média est en cours de suppression.");
  };
  const existing = await findActive();
  if (existing) return reuse(existing);
  try {
    return await deps.data.jobs.create(ctx, {
      type: "upload_media",
      clientId: media.clientId,
      payload: { mediaId: media.id },
    });
  } catch (error) {
    // Double clic : une autre tâche vient d'être créée pour ce média (index unique).
    const concurrent = isUniqueViolation(error) ? await findActive() : undefined;
    if (concurrent) return reuse(concurrent);
    throw error;
  }
}

export interface BlockedDeletion {
  id: string;
  name: string;
  clientId: string;
  deletingAt: Date;
  /** Message d'erreur de la dernière tâche de suppression (pour l'équipe Tevee). */
  lastError: string | null;
}

/**
 * Équipe Tevee : médias restés « en cours de suppression » sans tâche active
 * (la tâche a échoué sans savoir si Xibo avait déjà supprimé le média). À
 * vérifier dans Xibo avant de les débloquer (`unblockMedia`).
 */
export async function listBlockedDeletions(
  ctx: AccessContext,
  deps: Pick<MediaServiceDeps, "data"> = defaultMediaDeps(),
): Promise<BlockedDeletion[]> {
  if (ctx?.role !== "admin" || ctx.actingAsClientId !== undefined) {
    throw new AccessDeniedError("Quittez l'espace du client pour faire cette action.");
  }
  const [rows, deletions] = await Promise.all([
    deps.data.media.list(ctx),
    deps.data.jobs.list(ctx, { type: "delete_media" }),
  ]);
  const { latest, active } = jobsByMedia(deletions);
  return rows
    .filter((m) => m.deletingAt !== null && !active.has(m.id))
    .map((m) => ({
      id: m.id,
      name: m.name,
      clientId: m.clientId,
      deletingAt: m.deletingAt!,
      lastError: latest.get(m.id)?.error ?? null,
    }));
}

/**
 * Lève l'état « en cours de suppression » (bouton « Débloquer »). Réservé à
 * l'admin global par la garde (`unmarkDeleting`) ; refusé tant qu'une tâche de
 * suppression est active.
 */
export async function unblockMedia(
  ctx: AccessContext,
  mediaId: string,
  deps: Pick<MediaServiceDeps, "data"> = defaultMediaDeps(),
): Promise<void> {
  assertMediaId(mediaId);
  await deps.data.media.unmarkDeleting(ctx, mediaId);
}
