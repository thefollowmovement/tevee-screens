import type { Metadata } from "next";
import Link from "next/link";
import { EspaceClient } from "@/components/espace-shell";
import { DEFAULT_LOCALE, interpolateParts, translate, translator, type Translator } from "@/i18n";
import { loadClientAlerts, type ClientAlertView } from "@/server/alerts/view";
import { requireClientSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translate(await getRequestLocale(), "meta.alerts") };
}

/**
 * Alertes du commerce : en cours, puis résolues depuis 7 jours. Uniquement
 * celles de ce commerce (garde d'accès), jamais les alertes réservées à
 * l'équipe Tevee ; textes tirés d'une liste fermée (pas de jargon technique).
 */
export default async function AlertesPage() {
  const session = await requireClientSpace();
  // Langue de la personne connectée (T16b1) : textes des alertes fabriqués par sorte + paramètres.
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = translator(locale);
  const alerts = await loadClientAlerts(session.ctx, new Date(), { locale });

  return (
    <EspaceClient session={session}>
      <header className="flex flex-col gap-1.5">
        <h1 className="text-3xl font-bold tracking-tight text-prune-noir md:text-4xl">{t("alerts.title")}</h1>
        <p className="text-[15px] text-[#5E4F59]">
          {t("alerts.parisTime")}{" "}
          <Link
            href="/ecrans"
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
          >
            {t("alerts.back")}
          </Link>
        </p>
      </header>

      {/* Un seul conteneur nommé (pas de role="alert" : rien n'est lu d'un coup au chargement). */}
      <div role="region" aria-label={t("alerts.region")} className="flex flex-col gap-6">
        <section aria-labelledby="alertes-en-cours" className="flex flex-col gap-3">
          <h2 id="alertes-en-cours" className="text-xl font-bold">
            {t("alerts.open")}
          </h2>
          {alerts.open.length === 0 ? (
            <p data-testid="aucune-alerte" className="rounded-xl bg-creme px-4 py-3 text-prune">
              {t("alerts.none")}
            </p>
          ) : (
            <ul className="flex flex-col gap-3">
              {alerts.open.map((alert) => (
                <AlertItem key={alert.id} alert={alert} t={t} />
              ))}
            </ul>
          )}
        </section>

        {alerts.recent.length > 0 && (
          <section aria-labelledby="alertes-recentes" className="flex flex-col gap-3">
            <h2 id="alertes-recentes" className="text-xl font-bold">
              {t("alerts.recent")}
            </h2>
            <ul className="flex flex-col gap-3">
              {alerts.recent.map((alert) => (
                <AlertItem key={alert.id} alert={alert} t={t} />
              ))}
            </ul>
          </section>
        )}
      </div>
    </EspaceClient>
  );
}

function AlertItem({ alert, t }: { alert: ClientAlertView; t: Translator }) {
  const resolved = alert.resolvedAt !== null;
  return (
    <li
      data-testid="alerte-client"
      data-type={alert.type}
      className={`flex flex-col gap-1.5 rounded-2xl border px-5 py-4 ${
        resolved ? "border-[#ECE1E6] bg-white text-[#5E4F59]" : "border-[#F6C4BE] bg-[#FDE7E4] text-[#8F1A10]"
      }`}
    >
      <p className="min-w-0 text-[15px] font-semibold wrap-anywhere">{alert.text}</p>
      <p className="text-[13px]">
        {interpolateParts(t("alerts.since", { date: "{date}" }), {
          date: <time key="ouverte" dateTime={alert.openedAtIso}>{alert.openedAt}</time>,
        })}
        {resolved && alert.resolvedAtIso && " "}
        {resolved &&
          alert.resolvedAtIso &&
          interpolateParts(t("alerts.resolvedOn", { date: "{date}" }), {
            date: <time key="resolue" dateTime={alert.resolvedAtIso}>{alert.resolvedAt}</time>,
          })}
      </p>
      {alert.href && !resolved && (
        <Link
          href={alert.href}
          className="inline-flex min-h-11 items-center self-start text-sm font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
        >
          {alert.href === "/mediatheque" ? t("alerts.openMedia") : t("alerts.openScreen")}
        </Link>
      )}
    </li>
  );
}
