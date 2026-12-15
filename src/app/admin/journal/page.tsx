import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DEFAULT_LOCALE, translate } from "@/i18n";
import { adminTranslator, translateAdmin, translateAdminPlural } from "@/i18n/admin";
import { adminDateTime } from "@/server/admin/format";
import { AccessDeniedError, clampPage, getDataAccess, NotFoundError } from "@/server/auth";
import { requireAdminSpace } from "@/server/auth/next";
import { getRequestLocale } from "@/server/i18n/request";
import { withRepeatedHourSeason } from "@/server/publish/period";
import { truncateGraphemes } from "@/server/text";
import { auditActionLabel, auditDetailsForDisplay } from "./labels";

export async function generateMetadata(): Promise<Metadata> {
  return { title: translateAdmin(await getRequestLocale(), "admin.meta.log") };
}

const PAGE_SIZE = 50;
/** Détails affichés : 300 unités au plus, coupés sans casser un emoji (T14p). */
const DETAILS_MAX_LENGTH = 300;

/** Premier paramètre d'URL sous forme de texte (ou undefined). */
function param(value: string | string[] | undefined): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === "string" && v !== "" ? v : undefined;
}

/**
 * Journal d'audit, réservé à l'équipe Tevee hors de l'espace d'un client
 * (client : 404 ; admin dans un espace : renvoyé vers /ecrans par la garde de
 * page, et refusé par la garde des données). Pagination et filtres côté
 * serveur. Tout le texte (noms, actions, détails) est affiché échappé par React.
 */
export default async function JournalPage({ searchParams }: PageProps<"/admin/journal">) {
  const session = await requireAdminSpace();
  const locale = session.user.locale ?? DEFAULT_LOCALE;
  const t = adminTranslator(locale);
  const sp = await searchParams;
  const clientId = param(sp.client);
  const action = param(sp.action);
  const page = clampPage(param(sp.page));
  const data = getDataAccess();

  let result;
  try {
    result = await data.auditLog.search(session.ctx, { clientId, action, page, pageSize: PAGE_SIZE });
  } catch (error) {
    if (error instanceof AccessDeniedError) notFound();
    // Identifiant de client mal formé dans l'URL : aucun résultat plutôt qu'une erreur.
    if (!(error instanceof NotFoundError)) throw error;
    result = { rows: [], total: 0, page, pageSize: PAGE_SIZE };
  }
  const [allClients, actions] = await Promise.all([data.clients.list(session.ctx), data.auditLog.actions(session.ctx)]);
  const pages = Math.max(1, Math.ceil(result.total / result.pageSize));

  const href = (p: number) => {
    const q = new URLSearchParams();
    if (clientId) q.set("client", clientId);
    if (action) q.set("action", action);
    if (p > 1) q.set("page", String(p));
    const s = q.toString();
    return s ? `/admin/journal?${s}` : "/admin/journal";
  };

  return (
    <>
      <h1 className="text-3xl font-bold tracking-tight text-prune">{t("admin.log.title")}</h1>
      <p className="text-prune/80">{t("admin.log.intro")}</p>

      <form method="get" action="/admin/journal" className="flex flex-wrap items-end gap-3 rounded-2xl bg-white px-5 py-4 shadow-sm">
        <label className="flex min-w-0 max-w-full flex-col gap-1 text-sm font-semibold text-prune-noir">
          {t("admin.log.client")}
          <select
            name="client"
            defaultValue={clientId ?? ""}
            className="min-h-11 max-w-full rounded-lg border-2 border-prune/30 bg-white px-3 font-normal"
          >
            <option value="">{t("admin.log.allClients")}</option>
            {allClients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.active ? "" : t("admin.log.deactivated")}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 max-w-full flex-col gap-1 text-sm font-semibold text-prune-noir">
          {t("admin.log.action")}
          <select
            name="action"
            defaultValue={action ?? ""}
            className="min-h-11 max-w-full rounded-lg border-2 border-prune/30 bg-white px-3 font-normal"
          >
            <option value="">{t("admin.log.allActions")}</option>
            {actions.map((a) => (
              <option key={a} value={a}>
                {auditActionLabel(a, locale)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          className="min-h-11 rounded-lg bg-rose px-5 font-semibold text-prune-noir hover:bg-rose/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
        >
          {t("admin.log.filter")}
        </button>
        {(clientId || action) && (
          <Link
            href="/admin/journal"
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
          >
            {t("admin.log.showAll")}
          </Link>
        )}
      </form>

      <p data-testid="journal-total" className="text-prune/80">
        {result.total === 0
          ? t("admin.log.empty")
          : `${translateAdminPlural(locale, "admin.log.rows", result.total)} · ${t("admin.log.pageOf", {
              page: Math.min(result.page, pages),
              pages,
            })}`}
      </p>

      {result.rows.length > 0 && (
        <div className="overflow-x-auto rounded-2xl bg-white shadow-sm">
          <table className="w-full min-w-[720px] border-collapse text-left text-sm">
            <caption className="sr-only">{t("admin.log.caption")}</caption>
            <thead className="bg-creme text-prune-noir">
              <tr>
                <th scope="col" className="px-4 py-3">{t("admin.log.col.date")}</th>
                <th scope="col" className="px-4 py-3">{t("admin.log.col.author")}</th>
                <th scope="col" className="px-4 py-3">{t("admin.log.col.action")}</th>
                <th scope="col" className="px-4 py-3">{t("admin.log.col.target")}</th>
                <th scope="col" className="px-4 py-3">{t("admin.log.col.client")}</th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={row.id} data-testid="ligne-journal" className="border-t border-[#ECE1E6] align-top">
                  <td className="px-4 py-3 whitespace-nowrap">
                    <time dateTime={row.createdAt.toISOString()}>
                      {withRepeatedHourSeason(adminDateTime(locale, row.createdAt, { seconds: true }), row.createdAt, locale)}
                    </time>
                  </td>
                  <td className="px-4 py-3 break-words">
                    <span className="font-semibold">{row.actorName ?? t("admin.log.unknownUser")}</span>
                    {row.actorEmail && <span className="block text-prune/70">{row.actorEmail}</span>}
                    <span className="block text-prune/70">
                      {row.actorRole === "admin"
                        ? translate(locale, "shell.teveeTeam")
                        : row.actorRole === "client"
                          ? t("admin.log.roleClient")
                          : t("admin.log.unknownRole")}
                    </span>
                    {row.actingAsClientId && (
                      <span data-testid="dans-espace" className="block text-prune/70">
                        {t("admin.log.inSpace", { client: row.actingAsClientName ?? t("admin.log.unknownSpaceClient") })}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 break-words">
                    {auditActionLabel(row.action, locale)}
                    <span className="block font-mono text-xs text-prune/60">{row.action}</span>
                  </td>
                  <td className="px-4 py-3 break-all">
                    {row.targetType}
                    {row.targetId ? ` ${row.targetId}` : ""}
                    {Object.keys(row.details).length > 0 && (
                      <span className="block font-mono text-xs text-prune/60">
                        {truncateGraphemes(JSON.stringify(auditDetailsForDisplay(row.action, row.details, locale)), DETAILS_MAX_LENGTH)}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 break-words">{row.clientName ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pages > 1 && (
        <nav aria-label={t("admin.log.pages")} className="flex flex-wrap gap-3">
          {result.page > 1 && (
            <Link
              href={href(Math.min(result.page, pages) - 1)}
              className="inline-flex min-h-11 items-center rounded-lg border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
            >
              {t("admin.log.previous")}
            </Link>
          )}
          {result.page < pages && (
            <Link
              href={href(result.page + 1)}
              className="inline-flex min-h-11 items-center rounded-lg border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
            >
              {t("admin.log.next")}
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
