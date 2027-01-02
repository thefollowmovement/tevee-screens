// Planning de la semaine (T11a) : lecture par la garde, prête à afficher
// (la page `/planning` est T11b).
//
// Tout est lu par la garde (`src/server/auth/`) : un client ne reçoit que ses
// campagnes, ses diffusions, ses écrans et ses restaurants (admin « dans
// l'espace » : ceux du client ouvert ; gérant : ce qui vise ses écrans, les
// écrans d'autres restaurants seulement comptés). Aucun appel au serveur des
// écrans : notre base est la source de vérité. Règles (contenu montré,
// diffusions annulées, filtres) : docs/decisions.md, « T11a ».
import "server-only";
import { DEFAULT_LOCALE, translate, translatePlural, type Locale } from "@/i18n";
import { getDataAccess, type AccessContext, type Campaign, type DataAccess, type ExpressBroadcast, type ExpressLatestJob } from "@/server/auth";
import { hasAired, mayAirNow } from "@/server/campaigns/airing";
import { occurrences, type Occurrence } from "@/server/campaigns/occurrences";
import { campaignJobHistory, campaignSync, campaignSyncText } from "@/server/campaigns/sync-state";
import { expressDisplayStatus, expressLiveWarning, isExpressUnconfirmed } from "@/server/express/display";
import { pickRestaurant, restaurantsWithScreens, showRestaurantFilter, type RestaurantChoice } from "@/server/restaurants/filter";
import type { ScreenNowEntry } from "./screen-now";
import {
  buildPlanningCalendar,
  CAMPAIGN_COLOR_COUNT,
  EXPRESS_COLOR_INDEX,
  planningWeekFrame,
  type PlanningCalendar,
  type PlanningSource,
  type PlanningWeekFrame,
} from "./week";

export interface PlanningScreenChoice {
  id: string;
  name: string;
  restaurantId: string | null;
}

export interface PlanningWeek extends Omit<PlanningWeekFrame, "start" | "end" | "sunday">, PlanningCalendar {
  /** Écrans visibles (liste « Tous les écrans » + un par écran), triés par nom. */
  screens: PlanningScreenChoice[];
  /** Restaurants qui ont des écrans, seulement s'il y en a au moins deux (sinon vide). */
  restaurants: RestaurantChoice[];
  /** Écran filtré, pris dans `screens` (jamais l'identifiant reçu tel quel), sinon null. */
  activeScreenId: string | null;
  /** Restaurant filtré, pris dans `restaurants`, sinon null. */
  activeRestaurantId: string | null;
  /** Au moins une campagne active n'a pas pu être calculée (donnée invalide) : « rien de programmé » n'est pas sûr (T62). */
  incomplete: boolean;
  /** Passages (sûrs ou possibles) à l'instant `now` de chaque écran visible (T69) : voir `screenNow`. */
  nowByScreen: Record<string, ScreenNowEntry[]>;
}

export interface PlanningQuery {
  /** Semaines depuis celle de `now` (négatif = passé). Absurde → 0. */
  weekOffset?: number;
  /** Identifiants reçus de l'adresse : cherchés dans les listes lues par la garde, jamais en base. */
  screenId?: unknown;
  restaurantId?: unknown;
}

/** Statuts d'une diffusion express qui passe (ou a passé) de `startsAt` à `endsAt`. */
const EXPRESS_SHOWN = new Set<ExpressBroadcast["status"]>(["pending", "active", "ended"]);

/** Diffusion arrêtée, remplacée ou ratée à ses heures : peut-être encore à l'antenne (voir `lingering`). */
const isStoppedNow = (b: ExpressBroadcast, now: Date) =>
  (b.status === "cancelled" || b.status === "failed") && b.startsAt <= now && now < b.endsAt;

/**
 * Un passage de la diffusion est-il peut-être encore sur un écran où elle ne
 * devrait plus (ou pas encore) passer ? En cours, écran repris : tant que la
 * dernière tâche n'a pas abouti. Sinon : passage encore enregistré d'une
 * diffusion arrêtée, ou créé sans confirmation (réponse perdue, T72).
 */
function mayLinger(b: Pick<ExpressBroadcast, "status" | "xiboEventId">, job: Pick<ExpressLatestJob, "status" | "eventMaybe"> | undefined): boolean {
  if (b.status === "active") return job !== undefined && job.status !== "succeeded";
  if (b.status === "ended") return false;
  return (b.status !== "pending" && b.xiboEventId !== null) || isExpressUnconfirmed(b, job);
}

/** Créneaux d'une campagne dans la semaine ; règle non calculable (donnée ancienne invalide) → null. */
function weekOccurrences(campaign: Campaign, frame: PlanningWeekFrame): Occurrence[] | null {
  try {
    return occurrences(campaign, frame.start, frame.end);
  } catch {
    // Seul l'identifiant (jamais le nom ni les heures) : de quoi retrouver la ligne.
    console.warn(`Planning : règle de la campagne ${campaign.id} non calculable, campagne ignorée.`);
    return null;
  }
}

/** Noms cités au plus dans une mention de l'accueil (T79b) : la carte reste lisible sur téléphone. */
const NOTE_NAMES_MAX = 3;

/** « A, B, C et 2 autres » : les premiers noms, puis le nombre des suivants (T79b). */
export function nameList(locale: Locale, names: readonly string[]): string {
  if (names.length <= NOTE_NAMES_MAX) return names.join(", ");
  const more = translatePlural(locale, "screens.slotNote.more", names.length - NOTE_NAMES_MAX);
  return `${names.slice(0, NOTE_NAMES_MAX).join(", ")} ${more}`;
}

/** Ordre de création (puis identifiant) : la couleur d'une campagne ne dépend pas de la semaine. */
function colorRanks(campaigns: readonly Campaign[]): Map<string, number> {
  const sorted = [...campaigns].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  return new Map(sorted.map((c, i) => [c.id, i]));
}

/**
 * Planning d'une semaine pour `ctx`. `now` : horloge du serveur (semaine de
 * départ et ligne « maintenant »). Filtres sûrs : un écran ou un restaurant
 * inconnu, mal formé ou d'un autre client est ignoré (« Tous »), sans erreur.
 * Écran ET restaurant donnés : l'écran gagne ; le restaurant n'est gardé que
 * si l'écran en fait partie (sinon il est ignoré). `locale` : langue des
 * textes (T16b3, français par défaut) ; noms saisis jamais traduits.
 */
export async function loadPlanningWeek(
  ctx: AccessContext,
  query: PlanningQuery,
  now: Date,
  data: DataAccess = getDataAccess(),
  locale: Locale = DEFAULT_LOCALE,
): Promise<PlanningWeek> {
  const frame = planningWeekFrame(now, query?.weekOffset, locale);
  // T122 : seules les diffusions utiles sont lues, celles qui chevauchent la
  // semaine affichée ou l'instant `now` (`isStoppedNow`, même pour une autre
  // semaine). Les filtres plus bas restent ceux d'avant.
  const readFrom = new Date(Math.min(frame.start.getTime(), now.getTime()));
  const readTo = new Date(Math.max(frame.end.getTime(), now.getTime() + 1));
  const [campaignRows, screenRows, restaurantRows, broadcastRows, takenBack, syncJobs] = await Promise.all([
    data.campaigns.list(ctx),
    data.screens.list(ctx),
    data.restaurants.list(ctx),
    data.expressBroadcasts.listOverlapping(ctx, readFrom, readTo),
    data.expressBroadcasts.takenBackNow(ctx, now),
    data.jobs.list(ctx, { type: "sync_campaign" }),
  ]);

  // Filtres : choisis seulement dans les listes lues par la garde.
  const screens = screenRows
    .map((s) => ({ id: s.id, name: s.name, restaurantId: s.restaurantId }))
    .sort((a, b) => a.name.localeCompare(b.name, "fr") || (a.id < b.id ? -1 : 1));
  const choices = restaurantsWithScreens(restaurantRows, screens);
  const restaurants = showRestaurantFilter(choices) ? choices : [];
  const activeScreen = typeof query?.screenId === "string" ? (screens.find((s) => s.id === query.screenId) ?? null) : null;
  let activeRestaurant = pickRestaurant(restaurants, typeof query?.restaurantId === "string" ? query.restaurantId : undefined);
  if (activeScreen && activeRestaurant && activeScreen.restaurantId !== activeRestaurant.id) activeRestaurant = null;
  const screenName = new Map(screens.map((s) => [s.id, s.name]));
  /** Écrans retenus par le filtre (null = tous). */
  const target: Set<string> | null = activeScreen
    ? new Set([activeScreen.id])
    : activeRestaurant
      ? new Set(screens.filter((s) => s.restaurantId === activeRestaurant!.id).map((s) => s.id))
      : null;
  const namesOf = (ids: readonly string[]) =>
    ids
      .map((id) => screenName.get(id))
      .filter((n): n is string => n !== undefined)
      .sort((a, b) => a.localeCompare(b, "fr"));

  // Campagnes actives (ni en pause, ni en suppression) qui ont un créneau dans la semaine.
  const ranks = colorRanks(campaignRows);
  const computed = campaignRows
    .filter((c) => c.status === "active" && c.deletingAt === null)
    .map((c) => ({ campaign: c, intervals: weekOccurrences(c, frame) }));
  const candidates = computed.flatMap(({ campaign, intervals }) => (intervals?.length ? [{ campaign, intervals }] : []));
  const candidateIds = candidates.map((c) => c.campaign.id);
  // T37 : écrans de toutes les campagnes lus en bloc (jamais une requête par campagne).
  // T69 : de même pour les écrans où une campagne pas à jour a déjà un passage.
  const history = campaignJobHistory(syncJobs);
  const unsynced = campaignRows.filter((c) => campaignSync(history.get(c.id)?.[0]) !== null);
  const [campaignScreens, campaignAccess, scheduledScreens] = await Promise.all([
    data.campaigns.screensByCampaign(ctx, candidateIds),
    data.campaigns.accessInfo(ctx, candidateIds),
    data.campaigns.scheduledScreensByCampaign(
      ctx,
      unsynced.map((c) => c.id),
    ),
  ]);
  const nowByScreen: Record<string, ScreenNowEntry[]> = {};
  const addNow = (screenId: string, entry: ScreenNowEntry) => {
    if (screenName.has(screenId)) (nowByScreen[screenId] ??= []).push(entry);
  };
  // T72 : une campagne pas à jour peut-elle passer sur cet écran en ce moment ? Selon les horaires vraiment envoyés.
  const groupOf = new Map(screenRows.map((s) => [s.id, s.xiboDisplayGroupId]));
  const mayAir = (campaignId: string, screenId: string) => {
    const group = groupOf.get(screenId) ?? null;
    const recorded = scheduledScreens.get(campaignId)?.includes(screenId) ?? false;
    return group !== null && mayAirNow(history.get(campaignId) ?? [], group, recorded, now);
  };
  const isNow = (o: Occurrence) => o.start <= now && now < o.end;
  const campaignSources: { source: PlanningSource; rank: number }[] = [];
  candidates.forEach(({ campaign, intervals }) => {
    const visible = (campaignScreens.get(campaign.id) ?? []).filter((id) => screenName.has(id));
    // Aucun écran visible : la campagne ne passe nulle part pour ce compte.
    if (visible.length === 0) return;
    const jobs = history.get(campaign.id) ?? [];
    const job = jobs[0];
    const otherScreenCount = campaignAccess.get(campaign.id)?.otherScreenCount ?? 0;
    const sync = campaignSync(job, { elsewhere: otherScreenCount > 0 }, locale);
    const scheduled = scheduledScreens.get(campaign.id) ?? [];
    // Résultat de la dernière tentative inconnu : un passage existe peut-être sans être enregistré.
    const uncertain = job?.resultUncertain === true;
    const mayPlayOn = (id: string) => uncertain || mayAir(campaign.id, id);
    if (intervals.some(isNow)) {
      for (const id of visible) {
        if (sync === null || mayPlayOn(id)) addNow(id, { sourceId: campaign.id, name: campaign.name, level: campaign.mode, sure: sync === null });
      }
    }
    if (target && !visible.some((id) => target.has(id))) return;
    const rank = ranks.get(campaign.id) ?? 0;
    campaignSources.push({
      rank,
      source: {
        kind: "campaign",
        sourceId: campaign.id,
        name: campaign.name,
        mode: campaign.mode,
        colorIndex: rank % CAMPAIGN_COLOR_COUNT,
        intervals,
        screenNames: namesOf(visible),
        otherScreenCount,
        sync:
          sync === null
            ? null
            : {
                kind: sync.kind,
                message: campaignSyncText(sync, locale),
                mayPlay: visible.some(mayPlayOn),
                scheduled: uncertain || visible.some((id) => scheduled.includes(id)),
                aired: (slot) => hasAired(jobs, visible.map((id) => groupOf.get(id) ?? null), slot),
                since: job!.createdAt,
              },
      },
    });
  });
  campaignSources.sort((a, b) => a.rank - b.rank);
  // Changement, pause ou suppression pas encore faits sur les écrans (en cours
  // ou en échec) : les anciens passages (heures et écrans d'avant) sont
  // peut-être encore là, aux horaires déjà envoyés (T72).
  for (const campaign of unsynced) {
    for (const { id } of screens) {
      const known = nowByScreen[id]?.some((e) => e.sourceId === campaign.id);
      if (!known && mayAir(campaign.id, id)) addNow(id, { sourceId: campaign.id, name: campaign.name, level: campaign.mode, sure: false });
    }
  }

  // Diffusions express qui ont passé (ou passent) dans la semaine.
  const broadcasts = broadcastRows.filter(
    (b) =>
      (EXPRESS_SHOWN.has(b.status) || (b.status === "cancelled" && b.cancelReason === "replaced")) &&
      b.endsAt > frame.start &&
      b.startsAt < frame.end,
  );
  const stoppedNow = broadcastRows.filter((b) => isStoppedNow(b, now));
  const read = [...new Map([...broadcasts, ...stoppedNow].map((b) => [b.id, b])).values()];
  const ids = read.map((b) => b.id);
  const [periods, broadcastAccess, media, expressJobs] = await Promise.all([
    data.expressBroadcasts.screenPeriods(ctx, ids),
    data.expressBroadcasts.accessInfo(ctx, ids),
    // T112 : média supprimé (vide) ignoré ; la diffusion s'affiche « Visuel supprimé ».
    data.media.list(ctx, { ids: [...new Set([...read, ...takenBack].flatMap((b) => (b.mediaId === null ? [] : [b.mediaId])))] }),
    data.expressBroadcasts.latestSyncJobs(ctx, ids),
  ]);
  const lingering = stoppedNow.filter((b) => mayLinger(b, expressJobs.get(b.id)));
  const mediaName = new Map(media.map((m) => [m.id, m.name]));
  const expressName = (b: Pick<ExpressBroadcast, "mediaId">) =>
    translate(locale, "planning.expressName", {
      name: (b.mediaId !== null ? mediaName.get(b.mediaId) : undefined) ?? translate(locale, "express.mediaGone"),
    });
  for (const b of lingering) {
    // Écrans repris compris : le passage y est encore tant qu'il n'est pas retiré.
    for (const p of periods.get(b.id) ?? []) addNow(p.screenId, { sourceId: b.id, name: expressName(b), level: "express", sure: false });
  }
  // Gérant (T77b) : de même sur ses écrans repris à une diffusion qui ne passe plus que dans d'autres restaurants.
  for (const b of takenBack) {
    if (!mayLinger(b, b.job)) continue;
    for (const id of b.screenIds) addNow(id, { sourceId: b.id, name: expressName(b), level: "express", sure: false });
  }
  const expressSources: PlanningSource[] = [];
  /**
   * Écrans repris, pour de bon, à une diffusion encore en cours ailleurs (T77b) :
   * l'écran, et l'instant où l'ancienne a cessé d'y passer (celui où la plus
   * récente l'a repris : `releasedAt` vaut son heure de début).
   */
  const handedOver: { screenId: string; from: Date; until: Date }[] = [];
  const startOf = new Map(broadcasts.map((b) => [b.id, b.startsAt]));
  for (const b of [...broadcasts].sort((x, y) => x.startsAt.getTime() - y.startsAt.getTime() || (x.id < y.id ? -1 : 1))) {
    // Sur chaque écran, la diffusion s'arrête à sa fin ou quand une plus récente le reprend.
    const passed = (periods.get(b.id) ?? [])
      .filter((p) => screenName.has(p.screenId))
      .map((p) => ({
        screenId: p.screenId,
        end: p.releasedAt !== null && p.releasedAt < b.endsAt ? p.releasedAt : b.endsAt,
      }))
      .filter((p) => p.end > b.startsAt);
    const unconfirmed = b.status === "pending" && mayLinger(b, expressJobs.get(b.id));
    if (unconfirmed && b.startsAt <= now && now < b.endsAt) {
      for (const p of passed) addNow(p.screenId, { sourceId: b.id, name: expressName(b), level: "express", sure: false });
    }
    // Lancement en échec, pas encore enregistré comme tel : même règle que la page « Diffusion express » (T69).
    const shown = expressDisplayStatus(b, expressJobs.get(b.id), now, locale);
    // « Peut-être en cours » (T74) : déjà dit par `addNow` ci-dessus.
    if (shown.status === "failed" || shown.status === "uncertain") continue;
    if (b.status === "active" && b.startsAt <= now && now < b.endsAt) {
      for (const p of passed) {
        const sure = p.end > now;
        // Écran repris par une diffusion plus récente : libéré seulement quand la mise à jour a abouti.
        if (sure || mayLinger(b, expressJobs.get(b.id))) addNow(p.screenId, { sourceId: b.id, name: expressName(b), level: "express", sure });
        else if (passed.some((other) => other.end > now)) handedOver.push({ screenId: p.screenId, from: b.startsAt, until: p.end });
      }
    }
    const considered = target ? passed.filter((p) => target.has(p.screenId)) : passed;
    if (considered.length === 0) continue;
    const end = new Date(Math.max(...considered.map((p) => p.end.getTime())));
    expressSources.push({
      kind: "express",
      sourceId: b.id,
      name: expressName(b),
      mode: null,
      colorIndex: EXPRESS_COLOR_INDEX,
      intervals: [{ start: b.startsAt, end }],
      screenNames: namesOf(passed.map((p) => p.screenId)),
      otherScreenCount: broadcastAccess.get(b.id)?.otherScreenCount ?? 0,
      pending: b.status === "pending" && !unconfirmed,
      sync: unconfirmed
        ? { kind: "running", message: translate(locale, "campaigns.syncRunning"), mayPlay: true, scheduled: true, since: b.createdAt }
        : null,
      warning: expressLiveWarning(b, expressJobs.get(b.id), now, locale),
      stopping: lingering.includes(b) ? { message: shown.message } : null,
    });
  }

  // T77b : une diffusion « En cours » passe devant ce qui est aussi « En cours » sur le même écran.
  for (const source of expressSources) {
    const on = screens.filter((s) => nowByScreen[s.id]?.some((e) => e.sourceId === source.sourceId && e.sure));
    const campaigns = on.flatMap((s) => nowByScreen[s.id]!.filter((e) => e.level !== "express" && e.sure).map((e) => e.name));
    // T79b : seulement si l'ancienne passait encore sur cet écran quand celle-ci a commencé.
    const startsAt = startOf.get(source.sourceId)!;
    const replaced = on
      .filter((s) => handedOver.some((h) => h.screenId === s.id && h.from <= startsAt && startsAt <= h.until))
      .map((s) => s.name);
    const say = (key: "screens.slotNote.ahead" | "screens.slotNote.replaces", names: string[]) =>
      names.length > 0 ? [translate(locale, key, { names: nameList(locale, [...new Set(names)]) })] : [];
    source.overlap = [...say("screens.slotNote.ahead", campaigns), ...say("screens.slotNote.replaces", replaced)].join(" ") || null;
  }

  const calendar = buildPlanningCalendar(frame, [...campaignSources.map((c) => c.source), ...expressSources], now, locale);
  return {
    monday: frame.monday,
    title: frame.title,
    current: frame.current,
    canGoBack: frame.canGoBack,
    canGoForward: frame.canGoForward,
    weekOffset: frame.weekOffset,
    ...calendar,
    screens,
    restaurants,
    activeScreenId: activeScreen?.id ?? null,
    activeRestaurantId: activeRestaurant?.id ?? null,
    incomplete: computed.some((c) => c.intervals === null),
    nowByScreen,
  };
}
