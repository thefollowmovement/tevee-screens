import type { Metadata } from "next";
import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { AutoRefresh } from "@/components/auto-refresh";
import { DEFAULT_LOCALE, interpolateParts, type Locale } from "@/i18n";
import { adminTemplate, adminTranslator, translateAdmin } from "@/i18n/admin";
import { DRIFTS_PAGE_LIMIT, loadDriftsPage, type DriftScreenGroup } from "@/server/admin/drifts";
import { parisTimeTemplate } from "@/server/admin/format";
import { requireAdminSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";
import { card } from "../styles";
import { ReverifierButton } from "./reverifier";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translateAdmin(await getRequestLocale(), "admin.meta.drifts") };
}

const LEVEL_BADGE: Record<string, string> = {
  critical: "border-[#F2B8B1] bg-[#FDE7E4]",
  warning: "border-[#E9C68A] bg-creme",
};

const CHECK_TONE: Record<string, string> = {
  clean: "bg-[#E2F3E6]",
  failed: "bg-[#FDE7E4]",
};

/**
 * Équipe Tevee : écarts ouverts entre ce que Tevee a publié et ce que Xibo
 * contient (vérification automatique toutes les 15 min par défaut), regroupés
 * par écran, avec « Revérifier » par écran.
 */
export default async function AdminDriftsPage() {
  const session = await requireAdminSpace();
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = adminTranslator(locale);
  const now = new Date();
  const { groups, openCount, checking, truncated, incomplete } = await loadDriftsPage(session.ctx, now, { locale });

  return (
    <>
      {checking && <AutoRefresh active />}
      <header className="flex flex-col gap-1">
        <h1 className="text-3xl font-bold tracking-tight text-prune">{t("admin.drifts.title")}</h1>
        <p className="text-prune/80">{t("admin.drifts.intro")}</p>
      </header>
      {/* Jamais « Xibo correspond » au-dessus d'une carte « vérification partielle » ou « impossible ». */}
      {openCount === 0 && !incomplete && (
        <p data-testid="aucun-ecart" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          {t("admin.drifts.none")}
        </p>
      )}
      {truncated && (
        <p role="status" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          {t("admin.drifts.truncated", { limit: DRIFTS_PAGE_LIMIT })}
        </p>
      )}
      {groups.length > 0 && (
        <ul className="flex flex-col gap-4" aria-label={t("admin.drifts.byScreen")}>
          {groups.map((g) => (
            <ScreenCard key={g.screenId} group={g} locale={locale} />
          ))}
        </ul>
      )}
    </>
  );
}

function ScreenCard({ group: g, locale }: { group: DriftScreenGroup; locale: Locale }) {
  const t = adminTranslator(locale);
  const titleId = `ecran-${g.screenId}`;
  const clientLine = interpolateParts<ReactNode>(adminTemplate(locale, "admin.drifts.client"), {
    name: <span className="font-semibold">{g.clientName}</span>,
  });
  return (
    <li data-testid="ecart-ecran" data-ecran={g.screenId} className={`${card} flex min-w-0 flex-col gap-3`}>
      <section aria-labelledby={titleId} className="flex min-w-0 flex-col gap-3">
        <header className="flex min-w-0 flex-col gap-1">
          <h2 id={titleId} className="text-xl font-bold wrap-anywhere text-prune-noir">
            {g.href ? (
              <Link href={g.href} className="inline-flex min-h-11 items-center underline">
                {g.screenName}
              </Link>
            ) : (
              g.screenName
            )}
          </h2>
          <p className="break-words text-sm text-prune/80">
            {clientLine.map((part, i) => (
              <Fragment key={i}>{part}</Fragment>
            ))}
            {g.restaurantName && t("admin.restaurantSuffix", { name: g.restaurantName })}
          </p>
        </header>
        {g.drifts.length === 0 ? (
          <p className="text-prune/80">{t("admin.drifts.noneOnScreen")}</p>
        ) : (
          <ul className="flex flex-col gap-2" aria-label={t("admin.drifts.ofScreen", { name: g.screenName })}>
            {g.drifts.map((d) => (
              <li
                key={d.id}
                data-testid="ecart"
                data-niveau={d.level}
                className={`flex min-w-0 flex-col gap-1 rounded-xl border-2 p-3 text-prune-noir ${LEVEL_BADGE[d.level] ?? "border-prune/20"}`}
              >
                <p className="text-sm font-bold uppercase tracking-wide">{d.levelLabel}</p>
                <p className="break-words font-medium">{d.text}</p>
                <p className="text-sm text-prune/90">
                  {interpolateParts<ReactNode>(parisTimeTemplate(locale, "admin.drifts.since", new Date(d.openedAtIso)), {
                    time: <time dateTime={d.openedAtIso}>{d.openedAt}</time>,
                    since: d.since,
                  }).map((part, i) => (
                    <Fragment key={i}>{part}</Fragment>
                  ))}
                </p>
                <details className="text-sm text-prune/90">
                  <summary className="flex min-h-11 cursor-pointer items-center font-semibold">
                    {t("admin.technicalDetail")}
                  </summary>
                  <p className="whitespace-pre-wrap break-words">{d.technical}</p>
                </details>
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          {/* Écran introuvable (supprimé) : rien à revérifier. */}
          {g.href && (
            <ReverifierButton
              screenId={g.screenId}
              screenName={g.screenName}
              disabled={g.check?.active === true}
              locale={locale}
            />
          )}
          {g.check && (
            <p
              role="status"
              data-testid="resultat-verification"
              data-etat={g.check.state}
              className={`rounded-lg px-3 py-2 text-sm font-medium text-prune-noir ${CHECK_TONE[g.check.state] ?? "bg-creme"}`}
            >
              {g.check.text}
            </p>
          )}
        </div>
      </section>
    </li>
  );
}
