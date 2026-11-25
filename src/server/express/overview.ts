// Données de la page « Diffusion express » (T10b1, affichées par T10b2), lues
// par la garde : un client ne voit que ses diffusions, ses visuels et ses
// écrans. Rien n'est écrit ici (création / annulation : `./service.ts`).
import "server-only";
import { getDataAccess, isExpressCancellable, type AccessContext } from "@/server/auth";
import { formatExpressMoment, formatExpressUntil, expressDisplayStatus, type ExpressDisplayStatus } from "./display";
import { listExpressBroadcasts, type ExpressListItem, type ServiceOptions } from "./service";

/** Visuel supprimé entre-temps (ne devrait pas arriver : un visuel utilisé ne se supprime pas). */
export const MEDIA_GONE = "Visuel supprimé";

export interface ExpressView {
  id: string;
  mediaId: string;
  mediaName: string;
  /** Noms des écrans de la diffusion visibles par le client (ordre alphabétique). */
  screenNames: string[];
  status: ExpressDisplayStatus;
  /** « En cours », « En préparation », « Terminée », « Annulée », « Arrêt en cours », « N'a pas pu être lancée ». */
  statusLabel: string;
  /** Explication d'un échec, sans jargon (sinon `null`). */
  message: string | null;
  startsAt: Date;
  endsAt: Date;
  /** Début en heure de Paris : « 14:05 », « hier 23:10 », « mardi 1er décembre 14:05 ». */
  startLabel: string;
  /** Fin en heure de Paris : « jusqu'à 18:30 », « jusqu'à demain 02:00 », « jusqu'au jeudi 3 décembre 18:30 ». */
  endLabel: string;
  /** Vrai seulement si l'annulation serait acceptée maintenant (même règle que la garde). */
  canCancel: boolean;
}

export interface ExpressOverview {
  current: ExpressView[];
  upcoming: ExpressView[];
  recent: ExpressView[];
}

/** Diffusions du périmètre prêtes à afficher (en cours, à venir, 20 récentes). `now` : horloge du serveur. */
export async function expressOverview(ctx: AccessContext, options: ServiceOptions = {}): Promise<ExpressOverview> {
  const data = options.data ?? getDataAccess();
  const now = options.now ?? new Date();
  const list = await listExpressBroadcasts(ctx, { data, now });
  const all = [...list.current, ...list.upcoming, ...list.recent];
  const [screens, media, jobs] = await Promise.all([
    data.screens.list(ctx),
    data.media.list(ctx, { ids: [...new Set(all.map((b) => b.mediaId))] }),
    data.expressBroadcasts.latestSyncJobs(
      ctx,
      all.map((b) => b.id),
    ),
  ]);
  const screenName = new Map(screens.map((s) => [s.id, s.name]));
  const mediaName = new Map(media.map((m) => [m.id, m.name]));
  const view = (b: ExpressListItem): ExpressView => {
    const shown = expressDisplayStatus(b, jobs.get(b.id), now);
    return {
      id: b.id,
      mediaId: b.mediaId,
      mediaName: mediaName.get(b.mediaId) ?? MEDIA_GONE,
      screenNames: b.screenIds
        .map((id) => screenName.get(id))
        .filter((name): name is string => name !== undefined)
        .sort((x, y) => x.localeCompare(y, "fr")),
      status: shown.status,
      statusLabel: shown.label,
      message: shown.message,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
      startLabel: formatExpressMoment(b.startsAt, now),
      endLabel: formatExpressUntil(b.endsAt, now),
      canCancel: isExpressCancellable(b, now),
    };
  };
  return { current: list.current.map(view), upcoming: list.upcoming.map(view), recent: list.recent.map(view) };
}
