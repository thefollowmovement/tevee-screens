import type { Metadata } from "next";
import Link from "next/link";
import { EspaceClient } from "@/components/espace-shell";
import { FILTER_PILL, FILTER_PILL_ACTIVE, FILTER_PILL_IDLE, hrefWith, RestaurantFilter } from "@/components/restaurant-filter";
import { DEFAULT_LOCALE, translate, translator, type Locale, type MessageKey } from "@/i18n";
import { requireClientSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";
import { loadRestaurantChoices, ofRestaurant, pickRestaurant, showRestaurantFilter } from "@/server/restaurants/filter";
import { campaignTab, listCampaignRows, type CampaignRow, type CampaignTab } from "@/server/campaigns/overview";
import { campaignSyncText } from "@/server/campaigns/sync-state";
import { screensLine } from "@/server/restaurants/shared-labels";
import { AutoRefresh } from "../ecrans/auto-refresh";
import { isSavedNotice, SAVED_NOTICE_KEYS } from "./campaign-state";
import { CampaignRowActions, primaryButton, RetryDeletion } from "./row-actions";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.campaigns") };
}

/** Rafraîchissement pendant une mise à jour des écrans en cours. */
const REFRESH_RUNNING_MS = 5_000;
const REFRESH_MAX_MS = 20 * 60_000;

type TabKey = Extract<MessageKey, `campaigns.tab.${string}`>;
type EmptyKey = Extract<MessageKey, `campaigns.empty.${string}`>;
type EmptyAtKey = Extract<MessageKey, `campaigns.emptyAt.${string}`>;

/** Onglets (clé dans l'adresse, jamais traduite) et leur libellé. */
const TABS: readonly { key: CampaignTab; label: TabKey; empty: EmptyKey; emptyAt: EmptyAtKey }[] = [
  { key: "toutes", label: "campaigns.tab.all", empty: "campaigns.empty.all", emptyAt: "campaigns.emptyAt.all" },
  { key: "en-diffusion", label: "campaigns.tab.live", empty: "campaigns.empty.live", emptyAt: "campaigns.emptyAt.live" },
  {
    key: "programmees",
    label: "campaigns.tab.scheduled",
    empty: "campaigns.empty.scheduled",
    emptyAt: "campaigns.emptyAt.scheduled",
  },
  { key: "terminees", label: "campaigns.tab.ended", empty: "campaigns.empty.ended", emptyAt: "campaigns.emptyAt.ended" },
];

const STATE_STYLE: Record<CampaignRow["stateKind"], string> = {
  live: "bg-[#E2F3E6] text-[#17613A]",
  next: "bg-[#FFEFD4] text-[#7A4300]",
  ended: "bg-[#EFE6EA] text-[#5E4F59]",
  paused: "bg-[#EFE6EA] text-[#5E4F59]",
  deleting: "bg-[#FDE7E4] text-[#A11A10]",
};

/**
 * Message vide quand un restaurant est choisi : « … sur les écrans de Bastille. »
 * (élision française « de / d' » portée par le paramètre) ; « … on screens at Bastille. » (T16c2).
 */
function emptyTabText(locale: Locale, tab: CampaignTab, restaurantName: string | null): string {
  const t = TABS.find((x) => x.key === tab)!;
  if (restaurantName === null) return translate(locale, t.empty);
  const ofRestaurantText = locale === "fr" ? ofRestaurant(restaurantName) : restaurantName;
  return translate(locale, t.emptyAt, { ofRestaurant: ofRestaurantText });
}

function readTab(value: string | string[] | undefined): CampaignTab {
  return TABS.find((t) => t.key === value)?.key ?? "toutes";
}

/**
 * Page « Campagnes » (T09c). Onglets : « Toutes » (y compris les campagnes en
 * pause et en cours de suppression, visibles seulement là), « En diffusion »,
 * « Programmées », « Terminées » (d'après l'état calculé en heure de Paris).
 */
export default async function CampagnesPage(props: Partial<PageProps<"/campagnes">> = {}) {
  const session = await requireClientSpace();
  // Langue de la personne connectée (T16b2), celle de l'admin dans l'espace d'un client.
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
  const searchParams = (await props.searchParams) ?? {};
  const tab = readTab(searchParams.onglet);
  const savedKey: unknown = searchParams.enregistree;
  const saved = isSavedNotice(savedKey) ? t(SAVED_NOTICE_KEYS[savedKey]) : null;
  const [rows, choices] = await Promise.all([
    listCampaignRows(session.ctx, new Date(), { locale }),
    loadRestaurantChoices(session.ctx),
  ]);
  // Filtre par restaurant (T15b2) : client à plusieurs restaurants seulement. Le restaurant
  // actif est cherché dans ceux du contexte (garde) : inconnu ou d'un autre client → « Tous ».
  const withFilter = choices.restaurantCount > 1 && showRestaurantFilter(choices.restaurants);
  const restaurant = withFilter ? pickRestaurant(choices.restaurants, searchParams.restaurant) : null;
  const shown = rows
    .filter((r) => tab === "toutes" || campaignTab(r) === tab)
    .filter((r) => restaurant === null || r.restaurantIds.includes(restaurant.id));
  const tabHref = (key: CampaignTab) =>
    hrefWith("/campagnes", { onglet: key === "toutes" ? null : key, restaurant: restaurant?.id });
  const espaceClientId = session.client.id;
  const running = rows.some((r) => r.sync?.kind === "running");

  return (
    <EspaceClient session={session}>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-3xl font-bold tracking-tight text-prune-noir md:text-4xl">{t("campaigns.title")}</h1>
        <Link href="/campagnes/nouvelle" className={primaryButton}>
          {t("campaigns.new")}
        </Link>
      </header>

      {saved && (
        <p role="status" data-testid="campagne-enregistree" className="rounded-lg bg-creme px-4 py-3 font-medium text-prune">
          {saved}
        </p>
      )}

      {rows.length === 0 ? (
        <section data-testid="campagnes-vide" className="flex flex-col items-start gap-3 rounded-2xl bg-creme p-6 text-prune">
          <h2 className="text-xl font-bold">{t("campaigns.noneTitle")}</h2>
          <p className="text-prune/80">{t("campaigns.noneHelp")}</p>
          <Link href="/campagnes/nouvelle" className={primaryButton}>
            {t("campaigns.createFirst")}
          </Link>
        </section>
      ) : (
        <>
          <nav aria-label={t("campaigns.tabsLabel")} className="flex flex-wrap gap-2">
            {TABS.map((x) => (
              <Link
                key={x.key}
                href={tabHref(x.key)}
                aria-current={x.key === tab ? "page" : undefined}
                className={`${FILTER_PILL} ${x.key === tab ? FILTER_PILL_ACTIVE : FILTER_PILL_IDLE}`}
              >
                {t(x.label)}
              </Link>
            ))}
          </nav>
          {withFilter && (
            <RestaurantFilter
              restaurants={choices.restaurants}
              activeId={restaurant?.id ?? null}
              hrefFor={(id) => hrefWith("/campagnes", { onglet: tab === "toutes" ? null : tab, restaurant: id })}
              locale={locale}
            />
          )}
          {shown.length === 0 ? (
            <p data-testid="campagnes-filtre-vide" className="rounded-2xl bg-white p-6 wrap-anywhere text-prune">
              {emptyTabText(locale, tab, restaurant?.name ?? null)}
            </p>
          ) : (
            <ul aria-label={t("campaigns.listLabel")} className="flex flex-col gap-4">
              {shown.map((row) => (
                <CampaignLine key={row.id} row={row} espaceClientId={espaceClientId} locale={locale} />
              ))}
            </ul>
          )}
        </>
      )}
      <AutoRefresh active={running} everyMs={REFRESH_RUNNING_MS} maxMs={REFRESH_MAX_MS} />
    </EspaceClient>
  );
}

function CampaignLine({ row, espaceClientId, locale }: { row: CampaignRow; espaceClientId: string; locale: Locale }) {
  const t = translator(locale);
  return (
    <li data-testid="campagne" data-etat={row.stateKind} className="flex flex-col gap-4 rounded-2xl border border-[#ECE1E6] bg-white p-4 sm:flex-row">
      {row.thumbnailUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- image privée servie par notre route (cookie de session), pas d'optimisation Next
        <img src={row.thumbnailUrl} alt="" className="aspect-video w-full shrink-0 rounded-lg bg-prune-noir object-cover sm:w-40" />
      ) : (
        <div aria-hidden="true" className="flex aspect-video w-full shrink-0 items-center justify-center rounded-lg bg-[#EFE6EA] text-sm text-[#6E5F69] sm:w-40">
          {t("campaigns.noPreview")}
        </div>
      )}
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="min-w-0 text-lg font-bold wrap-anywhere text-prune-noir">{row.name}</h2>
          <span data-testid="etat-campagne" className={`rounded-full px-3 py-0.5 text-[13px] font-semibold ${STATE_STYLE[row.stateKind]}`}>
            {row.stateLabel}
          </span>
          <span className="rounded-full bg-creme px-3 py-0.5 text-[13px] font-semibold text-prune">{row.modeLabel}</span>
        </div>
        <p className="text-prune">
          <span className="font-semibold">{`${t("campaigns.plainWords")} `}</span>
          {row.sentence}
        </p>
        <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-sm text-[#5E4F59] sm:grid-cols-[auto_minmax(0,1fr)]">
          <dt className="font-semibold">{t("campaigns.screens")}</dt>
          <dd className="wrap-anywhere">{screensLine(row.screenNames, row.otherScreenCount, locale)}</dd>
          <dt className="font-semibold">{t("campaigns.period")}</dt>
          <dd>{row.periodLabel}</dd>
        </dl>
        <SyncNote row={row} locale={locale} />
        {!row.editable && !row.deleting && (
          <p data-testid="campagne-partagee" className="text-sm wrap-anywhere text-[#5E4F59]">
            {t("campaigns.sharedNote")}
          </p>
        )}
        {row.deleting ? (
          row.editable &&
          row.sync?.kind === "failed" && (
            <RetryDeletion campaignId={row.id} name={row.name} espaceClientId={espaceClientId} locale={locale} />
          )
        ) : (
          <CampaignRowActions
            campaignId={row.id}
            name={row.name}
            espaceClientId={espaceClientId}
            paused={row.paused}
            retry={row.sync?.kind === "failed"}
            editable={row.editable}
            locale={locale}
          />
        )}
      </div>
    </li>
  );
}

/** État de la mise à jour des écrans (tâche en cours ou en échec). */
function SyncNote({ row, locale }: { row: CampaignRow; locale: Locale }) {
  if (row.sync?.kind === "running") {
    return (
      <p data-testid="maj-ecrans" data-etat="running" className="text-sm font-semibold text-[#7A4300]">
        {row.deleting
          ? translate(locale, "campaigns.syncRemoving")
          : campaignSyncText(row.sync, locale)}
      </p>
    );
  }
  if (row.sync?.kind === "failed") {
    return (
      <p data-testid="maj-ecrans" data-etat="failed" className="text-sm font-semibold wrap-anywhere text-[#A11A10]">
        {row.sync.message}
      </p>
    );
  }
  return null;
}
