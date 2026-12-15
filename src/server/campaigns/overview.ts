// Données de la page « Campagnes » et du formulaire (T09c), lues par la garde.
//
// Un client ne lit que ses campagnes, ses médias et ses écrans (garde
// d'accès) ; une campagne d'un autre client est « introuvable ». Rien n'est
// écrit ici : les modifications passent par `./service.ts`.
import "server-only";
import { DEFAULT_LOCALE, translate, type Locale } from "@/i18n";
import { getDataAccess, type AccessContext, type Campaign, type DataAccess, type Job } from "@/server/auth";
import { listLibrary, type LibraryItem } from "@/server/media/library";
import { describeCampaign, formatCalendarDayIn } from "./describe";
import { campaignState, formatCampaignState, type CampaignState } from "./occurrences";
import { campaignSyncFailureMessage, campaignSyncWaitingMessage } from "./sync-messages";

export type CampaignTab = "toutes" | "en-diffusion" | "programmees" | "terminees";

/** Mise à jour des écrans (dernière tâche `sync_campaign` de la campagne). */
/** `note` (T20) : message d'attente lisible (design en cours de préparation), à la place de « mise à jour en cours ». */
export type CampaignSync = { kind: "running"; note?: string } | { kind: "failed"; message: string } | null;

export interface CampaignRow {
  id: string;
  name: string;
  /** « live », « next », « ended », « paused », ou « deleting » (en cours de suppression). */
  stateKind: CampaignState["kind"] | "deleting";
  stateLabel: string;
  sentence: string;
  screenNames: string[];
  /**
   * Compte gérant (T15c2) : écrans de la campagne dans d'autres restaurants
   * (comptés, jamais nommés) ; 0 pour tout autre compte.
   */
  otherScreenCount: number;
  /**
   * Ce compte peut modifier, mettre en pause, reprendre et supprimer la
   * campagne (gérant : seulement si elle ne passe que dans ses restaurants).
   */
  editable: boolean;
  /** Restaurants des écrans visés (filtre par restaurant, T15b2). */
  restaurantIds: string[];
  periodLabel: string;
  /** « Remplace » / « Dans la rotation » (dans la langue demandée). */
  modeLabel: string;
  paused: boolean;
  deleting: boolean;
  thumbnailUrl: string | null;
  firstMediaName: string | null;
  sync: CampaignSync;
}

const ACTIVE_JOB = new Set(["pending", "running", "waiting"]);

/** Onglet où apparaît une campagne (en plus de « Toutes ») : en pause ou en suppression → aucun. */
export function campaignTab(row: Pick<CampaignRow, "stateKind">): CampaignTab | null {
  switch (row.stateKind) {
    case "live":
      return "en-diffusion";
    case "next":
      return "programmees";
    case "ended":
      return "terminees";
    default:
      return null;
  }
}

export function thumbnailUrl(media: Pick<LibraryItem, "id" | "preview"> | undefined): string | null {
  if (!media) return null;
  if (media.preview === "thumbnail") return `/api/medias/${encodeURIComponent(media.id)}/vignette`;
  if (media.preview === "original") return `/api/medias/${encodeURIComponent(media.id)}/fichier`;
  return null;
}

/**
 * « Du mardi 1er décembre 2026 au jeudi 31 décembre 2026 », « À partir du … (sans date de fin) », « Le … » ;
 * anglais « From Tuesday, December 1, 2026 to … », « Starting …, no end date », « On … ».
 */
export function periodLabel(
  campaign: Pick<Campaign, "frequency" | "startDate" | "endDate">,
  locale: Locale = DEFAULT_LOCALE,
): string {
  const start = formatCalendarDayIn(locale, campaign.startDate);
  if (campaign.endDate === null) {
    return translate(locale, campaign.frequency === "once" ? "campaignPeriod.on" : "campaignPeriod.from", { start });
  }
  if (campaign.endDate === campaign.startDate) return translate(locale, "campaignPeriod.on", { start });
  return translate(locale, "campaignPeriod.fromTo", { start, end: formatCalendarDayIn(locale, campaign.endDate) });
}

/** Ordre « plus récente d'abord » ; à `createdAt` égal, `id` départage (ordre stable). */
function newestFirst(a: Job, b: Job): number {
  return b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/** Dernière tâche `sync_campaign` de chaque campagne (message d'échec dans la langue demandée). */
function syncByCampaign(jobs: readonly Job[], locale: Locale): Map<string, CampaignSync> {
  const result = new Map<string, CampaignSync>();
  for (const job of [...jobs].sort(newestFirst)) {
    const campaignId = job.payload.campaignId;
    if (typeof campaignId !== "string" || result.has(campaignId)) continue;
    if (ACTIVE_JOB.has(job.status)) {
      const note = campaignSyncWaitingMessage(job, locale);
      result.set(campaignId, note === null ? { kind: "running" } : { kind: "running", note });
    }
    else if (job.status === "failed") {
      result.set(campaignId, { kind: "failed", message: campaignSyncFailureMessage(job.error, locale) });
    }
    else result.set(campaignId, null);
  }
  return result;
}

/**
 * T20 : la note « design en préparation » ne vaut que pour une campagne active.
 * Campagne mise en pause ou en suppression pendant l'attente : la tâche
 * reprendra la demande à son prochain passage ; d'ici là, la page affiche le
 * texte habituel (« Retrait de vos écrans en cours… » / mise à jour en cours).
 */
function withoutStaleNote(sync: CampaignSync, inactive: boolean): CampaignSync {
  return inactive && sync?.kind === "running" && sync.note !== undefined ? { kind: "running" } : sync;
}

/** Lignes de la page « Campagnes » (plus récentes d'abord), textes dans la langue `deps.locale` (français par défaut). */
export async function listCampaignRows(
  ctx: AccessContext,
  now: Date,
  deps: { data?: DataAccess; library?: readonly LibraryItem[]; locale?: Locale } = {},
): Promise<CampaignRow[]> {
  const data = deps.data ?? getDataAccess();
  const locale = deps.locale ?? DEFAULT_LOCALE;
  const [rows, screens, library, jobs] = await Promise.all([
    data.campaigns.list(ctx),
    data.screens.list(ctx),
    deps.library ?? listLibrary(ctx),
    data.jobs.list(ctx, { type: "sync_campaign" }),
  ]);
  const screenNames = new Map(screens.map((s) => [s.id, s.name]));
  const screenRestaurant = new Map(screens.map((s) => [s.id, s.restaurantId]));
  const mediaById = new Map(library.map((m) => [m.id, m]));
  const sync = syncByCampaign(jobs, locale);
  const ids = rows.map((c) => c.id);
  // T37 : médias et écrans de toutes les campagnes lus en bloc (jamais une requête par campagne).
  const [access, mediaByCampaign, screensByCampaign] = await Promise.all([
    data.campaigns.accessInfo(ctx, ids),
    data.campaigns.mediaByCampaign(ctx, ids),
    data.campaigns.screensByCampaign(ctx, ids),
  ]);
  return rows.map((campaign) => {
    const mediaIds = mediaByCampaign.get(campaign.id) ?? [];
    const screenIds = screensByCampaign.get(campaign.id) ?? [];
    const names = screenIds
      .map((id) => screenNames.get(id))
      .filter((n): n is string => n !== undefined)
      .sort((a, b) => a.localeCompare(b, "fr"));
    const restaurantIds = [
      ...new Set(screenIds.map((id) => screenRestaurant.get(id)).filter((r): r is string => typeof r === "string")),
    ];
    const first = mediaById.get(mediaIds[0] ?? "");
    const deleting = campaign.deletingAt !== null;
    const state = campaignState(campaign, campaign.status, now);
    return {
      id: campaign.id,
      name: campaign.name,
      stateKind: deleting ? "deleting" : state.kind,
      stateLabel: deleting ? translate(locale, "campaignState.deleting") : formatCampaignState(state, now, locale),
      sentence: describeCampaign(campaign, { mediaCount: mediaIds.length, locale }),
      screenNames: names,
      otherScreenCount: access.get(campaign.id)?.otherScreenCount ?? 0,
      editable: access.get(campaign.id)?.editable ?? false,
      restaurantIds,
      periodLabel: periodLabel(campaign, locale),
      modeLabel: translate(locale, campaign.mode === "replace" ? "campaigns.mode.replace" : "campaigns.mode.rotation"),
      paused: campaign.status === "paused",
      deleting,
      thumbnailUrl: thumbnailUrl(first),
      firstMediaName: first?.name ?? null,
      sync: withoutStaleNote(sync.get(campaign.id) ?? null, campaign.status === "paused" || deleting),
    } satisfies CampaignRow;
  });
}

/** Valeurs du formulaire (mêmes noms que la saisie du service). */
export interface CampaignFormValues {
  name: string;
  mediaIds: string[];
  screenIds: string[];
  frequency: "once" | "daily" | "weekdays";
  weekdays: number[];
  allDay: boolean;
  startTime: string;
  endTime: string;
  startDate: string;
  endDate: string;
  mode: "replace" | "rotation";
}

/** Choix proposés par le formulaire : médias et écrans du client seulement. */
export interface CampaignFormChoices {
  media: { id: string; name: string; type: "image" | "video"; thumbnailUrl: string | null; ready: boolean }[];
  screens: { id: string; name: string; restaurantId: string | null }[];
  /** Restaurants du client qui ont au moins un écran, triés par nom (T15b1). */
  restaurants: { id: string; name: string }[];
  /** Le client a au moins deux restaurants : choix des écrans par restaurant. */
  multiRestaurant: boolean;
}

export async function loadFormChoices(ctx: AccessContext, data: DataAccess = getDataAccess()): Promise<CampaignFormChoices> {
  // Tout est lu par la garde : seulement les écrans et restaurants du client du contexte.
  const [library, screens, restaurants] = await Promise.all([listLibrary(ctx), data.screens.list(ctx), data.restaurants.list(ctx)]);
  const withScreens = new Set(screens.map((s) => s.restaurantId));
  return {
    media: library
      .filter((m) => m.state.kind !== "deleting" && m.state.kind !== "delete_failed")
      .map((m) => ({ id: m.id, name: m.name, type: m.type, thumbnailUrl: thumbnailUrl(m), ready: m.state.kind === "ready" })),
    screens: screens
      .map((s) => ({ id: s.id, name: s.name, restaurantId: s.restaurantId }))
      .sort((a, b) => a.name.localeCompare(b.name, "fr")),
    restaurants: restaurants
      .filter((r) => withScreens.has(r.id))
      .map((r) => ({ id: r.id, name: r.name }))
      .sort((a, b) => a.name.localeCompare(b.name, "fr")),
    multiRestaurant: restaurants.length >= 2,
  };
}

/**
 * Valeurs d'une campagne existante (garde : « introuvable » pour un autre
 * client, ou pour un gérant si elle ne passe sur aucun de ses écrans).
 */
export async function loadCampaignFormValues(
  ctx: AccessContext,
  id: string,
  data: DataAccess = getDataAccess(),
): Promise<{ campaign: Campaign; values: CampaignFormValues; editable: boolean }> {
  const campaign = await data.campaigns.get(ctx, id);
  const [mediaIds, screenIds, access] = await Promise.all([
    data.campaigns.listMedia(ctx, id),
    data.campaigns.listScreens(ctx, id),
    data.campaigns.accessInfo(ctx, [campaign.id]),
  ]);
  return {
    campaign,
    // Gérant (T15c2) : campagne qui passe aussi dans d'autres restaurants → pas de formulaire.
    editable: access.get(campaign.id)?.editable ?? false,
    values: {
      name: campaign.name,
      mediaIds,
      screenIds,
      frequency: campaign.frequency,
      weekdays: [...campaign.weekdays],
      allDay: campaign.allDay,
      startTime: campaign.startTime ?? "",
      endTime: campaign.endTime ?? "",
      startDate: campaign.startDate,
      endDate: campaign.endDate ?? "",
      mode: campaign.mode,
    },
  };
}
