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
import { endsWithText, startsWithText, TextMap, translate, translateRef, type Locale, type MessageKey } from "@/i18n";
import { AccessDeniedError, ValidationError, type AccessContext, type Job, type Media } from "@/server/auth";
import { MEDIA_IN_USE_ENDING } from "./delete";
import { MOV_NEEDS_CONVERSION, SERVER_FULL_VIDEO, SERVER_PROCESSING_ERROR } from "./formats";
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

export const UPLOAD_FAILED_GENERIC = translate("fr", "mediaError.uploadFailedGeneric");
export const DELETE_FAILED_GENERIC = translate("fr", "mediaError.deleteFailedGeneric");
export const DELETE_NEEDS_TEVEE = translate("fr", "mediaError.deleteNeedsTevee");
export const NOT_SENT_MESSAGE = translate("fr", "mediaError.notSent");

/**
 * Messages du serveur sur les médias que le commerçant peut lire (T16b1) : le
 * texte français enregistré (tâche, refus) est retrouvé par sa clé pour être
 * montré dans la langue de la personne. Les constantes françaises ci-dessus
 * et dans `formats.ts` / `import.ts` / `http.ts` sont fabriquées à partir de
 * ces mêmes clés : l'égalité est garantie par construction.
 *
 * T100a : toutes ces reconnaissances (tables, débuts de phrase) ignorent la
 * sorte d'espace (ordinaire, insécable, fine insécable) : un texte déjà en base
 * avec une espace ordinaire avant « : » est reconnu comme le même texte écrit
 * avec une espace insécable, et inversement.
 */
const MEDIA_MESSAGE_KEYS = [
  "mediaError.formatNotSupported",
  "mediaError.emptyFile",
  "mediaError.imageTooLarge",
  "mediaError.videoTooLarge",
  "mediaError.animatedImage",
  "mediaError.videoDimensions",
  "mediaError.movNeedsConversion",
  "mediaError.processing",
  "mediaError.unreadable",
  "mediaError.tooManyPixels",
  "mediaError.invalidFile",
  "mediaError.noFile",
  "mediaError.tooLargeAny",
  "mediaError.serverError",
  "mediaError.serverFull",
  "mediaError.serverFullVideo",
  "mediaError.notSameOrigin",
  "mediaError.interrupted",
  "mediaError.notSignedIn",
  "mediaError.uploadFailedGeneric",
  "mediaError.deleteFailedGeneric",
  "mediaError.deleteNeedsTevee",
  "mediaError.notSent",
  "mediaError.fileMissing",
  "mediaError.videoBroken",
  "mediaError.beingDeleted",
  "mediaError.stillUploading",
  "mediaError.usedElsewhere",
  "error.otherTab",
] as const satisfies readonly MessageKey[];
const MEDIA_MESSAGE_BY_FRENCH = new TextMap<MessageKey>(MEDIA_MESSAGE_KEYS.map((key) => [translate("fr", key), key]));

/**
 * T39 : anciens textes français encore enregistrés dans des tâches en échec
 * (`job.error`), gardés comme alias du texte actuel. Changer le texte d'une clé
 * enregistrée en base = ajouter ici l'ancien texte, mot pour mot.
 */
const FORMER_TEXTS = new TextMap<MessageKey>([
  [
    "Les vidéos MOV (iPhone) ne peuvent pas être converties sur le serveur pour le moment : exportez-la en MP4, puis réessayez.",
    "mediaError.movNeedsConversion",
  ],
]);

/** Début du refus « média encore utilisé » (`mediaInUseText`, src/server/media/delete.ts). */
const STILL_USED_PREFIX = "Ce média est encore utilisé\u00a0: ";

/**
 * Messages lisibles dont la suite varie (durée, liste d'endroits en français),
 * reconnus par leur début → même sens sans le détail, pour une autre langue.
 */
const READABLE_PREFIXES = [
  ["La vidéo est trop longue à préparer (", "mediaError.videoTooLong"],
  [STILL_USED_PREFIX, "mediaError.stillUsed"],
] as const satisfies readonly (readonly [string, MessageKey])[];

/**
 * T161 : fins des anciens refus « Ce média est encore utilisé : <endroits>… »
 * enregistrés en base (tâche `delete_media` en échec), mot pour mot. Elles
 * disaient qu'un média d'une diffusion express ne peut jamais être supprimé,
 * ce qui n'est plus vrai depuis T112 (décision de Mehdi du 2026-12-25) : elles
 * sont montrées avec la fin actuelle (`MEDIA_IN_USE_ENDING`), la liste des
 * endroits restant telle qu'elle a été écrite. La fin d'avant T39 (« Retirez-le
 * d'abord de ces endroits. ») reste vraie : inchangée.
 */
const FORMER_STILL_USED_ENDINGS = [
  // T39 (avant T40), écrite alors avec une espace ordinaire avant « ; » (reconnue à la sorte d'espace près).
  ". Retirez-le d'abord des écrans et des campagnes\u00a0; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.",
  // T40 (avant T112).
  ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.",
];

/**
 * Refus « média encore utilisé » avec une ancienne fin : même début et mêmes
 * endroits, fin actuelle (à la sorte d'espace près, T100a). Tout autre texte :
 * inchangé.
 */
function withCurrentStillUsedEnding(text: string): string {
  if (!startsWithText(text, STILL_USED_PREFIX)) return text;
  const former = FORMER_STILL_USED_ENDINGS.find((ending) => endsWithText(text, ending));
  return former === undefined ? text : `${text.slice(0, text.length - former.length)}${MEDIA_IN_USE_ENDING}`;
}

/** Clé d'un message média français connu, ou undefined. */
export function knownMediaMessageKey(frenchText: string): MessageKey | undefined {
  return (
    MEDIA_MESSAGE_BY_FRENCH.get(frenchText) ??
    FORMER_TEXTS.get(frenchText) ??
    READABLE_PREFIXES.find(([prefix]) => startsWithText(frenchText, prefix))?.[1]
  );
}

/**
 * Texte d'un message média dans la langue demandée. Français : inchangé (un
 * ancien refus lu en base passe d'abord par `clientMessageForJob`, T161).
 * Autre langue : message connu (même avec une durée ou une liste d'endroits,
 * T39) → traduit ; message inconnu → message générique du contexte
 * (`fallback` : échec d'envoi par défaut, échec de suppression pour une
 * suppression), jamais une phrase française.
 */
export function localizeMediaMessage(
  locale: Locale,
  frenchText: string,
  fallback: "mediaError.uploadFailedGeneric" | "mediaError.deleteFailedGeneric" = "mediaError.uploadFailedGeneric",
): string {
  if (locale === "fr") return frenchText;
  return translateRef(locale, { key: knownMediaMessageKey(frenchText) ?? fallback });
}

/**
 * Messages d'échec des tâches que le commerçant peut lire tels quels (pas de
 * jargon, pas de code). Comparaison exacte ou par début de phrase.
 */
const READABLE_EXACT = new TextMap<true>(
  [
    MOV_NEEDS_CONVERSION,
    SERVER_PROCESSING_ERROR,
    SERVER_FULL_VIDEO,
    translate("fr", "mediaError.fileMissing"),
    translate("fr", "mediaError.videoBroken"),
  ].map((text) => [text, true] as const),
);

/** Message d'une tâche en échec, lisible par le commerçant. */
export function clientMessageForJob(job: Pick<Job, "type" | "error">): string {
  const error = withCurrentStillUsedEnding(job.error?.trim() ?? "");
  if (READABLE_EXACT.has(error) || READABLE_PREFIXES.some(([prefix]) => startsWithText(error, prefix))) return error;
  // Tâche en échec avant T39 : texte actuel plutôt que l'ancien.
  const former = FORMER_TEXTS.get(error);
  if (former) return translateRef("fr", { key: former });
  if (job.type === "delete_media") {
    // Xibo refuse : le média est encore utilisé chez lui (voir IN_USE_IN_XIBO).
    if (startsWithText(error, "Xibo indique que ce média est encore utilisé")) return DELETE_NEEDS_TEVEE;
    return DELETE_FAILED_GENERIC;
  }
  return UPLOAD_FAILED_GENERIC;
}

const ACTIVE = new Set(["pending", "running", "waiting"]);
const MEDIA_JOB_TYPES = new Set(["upload_media", "delete_media"]);

/** Clé (client, média) : une tâche n'est associée qu'au média de SON client (T14i). */
const mediaJobKey = (clientId: string | null, mediaId: string) => JSON.stringify([clientId, mediaId]);

/**
 * Dernière tâche (envoi ou suppression) de chaque média, et tâche active
 * éventuelle, lues avec `latestOf(média)` / `activeOf(média)`. Une tâche dont le client n'est pas
 * celui du média (identifiant cité par un autre client, vu par l'équipe
 * Tevee qui lit tous les clients) n'est jamais associée au média (T14i).
 */
function jobsByMedia(jobs: Job[]) {
  const latest = new Map<string, Job>();
  const active = new Map<string, Job>();
  // `jobs` est trié du plus récent au plus ancien.
  for (const job of jobs) {
    if (!MEDIA_JOB_TYPES.has(job.type)) continue;
    const mediaId = job.payload.mediaId;
    if (typeof mediaId !== "string") continue;
    const key = mediaJobKey(job.clientId, mediaId);
    if (!latest.has(key)) latest.set(key, job);
    if (ACTIVE.has(job.status) && !active.has(key)) active.set(key, job);
  }
  const keyOf = (media: Pick<Media, "id" | "clientId">) => mediaJobKey(media.clientId, media.id);
  return {
    latestOf: (media: Pick<Media, "id" | "clientId">) => latest.get(keyOf(media)),
    activeOf: (media: Pick<Media, "id" | "clientId">) => active.get(keyOf(media)),
  };
}

/** Tâche de suppression en échec, puis débloquée par l'équipe Tevee (`unblockMedia`). */
function unblockedDeletion(job: Job): boolean {
  return typeof job.payload?.unblockedAt === "string";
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
  // Déjà envoyé : la tâche ne refait que sa vignette (T73), il reste utilisable.
  if (active?.type === "upload_media" && media.xiboMediaId === null) return { kind: "uploading" };
  // Suppression en échec, sauf si l'équipe Tevee a débloqué le média depuis
  // (T14h : tâche marquée par `unblockMedia`) : il redevient « Prêt ».
  if (latest?.type === "delete_media" && latest.status === "failed" && !unblockedDeletion(latest)) {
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
  const rows = await deps.data.media.list(ctx, { search: options.search });
  // T14g : seulement la dernière tâche et la tâche active de chaque média
  // listé (pas tout l'historique du client), via la garde.
  const jobs = await deps.data.jobs.latestMediaJobs(ctx, rows.map((media) => media.id));
  const { latestOf, activeOf } = jobsByMedia(jobs);
  return Promise.all(
    rows.map(async (media) => ({
      id: media.id,
      name: media.name,
      type: media.type,
      sizeBytes: media.sizeBytes,
      durationMs: media.durationMs,
      createdAt: media.createdAt,
      preview: await previewOf(media, deps.storageDir),
      state: mediaState(media, latestOf(media), activeOf(media)),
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
  // T14h : seulement la dernière tâche et la tâche active de ce média, via la garde.
  const { latestOf, activeOf } = jobsByMedia(await deps.data.jobs.latestMediaJobs(ctx, [media.id]));
  return { media, state: mediaState(media, latestOf(media), activeOf(media)) };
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
  if (media.deletingAt !== null) throw new ValidationError({ key: "mediaError.beingDeleted" });
  if (media.xiboMediaId !== null) return null;
  const findActive = async () =>
    (await deps.data.jobs.list(ctx, { activeOnly: true })).find(
      // Tâche du client du média seulement (T14i : l'équipe Tevee lit tous les clients).
      (job) => MEDIA_JOB_TYPES.has(job.type) && job.payload.mediaId === media.id && job.clientId === media.clientId,
    );
  const reuse = (job: Job) => {
    if (job.type === "upload_media") return job;
    throw new ValidationError({ key: "mediaError.beingDeleted" });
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
  // T14h : seulement les médias « en cours de suppression » (filtre fait par la
  // base) et, pour eux, la dernière tâche de suppression et celle qui est active.
  const rows = await deps.data.media.list(ctx, { deletingOnly: true });
  const deletions = await deps.data.jobs.latestMediaJobs(
    ctx,
    rows.map((m) => m.id),
    { type: "delete_media" },
  );
  // T14i : seulement les tâches du client du média (jamais celles d'un autre client).
  const { latestOf, activeOf } = jobsByMedia(deletions);
  return rows
    .filter((m) => m.deletingAt !== null && activeOf(m) === undefined)
    .map((m) => ({
      id: m.id,
      name: m.name,
      clientId: m.clientId,
      deletingAt: m.deletingAt!,
      lastError: latestOf(m)?.error ?? null,
    }));
}

/**
 * Lève l'état « en cours de suppression » (bouton « Débloquer ») et ferme les
 * alertes de ses suppressions en échec (T14i). Réservé à l'admin global par la
 * garde (`unmarkDeleting`) ; refusé tant qu'une tâche de suppression est
 * active. `now` : date du déblocage (maintenant par défaut ; fixée dans les tests).
 */
export async function unblockMedia(
  ctx: AccessContext,
  mediaId: string,
  deps: Pick<MediaServiceDeps, "data"> = defaultMediaDeps(),
  options: { now?: Date } = {},
): Promise<void> {
  assertMediaId(mediaId);
  await deps.data.media.unmarkDeleting(ctx, mediaId, options.now ?? new Date());
}
