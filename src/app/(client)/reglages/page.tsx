import type { Metadata } from "next";
import Link from "next/link";
import { EspaceClient } from "@/components/espace-shell";
import { LanguageSwitcher } from "@/components/language-switcher";
import { RestaurantSettingsForm } from "@/components/restaurant-settings-form";
import { DEFAULT_LOCALE, translate, translatePlural, translator, type Locale } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import { getDataAccess } from "@/server/auth";
import { PASSWORD_MIN_LENGTH } from "@/server/auth/better-auth";
import { requireClientSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";
import { closingTimeNoteKind } from "@/server/restaurants/settings";
import { changerLangue, changerMotDePasse, enregistrerRestaurant } from "./actions";
import { PasswordForm } from "./password-form";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.settings") };
}

const card = "flex flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white px-5 py-5 md:px-6";

function closingSummary(locale: Locale, closingTime: string | null, openAllDay: boolean): string {
  if (openAllDay) return translate(locale, "settings.openAllDay");
  if (closingTime === null) return translate(locale, "settings.closingNotSet");
  const time = formatWallTime(locale, closingTime);
  const note = closingTimeNoteKind(closingTime);
  if (note === "afterMidnight") return translate(locale, "settings.closesAtAfterMidnight", { time });
  if (note === "nextMorning") return translate(locale, "settings.closesAtNextMorning", { time });
  return translate(locale, "settings.closesAt", { time });
}

/**
 * Réglages (T15a2, T16a). Langue de l'interface de la personne connectée.
 * Plusieurs restaurants : « Mes restaurants », nom et heure de fermeture de
 * chacun. Un seul : uniquement l'heure de fermeture, sans jamais parler de
 * « restaurant » (rester ultra simple). « Changer mon mot de passe » (T67).
 */
export default async function ReglagesPage() {
  // Garde dans la page aussi (le layout ne suffit pas : ils s'exécutent en parallèle).
  const session = await requireClientSpace();
  // Langue de la personne connectée (celle de l'admin dans l'espace d'un client).
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
  const restaurants = await getDataAccess().restaurants.list(session.ctx);
  const several = restaurants.length > 1;
  const hidden = { espaceClientId: session.client.id };

  return (
    <EspaceClient session={session}>
      <nav aria-label={t("settings.breadcrumb")} className="text-sm">
        <Link href="/ecrans" className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline">
          {t("settings.backToScreens")}
        </Link>
      </nav>
      <header className="flex flex-col gap-1.5">
        <h1 className="text-3xl font-bold tracking-tight text-prune-noir md:text-4xl">
          {several ? t("settings.titleSeveral") : t("settings.titleSingle")}
        </h1>
        <p className="max-w-2xl text-[15px] text-[#5E4F59]" data-testid="aide-fermeture">
          {t("settings.help")}
        </p>
      </header>

      {restaurants.length === 0 ? (
        <p className="rounded-2xl bg-creme p-6 text-prune">{t("settings.nothing")}</p>
      ) : several ? (
        <ul className="flex flex-col gap-4" aria-label={t("settings.titleSeveral")}>
          {restaurants.map((r) => (
            <li key={r.id} data-testid="restaurant" className={card}>
              <h2 className="text-lg font-bold break-words text-prune-noir">{r.name}</h2>
              <p className="text-sm text-[#5E4F59]">
                {translatePlural(locale, "settings.screenCount", r.screenCount)} ·{" "}
                {closingSummary(locale, r.closingTime, r.openAllDay)}
              </p>
              <RestaurantSettingsForm
                action={enregistrerRestaurant}
                restaurant={{ id: r.id, name: r.name, closingTime: r.closingTime, openAllDay: r.openAllDay }}
                showName
                hidden={hidden}
                formLabel={t("settings.restaurantFormLabel", { name: r.name })}
                locale={locale}
              />
            </li>
          ))}
        </ul>
      ) : (
        <section className={card} aria-label={t("settings.closingTimeSection")} data-testid="fermeture-unique">
          <p className="text-sm text-[#5E4F59]">
            {closingSummary(locale, restaurants[0]!.closingTime, restaurants[0]!.openAllDay)}
          </p>
          <RestaurantSettingsForm
            action={enregistrerRestaurant}
            restaurant={{
              id: restaurants[0]!.id,
              name: restaurants[0]!.name,
              closingTime: restaurants[0]!.closingTime,
              openAllDay: restaurants[0]!.openAllDay,
            }}
            showName={false}
            hidden={hidden}
            formLabel={t("settings.closingTimeSection")}
            locale={locale}
          />
        </section>
      )}

      <section className={card} aria-labelledby="titre-langue" data-testid="reglage-langue">
        <h2 id="titre-langue" className="text-lg font-bold text-prune-noir">
          {t("language.legend")}
        </h2>
        <p className="text-sm text-[#5E4F59]">{t("language.settingsHelp")}</p>
        <LanguageSwitcher locale={locale} action={changerLangue} hideLegend />
      </section>

      {/* Jamais pour l'équipe Tevee dans l'espace d'un client : ce serait SON mot de passe (T67). */}
      {!session.actingAs && (
        <section className={card} aria-labelledby="titre-mot-de-passe" data-testid="reglage-mot-de-passe">
          <h2 id="titre-mot-de-passe" className="text-lg font-bold text-prune-noir">
            {t("settings.password.title")}
          </h2>
          <p className="text-sm text-[#5E4F59]">{t("settings.password.help")}</p>
          <PasswordForm
            action={changerMotDePasse}
            email={session.user.email}
            espaceClientId={session.client.id}
            minLength={PASSWORD_MIN_LENGTH}
            locale={locale}
          />
        </section>
      )}
    </EspaceClient>
  );
}
