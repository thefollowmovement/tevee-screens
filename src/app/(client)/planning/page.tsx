import type { Metadata } from "next";
import Link from "next/link";
import { EspaceClient } from "@/components/espace-shell";
import { FILTER_PILL, FILTER_PILL_ACTIVE, FILTER_PILL_IDLE, hrefWith, RestaurantFilter } from "@/components/restaurant-filter";
import { DEFAULT_LOCALE, translate, translator, type Locale } from "@/i18n";
import { getDataAccess } from "@/server/auth";
import { requireClientSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";
import { loadPlanningWeek, type PlanningWeek } from "@/server/planning/load";
import { primaryButton } from "../campagnes/row-actions";
import { Legend, readWeekOffset, WeekGrid, WeekList } from "./planning-view";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.planning") };
}

const NAV_LINK =
  "inline-flex min-h-11 items-center rounded-lg border border-prune/30 bg-white px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir";
const NAV_DISABLED = "inline-flex min-h-11 items-center rounded-lg border border-prune/10 bg-white/60 px-4 font-semibold text-[#8A7B85]";

/**
 * Page « Planning » (T11b) : semaine du lundi au dimanche, filtres par
 * restaurant et par écran, ligne « maintenant », légende. Tout vient de
 * `loadPlanningWeek` (garde) ; les identifiants de l'adresse ne sont jamais
 * recopiés : seuls `activeScreenId` / `activeRestaurantId` du moteur servent.
 * Textes dans la langue de la personne connectée (T16b3, français par défaut).
 */
export default async function PlanningPage(props: Partial<PageProps<"/planning">> = {}) {
  const session = await requireClientSpace();
  const locale: Locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
  const searchParams = (await props.searchParams) ?? {};
  const week = await loadPlanningWeek(
    session.ctx,
    { weekOffset: readWeekOffset(searchParams.semaine), screenId: searchParams.ecran, restaurantId: searchParams.restaurant },
    new Date(),
    undefined,
    locale,
  );

  // Lien « Modifier » : seulement pour une campagne que ce compte peut modifier
  // (un gérant n'atterrit jamais sur la page « seul le responsable… »).
  const campaignIds = week.legend.filter((l) => l.kind === "campaign").map((l) => l.sourceId);
  const access = campaignIds.length > 0 ? await getDataAccess().campaigns.accessInfo(session.ctx, campaignIds) : null;
  const editHref = (sourceId: string, kind: "campaign" | "express") =>
    kind === "campaign" && access?.get(sourceId)?.editable === true ? `/campagnes/${encodeURIComponent(sourceId)}/modifier` : null;

  const href = (params: { semaine?: number; ecran?: string | null; restaurant?: string | null }) => {
    const offset = params.semaine ?? week.weekOffset;
    return hrefWith("/planning", {
      semaine: offset === 0 ? null : String(offset),
      restaurant: params.restaurant === undefined ? week.activeRestaurantId : params.restaurant,
      ecran: params.ecran === undefined ? week.activeScreenId : params.ecran,
    });
  };

  return (
    <EspaceClient session={session}>
      <header className="flex flex-col gap-3">
        <h1 className="text-3xl font-bold tracking-tight text-prune-noir md:text-4xl">{t("planning.title")}</h1>
        <p data-testid="titre-semaine" className="text-xl font-semibold text-prune">
          {week.title}
        </p>
        <nav aria-label={t("planning.weekNav")} data-testid="nav-semaine" className="flex flex-wrap gap-2">
          {week.canGoBack ? (
            <Link href={href({ semaine: week.weekOffset - 1 })} className={NAV_LINK}>
              {t("planning.previous")}
            </Link>
          ) : (
            <span aria-disabled="true" className={NAV_DISABLED}>
              {t("planning.previous")}
            </span>
          )}
          {!week.current && (
            <Link href={href({ semaine: 0 })} className={NAV_LINK}>
              {t("planning.thisWeek")}
            </Link>
          )}
          {week.canGoForward ? (
            <Link href={href({ semaine: week.weekOffset + 1 })} className={NAV_LINK}>
              {t("planning.next")}
            </Link>
          ) : (
            <span aria-disabled="true" className={NAV_DISABLED}>
              {t("planning.next")}
            </span>
          )}
        </nav>
      </header>

      {week.restaurants.length >= 2 && (
        <RestaurantFilter
          restaurants={week.restaurants}
          activeId={week.activeRestaurantId}
          // Changer de restaurant repart de « Tous les écrans » (sinon l'écran choisi l'emporterait).
          hrefFor={(id) => href({ restaurant: id, ecran: null })}
          locale={locale}
        />
      )}
      <ScreenFilter week={week} hrefFor={(id) => href({ ecran: id })} locale={locale} />

      {week.empty ? (
        <section data-testid="planning-vide" className="flex flex-col items-start gap-3 rounded-2xl bg-creme p-6 text-prune">
          <p className="font-semibold">{t(week.incomplete ? "planning.incomplete" : "planning.empty")}</p>
          <Link href="/campagnes/nouvelle" className={primaryButton}>
            {t("planning.createCampaign")}
          </Link>
        </section>
      ) : (
        <>
          {week.incomplete && (
            <p data-testid="planning-incomplet" className="rounded-2xl bg-creme px-5 py-4 text-[15px] text-prune">
              {t("planning.incomplete")}
            </p>
          )}
          <WeekGrid week={week} locale={locale} />
          <WeekList week={week} editHref={(block) => editHref(block.sourceId, block.kind)} locale={locale} />
          <Legend week={week} editHref={editHref} locale={locale} />
        </>
      )}
    </EspaceClient>
  );
}

/** « Tous les écrans » + un lien par écran (du restaurant choisi s'il y en a un), s'il y a au moins deux écrans. */
function ScreenFilter({
  week,
  hrefFor,
  locale,
}: {
  week: PlanningWeek;
  hrefFor: (screenId: string | null) => string;
  locale: Locale;
}) {
  const screens = week.activeRestaurantId ? week.screens.filter((s) => s.restaurantId === week.activeRestaurantId) : week.screens;
  if (screens.length < 2) return null;
  const links = [{ id: null as string | null, name: translate(locale, "planning.allScreens") }, ...screens];
  return (
    <nav aria-label={translate(locale, "planning.screenFilter")} data-testid="filtre-ecran" className="flex flex-wrap gap-2">
      {links.map((link) => {
        const active = link.id === week.activeScreenId;
        return (
          <Link
            key={link.id ?? "tous"}
            href={hrefFor(link.id)}
            aria-current={active ? "page" : undefined}
            data-ecran={link.id ?? "tous"}
            className={`${FILTER_PILL} ${active ? FILTER_PILL_ACTIVE : FILTER_PILL_IDLE}`}
          >
            {link.name}
          </Link>
        );
      })}
    </nav>
  );
}
