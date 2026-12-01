import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { DEFAULT_LOCALE, interpolateParts, type Locale } from "@/i18n";
import { adminTemplate, adminTranslator, srName } from "@/i18n/admin";
import { ADMIN_ALERT_FILTERS, type AdminAlertView } from "@/server/alerts/view";
import { alertTypeLabel } from "@/server/alerts/types";
import { marquerAlerteTraitee, ouvrirEspace } from "./actions";
import { ParisTime } from "./paris-time";

/**
 * Alertes ouvertes, pour l'équipe Tevee (page /admin) : filtre par type,
 * détail technique (texte affiché tel quel, échappé par React), « Marquer
 * comme traitée » et « Ouvrir l'espace » du client concerné.
 */
export function AlertesSection({
  alerts,
  totalOpen,
  type,
  locale = DEFAULT_LOCALE,
}: {
  alerts: AdminAlertView[];
  totalOpen: number;
  /** Filtre en cours (type d'alerte), ou undefined pour toutes. */
  type: string | undefined;
  /** Langue de l'admin connecté (T16c1). */
  locale?: Locale;
}) {
  const t = adminTranslator(locale);
  const filters: { value: string | undefined; label: string }[] = [
    { value: undefined, label: t("admin.alerts.all") },
    ...ADMIN_ALERT_FILTERS.map((value) => ({ value, label: alertTypeLabel(value, locale) })),
  ];
  const title = interpolateParts<ReactNode>(adminTemplate(locale, "admin.alerts.title"), {
    count: <span data-testid="total-alertes">({totalOpen})</span>,
  });
  return (
    // Un seul conteneur nommé, sans role="alert" (rien n'est lu d'un coup au chargement).
    <section id="alertes" role="region" aria-label={t("admin.alerts.region")} className="flex flex-col gap-3">
      <h2 className="text-2xl font-bold text-prune">
        {title.map((part, i) => (
          <Fragment key={i}>{part}</Fragment>
        ))}
      </h2>
      <nav aria-label={t("admin.alerts.filter")}>
        <ul className="flex flex-wrap gap-2">
          {filters.map((f) => {
            const current = f.value === type;
            return (
              <li key={f.label}>
                <Link
                  href={f.value ? `/admin?type=${f.value}#alertes` : "/admin#alertes"}
                  aria-current={current ? "page" : undefined}
                  className={`inline-flex min-h-11 items-center rounded-lg border-2 px-4 font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir ${
                    current ? "border-prune-noir bg-prune-noir text-creme" : "border-prune-noir/30 text-prune-noir hover:bg-creme"
                  }`}
                >
                  {f.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
      {alerts.length === 0 ? (
        <p data-testid="aucune-alerte-admin" className="rounded-xl bg-creme px-4 py-3 text-prune">
          {type ? t("admin.alerts.noneOfType") : t("admin.alerts.none")}
        </p>
      ) : (
        <ul className="flex flex-col gap-3" aria-label={t("admin.alerts.list")}>
          {alerts.map((a) => (
            <li
              key={a.id}
              data-testid="alerte-admin"
              data-type={a.type}
              className="flex flex-col gap-3 rounded-2xl bg-white px-5 py-4 shadow-sm"
            >
              <div className="flex flex-col gap-1">
                <p className="font-semibold wrap-anywhere text-prune-noir">
                  {a.typeLabel}
                  {a.level === "critical" && t("admin.alerts.critical")}
                  {a.adminOnly && t("admin.alerts.teamOnly")}
                  {" — "}
                  {a.clientName ?? t("admin.alerts.noClient")}
                </p>
                {a.target && <p className="text-sm wrap-anywhere text-prune/80">{a.target}</p>}
                <p className="text-sm text-prune/80">
                  <ParisTime
                    locale={locale}
                    text={a.openedAt}
                    iso={a.openedAtIso}
                    template="admin.alerts.openedAt"
                    parentheses={false}
                  />
                  {a.emailed ? t("admin.alerts.emailed") : ""}
                </p>
                <details className="text-sm text-prune/90">
                  <summary className="flex min-h-11 cursor-pointer items-center font-semibold">
                    {t("admin.technicalDetail")}
                  </summary>
                  <p data-testid="detail-technique" className="break-words whitespace-pre-wrap">
                    {a.message}
                  </p>
                  <p className="font-mono text-xs break-all text-prune/70">{a.details}</p>
                </details>
              </div>
              <div className="flex flex-wrap gap-2.5">
                <form action={marquerAlerteTraitee}>
                  <input type="hidden" name="alertId" value={a.id} />
                  {type && <input type="hidden" name="type" value={type} />}
                  <button
                    type="submit"
                    className="min-h-11 rounded-lg bg-prune-noir px-5 font-semibold text-creme hover:bg-prune focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-rose"
                  >
                    {t("admin.alerts.markHandled")}
                    <span className="sr-only">
                      {srName(locale, a.typeLabel)}
                      {a.target ? `, ${a.target}` : ""}
                    </span>
                  </button>
                </form>
                {a.clientId && (
                  <form action={ouvrirEspace}>
                    <input type="hidden" name="clientId" value={a.clientId} />
                    <button
                      type="submit"
                      className="min-h-11 rounded-lg border-2 border-prune-noir px-5 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
                    >
                      {t("admin.alerts.openSpace")}
                      <span className="sr-only">{srName(locale, a.clientName ?? "")}</span>
                    </button>
                  </form>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
