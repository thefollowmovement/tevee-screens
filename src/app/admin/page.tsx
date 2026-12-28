import type { Metadata } from "next";
import Link from "next/link";
import { Fragment, type ReactNode } from "react";
import { AutoRefresh } from "@/components/auto-refresh";
import { DEFAULT_LOCALE, interpolateParts, translate, type Locale } from "@/i18n";
import { adminTemplate, adminTranslator, srName, translateAdmin, translateAdminPlural, type AdminKey } from "@/i18n/admin";
import { loadAdminOverview, type AdminClientRow } from "@/server/admin/overview";
import { requireAdminSpace } from "@/server/auth/next";
import { loadAdminAlerts } from "@/server/alerts/view";
import { listBlockedDeletions } from "@/server/media/library";
import { getDataAccess } from "@/server/auth";
import { getRequestLocale } from "@/server/i18n/request";
import type { ServiceStatus } from "@/server/health/rules";
import { formatPeriodDate } from "@/server/publish/period";
import { formatDuration } from "@/server/screens/format";
import { debloquerMedia, ouvrirEspace } from "./actions";
import { AlertesSection } from "./alertes-section";
import { ChangeEmailButton } from "./clients/adresse-email";
import { BaseCompatible } from "./base-compatible";
import { AssignForm } from "./ecrans/formulaires";
import { EtatSauvegarde } from "./etat-sauvegarde";
import { EtatService } from "./etat-service";
import { nameWrap } from "./name-wrap";
import { ParisTime } from "./paris-time";
import { card, darkButton, notice, roseButton } from "./styles";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translateAdmin(await getRequestLocale(), "admin.meta.overview") };
}

/** Erreurs annoncées par l'adresse (`?erreur=…`), traduites dans la langue de l'admin. */
const ERRORS: Record<string, (locale: Locale) => string> = {
  "client-introuvable": (l) => translateAdmin(l, "admin.overview.error.clientNotFound"),
  "autre-onglet": (l) => translate(l, "error.otherTab"),
  "media-introuvable": (l) => translateAdmin(l, "admin.overview.error.mediaNotFound"),
  "suppression-active": (l) => translateAdmin(l, "admin.overview.error.deletionActive"),
  "alerte-introuvable": (l) => translateAdmin(l, "admin.overview.error.alertNotFound"),
};


/** Recherche de client : texte simple, borné (sinon ignorée). */
function searchTerm(q: unknown): string {
  if (typeof q !== "string") return "";
  const term = q.trim();
  return term.length > 100 || /[\u0000-\u001f\u007f]/.test(term) ? "" : term;
}

function normalize(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLocaleLowerCase("fr");
}

export default async function AdminPage({ searchParams }: PageProps<"/admin">) {
  const session = await requireAdminSpace();
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = adminTranslator(locale);
  const { erreur, media, alerte, type, q } = await searchParams;
  const now = new Date();
  const alertType = typeof type === "string" ? type : undefined;
  const [alertsData, overview, blocked, allClients, serviceState, databaseProblems] = await Promise.all([
    loadAdminAlerts(session.ctx, { type: alertType, locale }),
    loadAdminOverview(session.ctx, now, { locale }),
    listBlockedDeletions(session.ctx),
    getDataAccess().clients.list(session.ctx),
    getDataAccess().serviceState.get(session.ctx),
    // T14zd : lue à chaque affichage ; panne → liste vide (rien d'affiché).
    getDataAccess().databaseCompatibility.problems(session.ctx),
  ]);
  const clientName = new Map(allClients.map((c) => [c.id, c.name]));
  const term = searchTerm(q);
  const shownClients = term
    ? overview.clients.filter((c) => normalize(`${c.name} ${c.city ?? ""}`).includes(normalize(term)))
    : overview.clients;
  const error = typeof erreur === "string" && Object.hasOwn(ERRORS, erreur) ? ERRORS[erreur]!(locale) : null;
  const blockedText = interpolateParts<ReactNode>(adminTemplate(locale, "admin.overview.blocked.text"), {
    check: <strong>{t("admin.overview.blocked.check")}</strong>,
  });
  const { kpis } = overview;

  return (
    <>
      {overview.preparations.some((s) => s.latestJob?.active) && <AutoRefresh active intervalMs={5000} />}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-3xl font-bold tracking-tight text-prune md:text-4xl">{t("admin.overview.title")}</h1>
          <p className="text-prune/75">{t("admin.overview.intro")}</p>
        </div>
        <Link href="/admin/clients#nouveau-client" className={`${roseButton} border-2 border-prune-noir`}>
          {t("admin.overview.newClient")}
        </Link>
      </header>

      <ServiceNotice service={overview.service} now={now} locale={locale} />
      <EtatService state={serviceState} service={overview.service} now={now} locale={locale} />
      <EtatSauvegarde state={serviceState} service={overview.service} now={now} locale={locale} />
      <BaseCompatible problems={databaseProblems} locale={locale} />

      {error && (
        <p role="alert" className={notice}>
          {error}
        </p>
      )}
      {alerte === "traitee" && (
        <p role="status" className={notice}>
          {t("admin.overview.alertHandled")}
        </p>
      )}
      {media === "debloque" && (
        <p role="status" className={notice}>
          {t("admin.overview.mediaUnblocked")}
        </p>
      )}

      <section aria-label={t("admin.overview.kpis")} className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <Kpi locale={locale} label="admin.overview.kpi.activeClients" value={kpis.activeClients} />
        <Kpi locale={locale} label="admin.overview.kpi.managedScreens" value={kpis.managedScreens} />
        <Kpi locale={locale} label="admin.overview.kpi.onlineUpToDate" value={overview.statesKnown ? kpis.onlineUpToDate : null} tone="text-[#17613A]" />
        <Kpi
          locale={locale}
          label="admin.overview.kpi.offline"
          value={overview.statesKnown ? kpis.offline : null}
          tone="text-[#A11A10]"
          border={overview.statesKnown && kpis.offline > 0 ? "border-[#F2B8B1]" : undefined}
        />
        <Kpi locale={locale} label="admin.overview.kpi.unassigned" value={kpis.unassigned} tone="text-[#7A4300]" />
        <Kpi
          locale={locale}
          label="admin.overview.kpi.openAlerts"
          value={alertsData.totalOpen}
          tone={alertsData.totalOpen > 0 ? "text-[#A11A10]" : undefined}
        />
      </section>

      <div className="flex flex-wrap items-start gap-6">
        <section aria-labelledby="titre-clients" className={`${card} flex min-w-0 flex-[3_1_36rem] flex-col gap-3`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="titre-clients" className="text-xl font-bold text-prune-noir">
              {translate(locale, "nav.admin.clients")}
            </h2>
            <form method="get" action="/admin" role="search" className="flex flex-wrap items-center gap-2">
              <label htmlFor="recherche-client" className="sr-only">
                {t("admin.overview.search")}
              </label>
              <input
                id="recherche-client"
                type="search"
                name="q"
                defaultValue={term}
                placeholder={t("admin.overview.search")}
                maxLength={100}
                className="min-h-11 rounded-xl border border-prune/25 bg-white px-3 text-base text-prune-noir focus-visible:outline-2 focus-visible:outline-prune-noir"
              />
              <button
                type="submit"
                className="min-h-11 rounded-xl border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
              >
                {t("admin.overview.searchButton")}
              </button>
            </form>
          </div>
          {overview.clients.length === 0 ? (
            <p className="text-prune/80">{t("admin.overview.noClients")}</p>
          ) : shownClients.length === 0 ? (
            <p className="text-prune/80">{t("admin.overview.noMatch", { term })}</p>
          ) : (
            <ClientsTable clients={shownClients} openAlerts={alertsData.openByClient} locale={locale} />
          )}
        </section>

        <aside className="flex min-w-0 flex-[2_1_20rem] flex-col gap-6">
          <section
            aria-labelledby="titre-nouveaux-ecrans"
            className={`${card} flex flex-col gap-4 ${overview.unassigned.length > 0 ? "border-2 border-[#E9C68A]" : ""}`}
          >
            <h2 id="titre-nouveaux-ecrans" className="text-xl font-bold text-prune-noir">
              {t("admin.overview.newScreens", { count: overview.unassigned.length })}
            </h2>
            {overview.unassigned.length === 0 ? (
              <p className="text-prune/80">{t("admin.overview.noNewScreens")}</p>
            ) : (
              <ul className="flex flex-col gap-5" aria-label={t("admin.overview.screensToAssign")}>
                {overview.unassigned.map((s) => (
                  <li key={s.id} data-testid="ecran-detecte" className="flex flex-col gap-3 border-t border-prune/10 pt-4 first:border-t-0 first:pt-0">
                    <div className="flex flex-col gap-0.5">
                      <p className="font-semibold break-words text-prune-noir">{t("admin.quoted", { name: s.name })}</p>
                      <p className="text-sm text-prune/75">
                        {t("admin.screenLine", { id: s.xiboDisplayId, state: s.stateLabel, lastContact: s.lastContact })}
                        {s.lastSeenAt && s.lastSeenAtIso && (
                          <>
                            {" "}
                            <ParisTime locale={locale} text={s.lastSeenAt} iso={s.lastSeenAtIso} />
                          </>
                        )}
                      </p>
                      {s.latestJob?.active && (
                        <p className="text-sm font-semibold text-prune-noir">{s.latestJob.title}</p>
                      )}
                    </div>
                    {s.deletion ? (
                      // T108b : écran en cours de suppression, plus attribuable ; le suivi est sur sa page.
                      <div data-testid="suppression-ecran" data-etat={s.deletion} className="flex flex-col gap-1">
                        <p
                          className={`text-sm font-medium wrap-anywhere text-prune-noir ${s.deletion === "failed" ? "rounded-lg bg-rose/15 px-3 py-2" : ""}`}
                        >
                          {t(s.deletion === "failed" ? "admin.screen.deleteFailed" : "admin.screen.deleting")}
                        </p>
                        <Link
                          href={`/admin/ecrans/${encodeURIComponent(s.id)}`}
                          className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline"
                        >
                          {t("admin.overview.viewProgress")}
                          <span className="sr-only">{srName(locale, s.name)}</span>
                        </Link>
                      </div>
                    ) : (
                      <AssignForm
                        expected={{ screenId: s.id, clientId: null, latestJobId: s.latestJobId }}
                        screenName={s.name}
                        defaultName={s.name}
                        clients={overview.assignableClients}
                        submitLabel={t("admin.overview.assignSubmit")}
                        help={t("admin.overview.assignHelp")}
                        locale={locale}
                      />
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          {overview.preparations.length > 0 && (
            <section aria-labelledby="titre-preparations" className={`${card} flex flex-col gap-3`}>
              <h2 id="titre-preparations" className="text-xl font-bold text-prune-noir">
                {t("admin.overview.preparations")}
              </h2>
              <ul className="flex flex-col gap-3" aria-label={t("admin.overview.preparationsList")}>
                {overview.preparations.map((s) => (
                  <li
                    key={s.id}
                    data-testid="preparation"
                    data-etat={s.latestJob!.state}
                    className={`flex flex-col gap-2 rounded-xl p-3 ${s.latestJob!.state === "failed" ? "bg-[#FDE7E4]" : "bg-creme"}`}
                  >
                    <p className="font-semibold break-words text-prune-noir">
                      {s.name} — {s.clientName ?? t("admin.overview.unassignedClient")}
                    </p>
                    <p className="text-sm text-prune-noir">{s.latestJob!.title}</p>
                    <Link
                      href={`/admin/ecrans/${encodeURIComponent(s.id)}`}
                      className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline"
                    >
                      {t("admin.overview.viewProgress")}
                      <span className="sr-only">{srName(locale, s.name)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </aside>
      </div>

      <AlertesSection alerts={alertsData.alerts} totalOpen={alertsData.totalOpen} type={alertsData.type} locale={locale} />

      {blocked.length > 0 && (
        <section aria-labelledby="medias-bloques" className="flex flex-col gap-3">
          <h2 id="medias-bloques" className="text-2xl font-bold text-prune">
            {t("admin.overview.blocked.title")}
          </h2>
          <p className="text-prune/80">
            {blockedText.map((part, i) => (
              <Fragment key={i}>{part}</Fragment>
            ))}
          </p>
          <ul className="flex flex-col gap-3" aria-label={t("admin.overview.blocked.list")}>
            {blocked.map((m) => (
              <li
                key={m.id}
                className="flex flex-col gap-3 rounded-2xl bg-white px-5 py-4 shadow-sm sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="font-semibold break-words text-prune-noir">{m.name}</p>
                  <p className="text-prune/75">
                    {clientName.get(m.clientId) ?? t("admin.unknownClient")} ·{" "}
                    {t("admin.overview.blocked.xiboName", { id: m.id })}
                  </p>
                  {/* Texte brut écrit par le worker : dans le détail technique, comme ailleurs (T16c1). */}
                  {m.lastError && (
                    <details className="text-sm text-prune/75">
                      <summary className="flex min-h-11 cursor-pointer items-center font-semibold">
                        {t("admin.technicalDetail")}
                      </summary>
                      <p className="break-words whitespace-pre-wrap">{m.lastError}</p>
                    </details>
                  )}
                </div>
                <form action={debloquerMedia}>
                  <input type="hidden" name="mediaId" value={m.id} />
                  <button
                    type="submit"
                    className="min-h-11 rounded-lg border-2 border-prune-noir px-5 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
                  >
                    {t("admin.overview.blocked.unblock")}
                    <span className="sr-only">{srName(locale, m.name)}</span>
                  </button>
                </form>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* T151b : son propre compte (adresse e-mail, avec son mot de passe actuel). */}
      <section aria-labelledby="mon-compte" className={`${card} flex flex-col gap-3`} data-testid="mon-compte">
        <h2 id="mon-compte" className="text-xl font-bold text-prune-noir">
          {t("admin.myAccount.title")}
        </h2>
        <p className="break-all text-prune/80">{t("admin.myAccount.email", { email: session.user.email })}</p>
        <ChangeEmailButton own user={{ id: session.user.id, name: session.user.name }} locale={locale} />
      </section>
    </>
  );
}

/** Le programme de fond ou Xibo ne répond plus (T65) ; rien si tout va bien. */
function ServiceNotice({ service, now, locale }: { service: ServiceStatus; now: Date; locale: Locale }) {
  const t = adminTranslator(locale);
  if (service.kind === "ok") return null;
  if (service.kind === "never_started") {
    return (
      <p data-testid="service-jamais-demarre" className="text-sm text-prune/75">
        {t("admin.service.neverStarted")}
      </p>
    );
  }
  const duration = service.since ? formatDuration(now.getTime() - service.since.getTime(), locale) : null;
  const silent = service.kind === "worker_silent";
  return (
    <div
      role="alert"
      data-testid="service-en-panne"
      data-etat={service.kind}
      className="flex flex-col gap-1 rounded-2xl border border-[#F6C4BE] bg-[#FDE7E4] px-5 py-4 text-[#8F1A10]"
    >
      <p className="font-bold">
        {duration === null
          ? t("admin.service.xiboNeverReached")
          : t(silent ? "admin.service.workerSilent" : "admin.service.xiboUnreachable", { duration })}
      </p>
      <p>{t(silent ? "admin.service.workerSilentHelp" : "admin.service.xiboUnreachableHelp")}</p>
    </div>
  );
}

function Kpi({
  locale,
  label: labelKey,
  value,
  tone,
  border,
}: {
  locale: Locale;
  label: AdminKey;
  /** Nul : inconnu (T65), affiché « — ». */
  value: number | null;
  tone?: string;
  border?: string;
}) {
  const label = adminTemplate(locale, labelKey);
  return (
    <div className={`flex flex-col gap-1 rounded-2xl border bg-white p-4 ${border ?? "border-prune/10"}`}>
      <span className="text-sm text-prune/75">{label}</span>
      {/* Identifiant de test : libellé français, le même dans les deux langues. */}
      <strong className={`text-3xl font-bold ${tone ?? "text-prune-noir"}`} data-testid={`kpi-${adminTemplate("fr", labelKey)}`}>
        {value ?? (
          <>
            <span aria-hidden="true">—</span>
            <span className="sr-only">{translateAdmin(locale, "admin.screenState.unknown")}</span>
          </>
        )}
      </strong>
    </div>
  );
}

/** État d'un client en une étiquette (jamais une couleur seule). */
function StateBadge({ row, locale }: { row: AdminClientRow; locale: Locale }) {
  const problems = row.offlineCount + row.missingCount;
  if (row.screenCount === 0) {
    return (
      <span className="rounded-full bg-prune/10 px-2.5 py-1 text-xs font-semibold text-prune">
        {translateAdmin(locale, "admin.overview.badge.noScreens")}
      </span>
    );
  }
  if (problems === 0 && row.unknownCount > 0) {
    return (
      <span className="rounded-full bg-prune/10 px-2.5 py-1 text-xs font-semibold text-prune">
        {translateAdminPlural(locale, "admin.overview.badge.unknown", row.unknownCount)}
      </span>
    );
  }
  if (problems === 0) {
    return (
      <span className="rounded-full bg-[#E2F3E6] px-2.5 py-1 text-xs font-semibold text-[#17613A]">
        {translateAdmin(locale, "admin.overview.badge.allGood")}
      </span>
    );
  }
  const parts = [
    row.offlineCount > 0 ? translateAdminPlural(locale, "admin.overview.badge.offline", row.offlineCount) : null,
    row.missingCount > 0 ? translateAdminPlural(locale, "admin.overview.badge.missing", row.missingCount) : null,
    row.unknownCount > 0 ? translateAdminPlural(locale, "admin.overview.badge.unknown", row.unknownCount) : null,
  ].filter(Boolean);
  return (
    <span className="rounded-full bg-[#FDE7E4] px-2.5 py-1 text-xs font-semibold text-[#A11A10]">{parts.join(" · ")}</span>
  );
}

/** Tableau des clients ; sous 640 px, chaque ligne devient une carte. */
function ClientsTable({
  clients,
  openAlerts,
  locale,
}: {
  clients: AdminClientRow[];
  openAlerts: Map<string | null, number>;
  locale: Locale;
}) {
  const t = adminTranslator(locale);
  const cell = "px-2 py-3 align-middle max-sm:px-0 max-sm:py-1";
  const mobileLabel = "font-semibold sm:hidden";
  return (
    <table className="w-full border-collapse text-sm max-sm:block" aria-labelledby="titre-clients">
      <thead className="max-sm:sr-only">
        <tr className="border-b border-prune/10 text-left text-prune/75">
          <th scope="col" className="px-2 py-2 font-semibold">
            {t("admin.overview.col.client")}
          </th>
          <th scope="col" className="px-2 py-2 font-semibold">
            {t("admin.overview.col.screens")}
          </th>
          <th scope="col" className="px-2 py-2 font-semibold">
            {t("admin.overview.col.state")}
          </th>
          <th scope="col" className="px-2 py-2 font-semibold">
            {t("admin.overview.col.lastPublished")}
          </th>
          <th scope="col" className="px-2 py-2 font-semibold">
            <span className="sr-only">{t("admin.overview.col.actions")}</span>
          </th>
        </tr>
      </thead>
      <tbody className="max-sm:flex max-sm:flex-col max-sm:gap-3">
        {clients.map((c) => (
          <tr
            key={c.id}
            data-testid="ligne-client"
            className="border-b border-prune/5 max-sm:flex max-sm:flex-col max-sm:rounded-2xl max-sm:border max-sm:border-prune/10 max-sm:p-4"
          >
            <td className={cell}>
              <strong className={`text-base ${nameWrap(c.name)} text-prune-noir`}>{c.name}</strong>
              <br />
              <span className="text-prune/75">
                {[c.city, translateAdminPlural(locale, "admin.overview.users", c.userCount)].filter(Boolean).join(" · ")}
              </span>
              <br />
              <span data-testid="alertes-client" className="text-prune/75">
                {alertCount(openAlerts.get(c.id) ?? 0, locale)}
              </span>
            </td>
            <td className={cell}>
              <span className={mobileLabel}>{t("admin.overview.label.screens")} </span>
              {c.screenCount}
            </td>
            <td className={cell}>
              <span className={mobileLabel}>{t("admin.overview.label.state")} </span>
              <StateBadge row={c} locale={locale} />
            </td>
            <td className={cell}>
              <span className={mobileLabel}>{t("admin.overview.label.lastPublished")} </span>
              <span data-testid="derniere-publication">
                {c.lastPublishedAt ? (
                  <time dateTime={c.lastPublishedAt.toISOString()}>{formatPeriodDate(c.lastPublishedAt, locale)}</time>
                ) : (
                  t("admin.overview.never")
                )}
                {c.lastPublishedBy && (
                  <span data-testid="publie-par" className={`block text-prune/75 ${nameWrap(c.lastPublishedBy.name)}`}>
                    {t(c.lastPublishedBy.team ? "admin.overview.publishedByTeam" : "admin.overview.publishedBy", {
                      name: c.lastPublishedBy.name,
                    })}
                  </span>
                )}
              </span>
            </td>
            <td className={`${cell} sm:text-right`}>
              <div className="flex flex-wrap gap-2 sm:justify-end max-sm:pt-2">
                <form action={ouvrirEspace}>
                  <input type="hidden" name="clientId" value={c.id} />
                  <button type="submit" className={`${darkButton} min-h-11 whitespace-nowrap`}>
                    {t("admin.openSpace")}
                    <span className="sr-only">{srName(locale, c.name)}</span>
                  </button>
                </form>
                <Link
                  href={`/admin/clients/${encodeURIComponent(c.id)}`}
                  className="inline-flex min-h-11 items-center justify-center rounded-xl border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
                >
                  {t("admin.manage")}
                  <span className="sr-only">{srName(locale, c.name)}</span>
                </Link>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function alertCount(n: number, locale: Locale): string {
  if (n === 0) return translateAdmin(locale, "admin.overview.noOpenAlerts");
  return translateAdminPlural(locale, "admin.overview.openAlerts", n);
}
