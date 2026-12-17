// « Modifier un écran » et « Publier » côté serveur (T08a), pour la page T08b.
// Toutes les fonctions passent par la garde (`src/server/auth/`) : un client
// ne voit et ne modifie que ses écrans ; un admin « dans l'espace » d'un
// client est limité à ce client. La publication elle-même est faite par le
// worker (tâche `publish`, src/worker/jobs/publish.ts).
import "server-only";
import {
  getDataAccess,
  type AccessContext,
  type DataAccess,
  type Job,
  type ScreenItem,
} from "@/server/auth";
import { countPendingChanges, publicationState, type PublicationState } from "./state";

export { countPendingChanges, publicationState, PUBLISH_STEPS, type PublicationState } from "./state";

export interface ScreenContentItem {
  id: string;
  mediaId: string;
  mediaName: string;
  mediaType: "image" | "video";
  /** Le média est envoyé à Xibo et n'est pas en cours de suppression. */
  mediaReady: boolean;
  position: number;
  durationSeconds: number | null;
  fromAt: Date | null;
  toAt: Date | null;
  /** Dernière écriture de l'élément. */
  updatedAt: Date;
  /** Dernière écriture de sa durée ou de sa période (pas d'un simple déplacement). */
  settingsUpdatedAt: Date;
}

export interface ScreenContent {
  screen: { id: string; name: string };
  items: ScreenContentItem[];
  /** « N modifications pas encore publiées ». */
  pendingChanges: number;
  publication: PublicationState;
}

/** Violation d'un index unique (code PostgreSQL 23505), y compris enveloppée par Drizzle. */
function isUniqueViolation(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 5) return false;
  if ("code" in error && error.code === "23505") return true;
  return "cause" in error && isUniqueViolation(error.cause, depth + 1);
}

/** État d'une publication ; « l'équipe Tevee est prévenue » seulement si l'e-mail de SON alerte est parti (T73, T75b). */
async function publicationOf(ctx: AccessContext, job: Job | undefined, data: DataAccess): Promise<PublicationState> {
  return publicationState(job, job?.status !== "failed" || (await data.alerts.jobAlertEmailed(ctx, job.id)));
}

/** Contenu d'un écran (liste ordonnée), modifications en attente et état de la dernière publication. */
export async function getScreenContent(
  ctx: AccessContext,
  screenId: string,
  data: DataAccess = getDataAccess(),
): Promise<ScreenContent> {
  const screen = await data.screens.get(ctx, screenId);
  const items = await data.screenItems.list(ctx, screen.id);
  // Seulement les médias de cet écran (pas toute la médiathèque du client).
  const mediaRows = new Map((await data.media.list(ctx, { ids: items.map((i) => i.mediaId) })).map((m) => [m.id, m]));
  const [latest] = await data.jobs.latestPerScreen(ctx, "publish", [screen.id]);
  return {
    screen: { id: screen.id, name: screen.name },
    items: items.map((item) => {
      const m = mediaRows.get(item.mediaId);
      return {
        id: item.id,
        mediaId: item.mediaId,
        mediaName: m?.name ?? "Média",
        mediaType: m?.type ?? "image",
        mediaReady: m !== undefined && m.xiboMediaId !== null && m.deletingAt === null,
        position: item.position,
        durationSeconds: item.durationSeconds,
        fromAt: item.fromAt,
        toAt: item.toAt,
        updatedAt: item.updatedAt,
        settingsUpdatedAt: item.settingsUpdatedAt,
      };
    }),
    pendingChanges: countPendingChanges(items, screen.publishedItems),
    publication: await publicationOf(ctx, latest, data),
  };
}

/** Nombre de modifications pas encore publiées sur cet écran. */
export async function getPendingChanges(
  ctx: AccessContext,
  screenId: string,
  data: DataAccess = getDataAccess(),
): Promise<number> {
  const screen = await data.screens.get(ctx, screenId);
  return countPendingChanges(await data.screenItems.list(ctx, screen.id), screen.publishedItems);
}

/** État de la dernière publication de l'écran (3 étapes). */
export async function getPublicationState(
  ctx: AccessContext,
  screenId: string,
  data: DataAccess = getDataAccess(),
): Promise<PublicationState> {
  const screen = await data.screens.get(ctx, screenId);
  const [latest] = await data.jobs.latestPerScreen(ctx, "publish", [screen.id]);
  return publicationOf(ctx, latest, data);
}

export interface ItemSettings {
  /** Secondes ; nul = automatique (durée de la vidéo, ou 10 s pour une image). */
  durationSeconds?: number | null;
  fromAt?: Date | null;
  toAt?: Date | null;
}

/** Ajoute un média à la fin de la liste de l'écran (pas encore publié). */
export async function addScreenItem(
  ctx: AccessContext,
  screenId: string,
  input: { mediaId: string } & ItemSettings,
  data: DataAccess = getDataAccess(),
): Promise<ScreenItem> {
  const items = await data.screenItems.list(ctx, screenId);
  const position = items.reduce((max, i) => Math.max(max, i.position + 1), 0);
  return data.screenItems.add(ctx, screenId, {
    mediaId: input.mediaId,
    position,
    durationSeconds: input.durationSeconds ?? null,
    fromAt: input.fromAt ?? null,
    toAt: input.toAt ?? null,
  });
}

/** Modifie la durée et/ou la période d'un élément (pas encore publié). */
export function updateScreenItem(
  ctx: AccessContext,
  itemId: string,
  patch: ItemSettings,
  data: DataAccess = getDataAccess(),
): Promise<ScreenItem> {
  const clean: ItemSettings = {};
  if (patch.durationSeconds !== undefined) clean.durationSeconds = patch.durationSeconds;
  if (patch.fromAt !== undefined) clean.fromAt = patch.fromAt;
  if (patch.toAt !== undefined) clean.toAt = patch.toAt;
  return data.screenItems.update(ctx, itemId, clean);
}

/** Retire un élément de l'écran (pas encore publié). */
export function removeScreenItem(ctx: AccessContext, itemId: string, data: DataAccess = getDataAccess()): Promise<void> {
  return data.screenItems.remove(ctx, itemId);
}

/** Nouvel ordre : liste COMPLÈTE des éléments de l'écran, sinon refus. */
export function reorderScreenItems(
  ctx: AccessContext,
  screenId: string,
  itemIds: readonly string[],
  data: DataAccess = getDataAccess(),
): Promise<ScreenItem[]> {
  return data.screenItems.reorder(ctx, screenId, itemIds);
}

export interface DiscardResult {
  /** Rien n'avait jamais été publié : la liste a été vidée. */
  neverPublished: boolean;
  /** Nombre d'éléments remis en place. */
  restored: number;
  /** Noms des médias publiés qui n'ont pas pu être remis (null : média supprimé de la médiathèque). */
  unavailable: (string | null)[];
}

/**
 * « Annuler » : remet la liste de l'écran exactement comme à la dernière
 * publication (vide si rien n'a jamais été publié), en une transaction, par
 * la garde. Les médias publiés devenus indisponibles ne sont pas remis
 * (listés dans `unavailable`).
 */
export async function discardScreenChanges(
  ctx: AccessContext,
  screenId: string,
  data: DataAccess = getDataAccess(),
): Promise<DiscardResult> {
  const { items, unavailable, neverPublished } = await data.screenItems.restorePublished(ctx, screenId);
  return {
    neverPublished,
    restored: items.length,
    unavailable: unavailable.map((u) => u.name),
  };
}

/**
 * « Publier sur l'écran ». Renvoie la tâche de publication (la même en cas de
 * double clic ; `created` faux). Refus lisibles (ValidationError) : écran pas
 * encore prêt, média pas prêt ou en cours de suppression.
 */
export async function requestPublish(
  ctx: AccessContext,
  screenId: string,
  data: DataAccess = getDataAccess(),
): Promise<{ job: Job; created: boolean }> {
  try {
    return await data.publications.request(ctx, screenId);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // Deux demandes simultanées : l'autre vient de créer la tâche, on la renvoie.
    return data.publications.request(ctx, screenId);
  }
}
