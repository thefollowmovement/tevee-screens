import type { Metadata } from "next";
import Link from "next/link";
import { EspaceClient } from "@/components/espace-shell";
import { hrefWith, RestaurantFilter } from "@/components/restaurant-filter";
import { DEFAULT_LOCALE, translate, translatePlural, translator, type Locale, type Translator } from "@/i18n";
import { loadClientAlerts } from "@/server/alerts/view";
import { getDataAccess } from "@/server/auth";
import { requireClientSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";
import { screenNow } from "@/server/planning/screen-now";
import { pickRestaurant, showRestaurantFilter } from "@/server/restaurants/filter";
import { groupScreensByRestaurant, loadScreensOverview, type ScreenCard, type ScreenGroup } from "@/server/screens/overview";
import type { ScreenDisplayState } from "@/server/screens/status";
import { AutoRefresh } from "./auto-refresh";
import { CaptureButton } from "./capture-button";
import { loadToday, TodaySlots, type Today } from "./today";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.screens") };
}

export default async function EcransPage(props: Partial<PageProps<"/ecrans">> = {}) {
  // Garde dans la page aussi (le layout ne suffit pas : ils s'exécutent en parallèle).
  const session = await requireClientSpace();
  // Langue de la personne connectée (T16b1), celle de l'admin dans l'espace d'un client.
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
  const { erreur, restaurant } = (await props.searchParams) ?? {};
  const now = new Date();
  // Signe de vie du worker (T65) : lu une fois, partagé par les écrans et les alertes.
  const heartbeat = await getDataAccess().serviceHeartbeat.get(session.ctx);
  const [overview, alerts, today] = await Promise.all([
    loadScreensOverview(session.ctx, now, { locale, heartbeat }),
    loadClientAlerts(session.ctx, now, { locale, heartbeat }),
    loadToday(session.ctx, now, locale),
  ]);
  const offlineScreens = overview.screens.filter((s) => s.state === "offline");
  const openAlerts = alerts.open.length;
  // Plusieurs restaurants : écrans rangés par restaurant (T15b2) ; un seul : rendu inchangé.
  const severalRestaurants = overview.restaurantCount > 1;
  // Restaurant actif cherché dans les restaurants du contexte (garde) : inconnu ou d'un autre client → « Tous ».
  const active = severalRestaurants ? pickRestaurant(overview.restaurants, restaurant) : null;
  const groups = severalRestaurants
    ? groupScreensByRestaurant(overview.screens, overview.restaurants).filter(
        (g) => active === null || g.restaurant?.id === active.id,
      )
    : [];

  return (
    <EspaceClient session={session}>
      {erreur === "autre-onglet" && (
        <p role="alert" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          {t("error.otherTab")}
        </p>
      )}

      <header className="flex flex-wrap items-end justify-between gap-5">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-3xl font-bold tracking-tight text-prune-noir md:text-4xl">{t("screens.title")}</h1>
          <p className="text-[15px] text-[#5E4F59]" data-testid="resume-ecrans">
            {translatePlural(locale, "count.screens", overview.total)}
            {/* T65 : un état inconnu rendrait ces compteurs faux. */}
            {overview.unknown === 0 && (
              <>
                {" "}
                · {t("screens.upToDate", { count: overview.upToDate })} · {t("screens.offline", { count: overview.offline })}
                {overview.unavailable > 0 && ` · ${translatePlural(locale, "screens.unavailable", overview.unavailable)}`}
              </>
            )}
          </p>
          {/* Lien discret vers les réglages (T15a2) : sans le mot « restaurant » pour un commerce seul. */}
          <Link
            href="/reglages"
            data-testid="lien-reglages"
            className="inline-flex min-h-11 items-center self-start text-sm font-semibold text-prune underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
          >
            {severalRestaurants ? t("screens.settingsLinkSeveral") : t("screens.settingsLinkSingle")}
          </Link>
        </div>
        <Link
          href="/diffusion-express"
          className="inline-flex min-h-12 items-center gap-2.5 rounded-xl border-[1.5px] border-prune-noir bg-rose px-5 text-[15px] font-bold text-prune-noir hover:bg-rose/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M13 2L4 14h7l-1 8 9-12h-7z" />
          </svg>
          {t("screens.expressCta")}
        </Link>
      </header>

      {overview.unknown > 0 && (
        <p data-testid="etats-inconnus" className="rounded-2xl border border-[#ECE1E6] bg-white px-5 py-4 text-[15px] text-prune">
          {t(overview.unknown === overview.total ? "screens.statesUnknown" : "screens.someStatesUnknown")}
        </p>
      )}

      {(offlineScreens.length > 0 || openAlerts > 0) && (
        // Une région nommée plutôt que plusieurs role="alert" : les lecteurs
        // d'écran ne lisent pas toutes les alertes d'un coup au chargement.
        <div role="region" aria-label={t("screens.alertsRegion")} className="flex flex-col gap-3">
          {offlineScreens.map((screen) => (
            <OfflineAlert
              key={screen.id}
              screen={screen}
              teamNotified={alerts.teamNotifiedScreenIds.has(screen.id)}
              t={t}
            />
          ))}
          {openAlerts > 0 && (
            <p
              data-testid="resume-alertes"
              className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border border-[#ECE1E6] bg-white px-5 py-2 text-[15px] text-prune"
            >
              <span>{translatePlural(locale, "screens.openAlerts", openAlerts)}</span>
              <Link
                href="/alertes"
                className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
              >
                {t("screens.seeAlerts")}
              </Link>
            </p>
          )}
        </div>
      )}

      {overview.total === 0 ? (
        <div className="rounded-2xl bg-creme p-6 text-prune">
          <p className="text-lg font-semibold">{t("screens.empty")}</p>
        </div>
      ) : severalRestaurants ? (
        <>
          {showRestaurantFilter(overview.restaurants) && (
            <RestaurantFilter
              restaurants={overview.restaurants}
              activeId={active?.id ?? null}
              hrefFor={(id) => hrefWith("/ecrans", { restaurant: id })}
              locale={locale}
            />
          )}
          {groups.map((group) => (
            <RestaurantSection
              key={group.restaurant?.id ?? "autres"}
              group={group}
              espaceClientId={session.client.id}
              today={today}
              locale={locale}
            />
          ))}
        </>
      ) : (
        <section aria-label={t("screens.listLabel")} className="grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-3">
          {overview.screens.map((screen) => (
            <ScreenCardView key={screen.id} screen={screen} espaceClientId={session.client.id} today={today} locale={locale} />
          ))}
        </section>
      )}

      <AutoRefresh active={overview.captureInProgress} />

      <section
        aria-labelledby="titre-aujourdhui"
        className="flex flex-col gap-3.5 rounded-2xl border border-[#ECE1E6] bg-white px-6 py-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="titre-aujourdhui" className="text-lg font-bold">
            {t("screens.today")}
          </h2>
          <Link
            href="/planning"
            className="inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
          >
            {t("screens.seeSchedule")}
          </Link>
        </div>
        <TodaySlots today={today} locale={locale} />
      </section>
    </EspaceClient>
  );
}

/** Section d'un restaurant (titre : nom + nombre d'écrans), cartes en grille. */
function RestaurantSection({
  group,
  espaceClientId,
  today,
  locale,
}: {
  group: ScreenGroup;
  espaceClientId: string;
  today: Today | null;
  locale: Locale;
}) {
  const titleId = `restaurant-${group.restaurant?.id ?? "autres"}`;
  return (
    <section
      aria-labelledby={titleId}
      data-testid="section-restaurant"
      data-restaurant={group.restaurant?.id ?? "autres"}
      className="flex flex-col gap-3"
    >
      <h2 id={titleId} className="flex flex-wrap items-baseline gap-x-2.5 text-xl font-bold text-prune-noir">
        <span className="min-w-0 wrap-anywhere">{group.restaurant?.name ?? translate(locale, "screens.otherScreens")}</span>
        <span className="text-[15px] font-semibold text-[#5E4F59]">{translatePlural(locale, "count.screens", group.screens.length)}</span>
      </h2>
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 xl:grid-cols-3">
        {group.screens.map((screen) => (
          <ScreenCardView key={screen.id} screen={screen} espaceClientId={espaceClientId} today={today} headingLevel={3} locale={locale} />
        ))}
      </div>
    </section>
  );
}

function OfflineAlert({ screen, teamNotified, t }: { screen: ScreenCard; teamNotified: boolean; t: Translator }) {
  const headline = screen.offlineFor
    ? t("screens.offlineSince", { name: screen.name, duration: screen.offlineFor })
    : t("screens.offlineNoDuration", { name: screen.name });
  return (
    <div
      data-testid="alerte-hors-ligne"
      className="flex items-start gap-3.5 rounded-2xl border border-[#F6C4BE] bg-[#FDE7E4] px-5 py-4 text-[#8F1A10]"
    >
      <svg className="mt-0.5 shrink-0" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 3l10 18H2z" />
        <path d="M12 10v5M12 18v.5" />
      </svg>
      {/* min-w-0 + wrap-anywhere : un nom très long sans espace se coupe au lieu de déborder
          (break-words seul ne réduit pas la largeur minimale du bloc). */}
      <p className="min-w-0 text-[15px] wrap-anywhere">
        <strong>{headline}</strong> {t("screens.offlineCheck")}
        {/* Seulement si l'e-mail d'alerte est réglé ET déjà parti pour cet écran : jamais de promesse fausse. */}
        {teamNotified && ` ${t("screens.teamNotified")}`}
      </p>
    </div>
  );
}

const BADGE_STYLES: Record<ScreenDisplayState, string> = {
  online: "bg-[#E2F3E6] text-[#17613A]",
  downloading: "bg-[#FFEFD4] text-[#7A4300]",
  offline: "bg-[#FDE7E4] text-[#A11A10]",
  missing: "bg-[#EFE6EA] text-[#5E4F59]",
  unknown: "bg-[#EFE6EA] text-[#5E4F59]",
};

function StateIcon({ state }: { state: ScreenDisplayState }) {
  if (state === "online") return <span aria-hidden="true" className="size-2 rounded-full bg-current" />;
  const path =
    state === "downloading"
      ? "M12 3v6M12 15v6M3 12h6M15 12h6"
      : state === "offline"
        ? "M6 6l12 12M18 6L6 18"
        : "M12 8v5M12 16v.5";
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" aria-hidden="true">
      <path d={path} />
    </svg>
  );
}

/**
 * Ce que l'écran montre (T69) : la campagne ou la diffusion express à l'heure
 * actuelle si elle remplace le contenu habituel (ou s'il est vide), sinon ce
 * contenu. « Rien pour l'instant » seulement si le programme du jour a été lu en entier.
 */
function contentLine(screen: ScreenCard, today: Today | null, locale: Locale): string {
  const now = screenNow(today?.nowByScreen[screen.id] ?? [], screen.itemCount > 0);
  const say = (key: "screens.onNow" | "screens.maybeOnNow", names: string[]) => translate(locale, key, { names: names.join(", ") });
  if (now) {
    const main = say(now.sure ? "screens.onNow" : "screens.maybeOnNow", now.names);
    // Ancienne diffusion express pas encore retirée (T75b).
    return now.maybe ? `${main} · ${say("screens.maybeOnNow", now.maybe)}` : main;
  }
  if (screen.itemCount > 0) return translatePlural(locale, "screens.plays", screen.itemCount);
  return translate(locale, today === null || today.incomplete ? "screens.noUsualContent" : "screens.nothingYet");
}

function ScreenCardView({
  screen,
  espaceClientId,
  today,
  headingLevel = 2,
  locale,
}: {
  screen: ScreenCard;
  espaceClientId: string;
  /** Programme du jour déjà lu par la page (null : illisible). */
  today: Today | null;
  locale: Locale;
  /** 3 dans une section de restaurant (titre de section en h2). */
  headingLevel?: 2 | 3;
}) {
  const t = translator(locale);
  const offline = screen.state === "offline";
  const Heading = headingLevel === 3 ? "h3" : "h2";
  return (
    <article
      data-testid="carte-ecran"
      className={`flex flex-col overflow-hidden rounded-[18px] bg-white ${offline ? "border-[1.5px] border-[#F2B8B1]" : "border border-[#ECE1E6]"}`}
    >
      {screen.screenshot ? (
        <figure className="relative aspect-video bg-prune-noir">
          {/* eslint-disable-next-line @next/next/no-img-element -- image privée servie par notre route (cookie de session), pas d'optimisation Next */}
          <img
            src={screen.screenshot.url}
            alt={t("capture.imageAlt", { name: screen.name })}
            className="size-full object-cover"
            loading="lazy"
          />
          <figcaption className="absolute bottom-2 left-2 max-w-[calc(100%-1rem)] rounded-md bg-prune-noir/80 px-2 py-1 text-[13px] text-creme">
            {t("capture.takenAt", { time: screen.screenshot.takenAt })}
            {screen.capture && screen.capture.kind !== "failed" && ` · ${screen.capture.note}`}
          </figcaption>
        </figure>
      ) : (
        <div className="flex aspect-video flex-col items-center justify-center gap-2 bg-[#EFE6EA] text-[#6E5F69]">
          <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="12" rx="2" />
            <path d="M8 20h8M12 16v4" />
          </svg>
          <span className="text-sm font-medium">
            {t("capture.none")}
            {screen.capture && screen.capture.kind !== "failed" && ` · ${screen.capture.note}`}
          </span>
        </div>
      )}
      <div className="flex flex-col gap-3 px-5 pt-4 pb-5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <Heading className="min-w-0 text-lg font-bold break-words">{screen.name}</Heading>
          <span
            data-testid="voyant"
            data-etat={screen.state}
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[13px] font-semibold ${BADGE_STYLES[screen.state]}`}
          >
            <StateIcon state={screen.state} />
            {screen.stateLabel}
          </span>
        </div>
        {screen.capture?.kind === "failed" && (
          <p data-testid="capture-echec" className="text-sm font-medium break-words text-[#A11A10]">
            {screen.capture.note}
          </p>
        )}
        <p data-testid="contenu-ecran" className="text-sm wrap-anywhere text-[#5E4F59]">
          {contentLine(screen, today, locale)}
        </p>
        <p className={`text-[13px] ${offline ? "text-[#A11A10]" : "text-[#6E5F69]"}`}>
          {t("screens.lastContact", { when: screen.lastContact })}
        </p>
        <div className="mt-1 flex flex-wrap items-start gap-2.5">
          <Link
            href={`/ecrans/${encodeURIComponent(screen.id)}`}
            aria-label={t("screens.editLabel", { name: screen.name })}
            className="inline-flex min-h-11 flex-1 items-center justify-center rounded-lg bg-prune-noir px-3 text-sm font-semibold text-creme hover:bg-prune focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
          >
            {t("screens.edit")}
          </Link>
          {/* Nouvelle capture affichée : le bouton repart de zéro (message effacé). */}
          <CaptureButton
            key={screen.screenshot?.url ?? "sans-capture"}
            screenId={screen.id}
            screenName={screen.name}
            failureId={screen.captureFailureId}
            espaceClientId={espaceClientId}
            locale={locale}
          />
        </div>
      </div>
    </article>
  );
}
