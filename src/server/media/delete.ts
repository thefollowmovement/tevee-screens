// Suppression d'un média (appelée par l'interface, T07b). Refusée tant que le
// média est utilisé (écran, campagne, diffusion express pas encore finie et
// retirée des écrans, T112), avec la liste
// lisible des endroits. Sinon le média passe « en cours de suppression »
// (`deleting_at` : la garde refuse alors toute nouvelle utilisation) et un job
// `delete_media` le supprime dans Xibo, puis supprime la ligne et les fichiers
// (média et vignette). Si Xibo échoue de façon certaine (ou si le média y est
// confirmé présent), le worker lève cet état ; si l'on ne sait pas, il le garde.
import "server-only";
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { formatDateTime } from "@/i18n/format";
import {
  THUMBNAIL_RETRY_KEY,
  ValidationError,
  type AccessContext,
  type Job,
  type Media,
  type MediaUsage,
} from "@/server/auth";
import { withRepeatedHourSeason } from "@/server/publish/period";
import { assertMediaId, defaultMediaDeps, type MediaServiceDeps } from "./import";

export const UPLOAD_IN_PROGRESS = translate("fr", "mediaError.stillUploading");

/**
 * Média encore utilisé : `usage` donne les endroits, structurés (sorte + nom
 * ou date, T16b2), traduits au moment de l'affichage par `describeUsage`.
 * `places` : les mêmes endroits en français (texte identique à T07b).
 */
export class MediaInUseError extends ValidationError {
  override name = "MediaInUseError";
  constructor(readonly usage: readonly MediaUsage[]) {
    super(mediaInUseText(usage));
  }

  /** Endroits en français (compatibilité, journaux) ; pour l'interface : `placesIn(langue)`. */
  get places(): string[] {
    return this.placesIn("fr");
  }

  /** Endroits dans la langue de la personne. */
  placesIn(locale: Locale): string[] {
    return this.usage.map((u) => describeUsageIn(locale, u));
  }
}

const parisDateTime = new Intl.DateTimeFormat("fr-FR", {
  timeZone: "Europe/Paris",
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** Libellé français d'un endroit d'utilisation (heures en heure de Paris). */
export function describeUsage(usage: MediaUsage): string {
  return describeUsageIn(DEFAULT_LOCALE, usage);
}

/**
 * Libellé d'un endroit d'utilisation, dans une langue : « l'écran « Vitrine » »,
 * “screen “Vitrine””. Heures de Paris, avec « (heure d'été) » ou « (heure
 * d'hiver) » pendant l'heure répétée d'octobre seulement (T46). Les noms saisis ne sont jamais traduits.
 */
export function describeUsageIn(locale: Locale, usage: MediaUsage): string {
  switch (usage.kind) {
    case "screen":
      return translate(locale, "mediaPlace.screen", { name: usage.name });
    case "campaign":
      return translate(locale, "mediaPlace.campaign", { name: usage.name });
    case "express": {
      const start = usage.startsAt;
      const text = locale === "fr" ? parisDateTime.format(start) : formatDateTime(locale, start);
      const date = withRepeatedHourSeason(text, start, locale);
      return translate(locale, expressPlaceKey(usage.status), { date });
    }
  }
}

/**
 * Libellé d'une diffusion express qui bloque encore la suppression : en cours
 * ou à venir (sans précision) ; « en échec » (jamais lancée, T161) ;
 * « terminée » ; « arrêtée » (annulée, T211). Les trois dernières ne bloquent
 * que tant qu'elles ne sont pas retirées des écrans (T112).
 */
function expressPlaceKey(status: string) {
  if (status === "failed") return "mediaPlace.expressFailed" as const;
  if (status === "ended") return "mediaPlace.expressEnded" as const;
  if (status === "cancelled") return "mediaPlace.expressCancelled" as const;
  return "mediaPlace.express" as const;
}

/**
 * Fin actuelle du refus français, après la liste des endroits. T161 : les
 * anciens refus enregistrés en base avec une autre fin sont montrés avec
 * celle-ci (`library.ts`, `FORMER_STILL_USED_ENDINGS`).
 */
export const MEDIA_IN_USE_ENDING =
  ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans.";

/**
 * Début du refus français « média encore utilisé », reconnu par `library.ts`
 * (anciens refus enregistrés en base, autre langue) : ne pas le changer.
 */
export const STILL_USED_PREFIX = "Ce média est encore utilisé\u00a0: ";

/**
 * Refus français avec la liste des endroits (erreur et tâche `delete_media` en
 * échec), qui commence par `STILL_USED_PREFIX`. Une diffusion express ne
 * bloque que tant qu'elle n'est pas finie et retirée des écrans (T112, décision de Mehdi du
 * 2026-12-25, `findMediaUsage`) : on ne conseille pas de l'en retirer, mais
 * d'attendre (T39). Une campagne terminée bloque toujours, mais on peut la
 * modifier ou la supprimer (T40).
 */
export function mediaInUseText(usage: readonly MediaUsage[]): string {
  return `${STILL_USED_PREFIX}${usage.map(describeUsage).join(", ")}${MEDIA_IN_USE_ENDING}`;
}

/** Violation d'un index unique (code PostgreSQL 23505), y compris enveloppée par Drizzle. */
function isUniqueViolation(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  if ("code" in error && error.code === "23505") return true;
  return "cause" in error && isUniqueViolation(error.cause, depth + 1);
}

const MEDIA_JOB_TYPES = ["upload_media", "delete_media"] as const;

async function activeMediaJob(ctx: AccessContext, deps: MediaServiceDeps, mediaId: string) {
  const active = await deps.data.jobs.list(ctx, { activeOnly: true });
  return active.find(
    (job) => (MEDIA_JOB_TYPES as readonly string[]).includes(job.type) && job.payload.mediaId === mediaId,
  );
}

/** Tâche qui ne refait que la vignette d'un média déjà envoyé : `requestDeletion` la retire (T75b). */
const onlyThumbnail = (job: Job, media: Pick<Media, "xiboMediaId">) =>
  job.type === "upload_media" && job.payload[THUMBNAIL_RETRY_KEY] === true && media.xiboMediaId !== null;

function reuseOrRefuse(job: Job): Job {
  if (job.type === "delete_media") return job;
  throw new ValidationError({ key: "mediaError.stillUploading" });
}

/**
 * Demande la suppression d'un média. Renvoie le job (une demande déjà en
 * cours est réutilisée). Un média d'un autre client : « introuvable ».
 */
export async function deleteMedia(
  ctx: AccessContext,
  mediaId: string,
  deps: MediaServiceDeps = defaultMediaDeps(),
): Promise<Job> {
  assertMediaId(mediaId);
  const media = await deps.data.media.get(ctx, mediaId);
  const existing = await activeMediaJob(ctx, deps, media.id);
  if (existing && !onlyThumbnail(existing, media)) return reuseOrRefuse(existing);

  // Contrôle d'usage, passage « en cours de suppression » et création de la
  // tâche dans une seule transaction : en cas d'échec, rien n'est écrit (pas
  // d'état à lever, ce qu'un client n'a d'ailleurs pas le droit de faire).
  let request: Awaited<ReturnType<typeof deps.data.media.requestDeletion>>;
  try {
    request = await deps.data.media.requestDeletion(ctx, media.id);
  } catch (error) {
    // Une autre tâche sur ce média vient d'être créée en même temps.
    const concurrent = isUniqueViolation(error) ? await activeMediaJob(ctx, deps, media.id) : undefined;
    if (!concurrent) throw error;
    if (!onlyThumbnail(concurrent, media)) return reuseOrRefuse(concurrent);
    // Tâche de vignette créée juste à cet instant (une seule par média) : un second essai la retire.
    request = await deps.data.media.requestDeletion(ctx, media.id);
  }
  if (request.usage.length > 0 || !request.job) throw new MediaInUseError(request.usage);
  return request.job;
}
