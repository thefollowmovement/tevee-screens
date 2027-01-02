// Données de la page « Diffusion express » (T10b1, affichées par T10b2), lues
// par la garde : un client ne voit que ses diffusions, ses visuels et ses
// écrans. Rien n'est écrit ici (création / annulation : `./service.ts`).
import "server-only";
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { getDataAccess, isExpressCancellable, type AccessContext } from "@/server/auth";
import {
  expressDisplayStatus,
  expressLiveWarning,
  formatExpressMoment,
  formatExpressUntil,
  type ExpressDisplayStatus,
} from "./display";
import { listExpressBroadcasts, type ExpressListItem, type ServiceOptions } from "./service";

/** Visuel supprimé (T112 : permis une fois toutes ses diffusions finies et retirées des écrans). */
export const MEDIA_GONE = translate("fr", "express.mediaGone");

/** Médias encore présents des diffusions (sans doublon ; un média supprimé, vide, est ignoré, T112). */
function mediaIdsOf(rows: readonly { mediaId: string | null }[]): string[] {
  return [...new Set(rows.flatMap((r) => (r.mediaId === null ? [] : [r.mediaId])))];
}

export interface ExpressView {
  id: string;
  /** Vide : visuel supprimé après la fin de la diffusion (T112) ; `mediaName` dit alors « Visuel supprimé ». */
  mediaId: string | null;
  mediaName: string;
  /**
   * Noms des écrans de la diffusion visibles par le client (ordre
   * alphabétique) : ceux qu'elle vise encore ; une diffusion remplacée partout
   * garde les écrans où elle passait.
   */
  screenNames: string[];
  /**
   * Compte gérant (T15c2) : écrans de la diffusion dans d'autres restaurants
   * (comptés, jamais nommés) ; 0 pour tout autre compte.
   */
  otherScreenCount: number;
  status: ExpressDisplayStatus;
  /** « En cours », « En préparation », « Mise à jour », « Peut-être en cours », « Terminée », « Annulée », « Remplacée », « Arrêt en cours », « N'a pas pu être lancée ». */
  statusLabel: string;
  /** Explication d'un échec, sans jargon (sinon `null`). */
  message: string | null;
  /** « En cours » dont la dernière mise à jour a échoué (T10b2a, reprise T10b1b), sinon `null`. */
  warning: string | null;
  startsAt: Date;
  endsAt: Date;
  /** Début en heure de Paris : « 14:05 », « hier 23:10 », « mardi 1er décembre 14:05 ». */
  startLabel: string;
  /** Fin en heure de Paris : « jusqu'à 18:30 », « jusqu'à demain 02:00 », « jusqu'au jeudi 3 décembre 18:30 ». */
  endLabel: string;
  /**
   * T182 : « Arrêt en cours » d'une diffusion remplacée qui reste à l'écran
   * jusqu'au démarrage de la nouvelle (même condition que le statut,
   * `expressDisplayStatus`) : le bouton devient « Arrêter maintenant ».
   */
  waitingReplacement: boolean;
  /** Dernière tâche de la diffusion en attente ou en cours (la page se recharge tant que c'est vrai). */
  syncing: boolean;
  /** Vrai seulement si l'annulation serait acceptée maintenant (même règle que la garde). */
  canCancel: boolean;
  /**
   * Gérant (T15c2) : la diffusion pourrait être arrêtée, mais elle passe aussi
   * dans d'autres restaurants : seul le responsable du compte peut l'arrêter.
   */
  stopReservedToOwner: boolean;
}

export interface ExpressOverview {
  current: ExpressView[];
  upcoming: ExpressView[];
  recent: ExpressView[];
}

/**
 * Diffusions du périmètre prêtes à afficher (en cours, à venir, 20 récentes).
 * `now` : horloge du serveur ; `locale` : langue des textes (français par défaut).
 */
export async function expressOverview(
  ctx: AccessContext,
  options: ServiceOptions & { locale?: Locale } = {},
): Promise<ExpressOverview> {
  const data = options.data ?? getDataAccess();
  const now = options.now ?? new Date();
  const locale = options.locale ?? DEFAULT_LOCALE;
  const mediaGone = translate(locale, "express.mediaGone");
  const list = await listExpressBroadcasts(ctx, { data, now });
  const all = [...list.current, ...list.upcoming, ...list.recent];
  const [screens, media, jobs, access] = await Promise.all([
    data.screens.list(ctx),
    data.media.list(ctx, { ids: mediaIdsOf(all) }),
    data.expressBroadcasts.latestSyncJobs(
      ctx,
      all.map((b) => b.id),
    ),
    data.expressBroadcasts.accessInfo(
      ctx,
      all.map((b) => b.id),
    ),
  ]);
  const screenName = new Map(screens.map((s) => [s.id, s.name]));
  const mediaName = new Map(media.map((m) => [m.id, m.name]));
  const view = (b: ExpressListItem): ExpressView => {
    const shown = expressDisplayStatus(b, jobs.get(b.id), now, locale);
    const cancellable = isExpressCancellable(b, now, jobs.get(b.id)?.status);
    const editable = access.get(b.id)?.editable ?? false;
    return {
      id: b.id,
      mediaId: b.mediaId,
      mediaName: (b.mediaId !== null ? mediaName.get(b.mediaId) : undefined) ?? mediaGone,
      screenNames: b.screenIds
        .map((id) => screenName.get(id))
        .filter((name): name is string => name !== undefined)
        .sort((x, y) => x.localeCompare(y, "fr")),
      otherScreenCount: access.get(b.id)?.otherScreenCount ?? 0,
      status: shown.status,
      statusLabel: shown.label,
      message: shown.message,
      waitingReplacement: shown.waitingReplacement === true,
      warning: expressLiveWarning(b, jobs.get(b.id), now, locale),
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      startLabel: formatExpressMoment(b.startsAt, now, locale),
      endLabel: formatExpressUntil(b.endsAt, now, locale),
      syncing: ["pending", "running", "waiting"].includes(jobs.get(b.id)?.status ?? ""),
      canCancel: cancellable && editable,
      stopReservedToOwner: cancellable && !editable,
    };
  };
  return { current: list.current.map(view), upcoming: list.upcoming.map(view), recent: list.recent.map(view) };
}

/** Diffusion en cours qu'un nouveau lancement remplacerait (T10b1b). */
export interface ExpressReplacementView {
  id: string;
  mediaName: string;
  /** Écrans repris à cette diffusion (identifiants, pour filtrer selon les cases cochées). */
  screenIds: string[];
  /** Écrans repris à cette diffusion (noms, ordre alphabétique). */
  screenNames: string[];
  /** Vrai si elle n'aurait plus aucun écran (elle s'arrêterait : « Remplacée »). */
  fullyReplaced: boolean;
}

/**
 * Lecture seule pour le récapitulatif (T10b2, « Remplacera la diffusion en
 * cours sur : … ») : diffusions en cours du client que lancer une diffusion
 * sur `screenIds` maintenant remplacerait, et sur quels écrans. Même règle
 * que la création (garde) ; jamais la diffusion ni l'écran d'un autre client.
 * `now` : horloge du serveur ; `clientId` : admin global seulement.
 */
export async function expressReplacementPreview(
  ctx: AccessContext,
  screenIds: readonly string[],
  options: ServiceOptions & { clientId?: string; locale?: Locale } = {},
): Promise<ExpressReplacementView[]> {
  const data = options.data ?? getDataAccess();
  const mediaGone = translate(options.locale ?? DEFAULT_LOCALE, "express.mediaGone");
  const now = options.now ?? new Date();
  const replacements = await data.expressBroadcasts.replacementsFor(ctx, screenIds, now, options.clientId);
  if (replacements.length === 0) return [];
  const [screens, media] = await Promise.all([
    data.screens.list(ctx),
    data.media.list(ctx, { ids: mediaIdsOf(replacements) }),
  ]);
  const screenName = new Map(screens.map((s) => [s.id, s.name]));
  const mediaName = new Map(media.map((m) => [m.id, m.name]));
  return replacements.map((r) => ({
    id: r.broadcastId,
    mediaName: (r.mediaId !== null ? mediaName.get(r.mediaId) : undefined) ?? mediaGone,
    screenIds: r.screenIds.filter((id) => screenName.has(id)),
    screenNames: r.screenIds
      .map((id) => screenName.get(id))
      .filter((name): name is string => name !== undefined)
      .sort((x, y) => x.localeCompare(y, "fr")),
    // Gérant (T15c2) : la diffusion continue si elle garde des écrans dans d'autres restaurants.
    fullyReplaced: r.remainingScreenIds.length === 0 && (r.remainingElsewhere ?? 0) === 0,
  }));
}
