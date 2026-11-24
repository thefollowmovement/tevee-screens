"use server";
// Actions de la page « Modifier un écran » (T08b). Elles ne parlent jamais à
// Xibo : elles modifient « ce qui passe sur cet écran » dans notre base, par
// la garde d'accès (`src/server/publish`), ou demandent une publication (tâche
// exécutée par le worker).
// - Session obligatoire ; admin hors espace → /admin.
// - Règle des actions faites dans un espace : refus si l'espace affiché
//   (`espaceClientId`) n'est plus celui de la session (autre onglet).
// - Les identifiants viennent du formulaire et sont vérifiés par la garde
//   (format, périmètre du client) : un écran, un élément ou un média d'un
//   autre client est « introuvable ».
// - Protection CSRF : vérification de l'origine par Next (actions serveur).
// - Un admin « dans l'espace » d'un client agit pour ce client ; le journal
//   d'audit (écrit par la garde) garde l'admin réel.
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { AccessDeniedError, getDataAccess, MEDIA_BEING_DELETED, NotFoundError, ValidationError } from "@/server/auth";
import { getCurrentSession, isSameSpace, OTHER_TAB_ERROR } from "@/server/auth/next";
import { mediaStateById } from "@/server/media/library";
import {
  addScreenItem,
  discardScreenChanges,
  removeScreenItem,
  reorderScreenItems,
  requestPublish,
  updateScreenItem,
  type ItemSettings,
} from "@/server/publish";
import { parseParisInput, toParisInputValue } from "@/server/publish/period";
import {
  ADDED,
  ALREADY_ADDED,
  DISCARDED,
  DISCARDED_NEVER_PUBLISHED,
  DROP_NOT_SENT,
  DROP_WAITING,
  DURATION_INVALID,
  MEDIA_NOT_READY,
  NOT_FOUND_MESSAGE,
  PUBLISH_ALREADY,
  PUBLISH_REQUESTED,
  REMOVED,
  SAVED,
  unavailableNote,
  type DropState,
  type EditorActionState,
} from "./editor-state";

/** Au-delà, la liste envoyée pour réordonner est refusée sans lecture. */
const MAX_REORDER_IDS = 1000;

async function spaceSession(formData: FormData) {
  const session = await getCurrentSession();
  if (!session) redirect("/connexion");
  if (!session.client) redirect("/admin");
  return { session, sameSpace: isSameSpace(session, formData) };
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

const error = (message: string): EditorActionState => ({ status: "error", message });
const ok = (message: string): EditorActionState => ({ status: "ok", message });

/** Erreurs prévues → message lisible ; les autres remontent (page d'erreur). */
function failure(cause: unknown): EditorActionState {
  if (cause instanceof NotFoundError) return error(NOT_FOUND_MESSAGE);
  if (cause instanceof ValidationError || cause instanceof AccessDeniedError) return error(cause.message);
  throw cause;
}

function revalidateScreen(screenId: string): void {
  revalidatePath(`/ecrans/${encodeURIComponent(screenId)}`);
  // « Mes écrans » affiche le nombre d'éléments de chaque écran.
  revalidatePath("/ecrans");
}

/** Ajouter un média prêt de la médiathèque à la fin de la liste de l'écran. */
export async function ajouterMedia(_prev: EditorActionState, formData: FormData): Promise<EditorActionState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return error(OTHER_TAB_ERROR);
  const screenId = text(formData, "screenId");
  try {
    const item = await getDataAccess().media.get(session.ctx, text(formData, "mediaId"));
    if (item.deletingAt !== null) return error(MEDIA_BEING_DELETED);
    if (item.xiboMediaId === null) return error(MEDIA_NOT_READY(item.name));
    await addScreenItem(session.ctx, screenId, { mediaId: item.id });
    revalidateScreen(screenId);
    return ok(ADDED(item.name));
  } catch (cause) {
    return failure(cause);
  }
}

/**
 * Dépôt d'un fichier sur la page (T08d) : le fichier est d'abord importé dans
 * la médiathèque par la même route que la médiathèque (`POST /api/medias`,
 * mêmes contrôles, même tâche d'envoi). La page appelle ensuite cette action
 * à intervalles réguliers : tant que le média part vers les écrans, elle
 * répond « en attente » ; dès qu'il est prêt, elle l'ajoute à la fin de la
 * liste de l'écran (même règle que « Ajouter » depuis la mini médiathèque).
 * Écran ou média d'un autre client : « introuvable » (garde), rien n'est ajouté.
 */
export async function ajouterMediaDepose(_prev: DropState, formData: FormData): Promise<DropState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return error(OTHER_TAB_ERROR);
  const screenId = text(formData, "screenId");
  const mediaId = text(formData, "mediaId");
  try {
    const data = getDataAccess();
    // L'écran doit être dans le périmètre du client, même pendant l'attente.
    await data.screenItems.list(session.ctx, screenId);
    const { media, state } = await mediaStateById(session.ctx, mediaId);
    switch (state.kind) {
      case "uploading":
        return { status: "idle", message: DROP_WAITING, waiting: true };
      case "ready":
        break;
      case "upload_failed":
        return error(state.message);
      case "deleting":
      case "delete_failed":
        return error(MEDIA_BEING_DELETED);
      default:
        return error(DROP_NOT_SENT);
    }
    // Rappel après « prêt » (réponse perdue, second onglet) : déjà dans la
    // liste → rien n'est rajouté (verrou sur l'écran dans la garde).
    const { added } = await data.screenItems.addOnce(session.ctx, screenId, media.id);
    if (!added) return ok(ALREADY_ADDED(media.name));
    revalidateScreen(screenId);
    return ok(ADDED(media.name));
  } catch (cause) {
    return failure(cause);
  }
}

/**
 * Durée et période d'un élément. Durée vide = automatique. Dates : heure de
 * Paris (voir `parseParisInput`) ; une date affichée et renvoyée telle quelle
 * n'est pas réécrite (l'heure répétée d'octobre garde l'instant enregistré).
 */
export async function modifierElement(_prev: EditorActionState, formData: FormData): Promise<EditorActionState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return error(OTHER_TAB_ERROR);
  try {
    const item = await getDataAccess().screenItems.get(session.ctx, text(formData, "itemId"));
    const patch: ItemSettings = {};

    const rawDuration = text(formData, "duree").trim();
    if (rawDuration === "") patch.durationSeconds = null;
    else if (/^\d{1,9}$/.test(rawDuration)) patch.durationSeconds = Number(rawDuration);
    else return error(DURATION_INVALID);

    for (const [field, key, label] of [
      ["debut", "fromAt", "début"],
      ["fin", "toAt", "fin"],
    ] as const) {
      const raw = text(formData, field).trim();
      // Secondes « :00 » envoyées par certains navigateurs : même minute.
      const minute = /^.{16}:00$/.test(raw) ? raw.slice(0, 16) : raw;
      if (minute === toParisInputValue(item[key])) continue;
      const parsed = parseParisInput(raw, label);
      if (!parsed.ok) return error(parsed.message);
      patch[key] = parsed.date;
    }

    await updateScreenItem(session.ctx, item.id, patch);
    revalidateScreen(item.screenId);
    return ok(SAVED);
  } catch (cause) {
    return failure(cause);
  }
}

/** Retirer un élément de la liste de l'écran (pas encore publié). */
export async function retirerElement(_prev: EditorActionState, formData: FormData): Promise<EditorActionState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return error(OTHER_TAB_ERROR);
  try {
    const data = getDataAccess();
    const item = await data.screenItems.get(session.ctx, text(formData, "itemId"));
    const { name } = await data.media.get(session.ctx, item.mediaId);
    await removeScreenItem(session.ctx, item.id);
    revalidateScreen(item.screenId);
    return ok(REMOVED(name));
  } catch (cause) {
    return failure(cause);
  }
}

/** Nouvel ordre : la liste COMPLÈTE des éléments (`itemIds`, dans l'ordre voulu). */
export async function reordonnerElements(_prev: EditorActionState, formData: FormData): Promise<EditorActionState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return error(OTHER_TAB_ERROR);
  const screenId = text(formData, "screenId");
  const itemIds = formData.getAll("itemIds");
  if (itemIds.length > MAX_REORDER_IDS || itemIds.some((id) => typeof id !== "string")) {
    return error("Ordre invalide : rechargez la page puis recommencez.");
  }
  try {
    await reorderScreenItems(session.ctx, screenId, itemIds as string[]);
    revalidateScreen(screenId);
    return ok("Ordre enregistré.");
  } catch (cause) {
    return failure(cause);
  }
}

/** « Annuler » : la liste revient exactement à la dernière publication. */
export async function annulerModifications(_prev: EditorActionState, formData: FormData): Promise<EditorActionState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return error(OTHER_TAB_ERROR);
  const screenId = text(formData, "screenId");
  try {
    const result = await discardScreenChanges(session.ctx, screenId);
    revalidateScreen(screenId);
    const base = result.neverPublished ? DISCARDED_NEVER_PUBLISHED : DISCARDED;
    return ok(result.unavailable.length === 0 ? base : `${base} ${unavailableNote(result.unavailable)}`);
  } catch (cause) {
    return failure(cause);
  }
}

/** « Publier sur l'écran » : demande une publication (jamais de faux « c'est publié »). */
export async function publierEcran(_prev: EditorActionState, formData: FormData): Promise<EditorActionState> {
  const { session, sameSpace } = await spaceSession(formData);
  if (!sameSpace) return error(OTHER_TAB_ERROR);
  const screenId = text(formData, "screenId");
  try {
    const { created } = await requestPublish(session.ctx, screenId);
    revalidateScreen(screenId);
    return ok(created ? PUBLISH_REQUESTED : PUBLISH_ALREADY);
  } catch (cause) {
    return failure(cause);
  }
}
