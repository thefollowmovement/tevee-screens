import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AccessDeniedError, clampPage, getDataAccess, NotFoundError } from "@/server/auth";
import { requireAdminSpace } from "@/server/auth/next";
import { formatParisDateTime } from "@/server/screens/format";
import { auditActionLabel } from "./labels";

export const metadata: Metadata = { title: "Journal — Tevee Screens" };

const PAGE_SIZE = 50;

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
      <h1 className="text-3xl font-bold tracking-tight text-prune">Journal</h1>
      <p className="text-prune/80">Qui a fait quoi, et quand (heures de Paris), du plus récent au plus ancien.</p>

      <form method="get" action="/admin/journal" className="flex flex-wrap items-end gap-3 rounded-2xl bg-white px-5 py-4 shadow-sm">
        <label className="flex flex-col gap-1 text-sm font-semibold text-prune-noir">
          Client
          <select
            name="client"
            defaultValue={clientId ?? ""}
            className="min-h-11 rounded-lg border-2 border-prune/30 bg-white px-3 font-normal"
          >
            <option value="">Tous les clients</option>
            {allClients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.active ? "" : " (désactivé)"}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm font-semibold text-prune-noir">
          Action
          <select
            name="action"
            defaultValue={action ?? ""}
            className="min-h-11 rounded-lg border-2 border-prune/30 bg-white px-3 font-normal"
          >
            <option value="">Toutes les actions</option>
            {actions.map((a) => (
              <option key={a} value={a}>
                {auditActionLabel(a)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          className="min-h-11 rounded-lg bg-rose px-5 font-semibold text-prune-noir hover:bg-rose/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
        >
          Filtrer
        </button>
        {(clientId || action) && (
          <Link
            href="/admin/journal"
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
          >
            Tout afficher
          </Link>
        )}
      </form>

      <p data-testid="journal-total" className="text-prune/80">
        {result.total === 0
          ? "Aucune ligne."
          : `${result.total} ligne${result.total > 1 ? "s" : ""} · page ${Math.min(result.page, pages)} sur ${pages}`}
      </p>

      {result.rows.length > 0 && (
        <div className="overflow-x-auto rounded-2xl bg-white shadow-sm">
          <table className="w-full min-w-[720px] border-collapse text-left text-sm">
            <caption className="sr-only">Journal d&apos;audit</caption>
            <thead className="bg-creme text-prune-noir">
              <tr>
                <th scope="col" className="px-4 py-3">Date</th>
                <th scope="col" className="px-4 py-3">Auteur</th>
                <th scope="col" className="px-4 py-3">Action</th>
                <th scope="col" className="px-4 py-3">Cible</th>
                <th scope="col" className="px-4 py-3">Client</th>
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row) => (
                <tr key={row.id} data-testid="ligne-journal" className="border-t border-[#ECE1E6] align-top">
                  <td className="px-4 py-3 whitespace-nowrap">
                    <time dateTime={row.createdAt.toISOString()}>{formatParisDateTime(row.createdAt, { seconds: true })}</time>
                  </td>
                  <td className="px-4 py-3 break-words">
                    <span className="font-semibold">{row.actorName ?? "Utilisateur inconnu"}</span>
                    {row.actorEmail && <span className="block text-prune/70">{row.actorEmail}</span>}
                    <span className="block text-prune/70">
                      {row.actorRole === "admin" ? "Équipe Tevee" : row.actorRole === "client" ? "Client" : "Rôle inconnu"}
                    </span>
                    {row.actingAsClientId && (
                      <span data-testid="dans-espace" className="block text-prune/70">
                        dans l&apos;espace de {row.actingAsClientName ?? "un client inconnu"}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3 break-words">
                    {auditActionLabel(row.action)}
                    <span className="block font-mono text-xs text-prune/60">{row.action}</span>
                  </td>
                  <td className="px-4 py-3 break-all">
                    {row.targetType}
                    {row.targetId ? ` ${row.targetId}` : ""}
                    {Object.keys(row.details).length > 0 && (
                      <span className="block font-mono text-xs text-prune/60">{JSON.stringify(row.details).slice(0, 300)}</span>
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
        <nav aria-label="Pages du journal" className="flex flex-wrap gap-3">
          {result.page > 1 && (
            <Link
              href={href(Math.min(result.page, pages) - 1)}
              className="inline-flex min-h-11 items-center rounded-lg border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
            >
              Page précédente
            </Link>
          )}
          {result.page < pages && (
            <Link
              href={href(result.page + 1)}
              className="inline-flex min-h-11 items-center rounded-lg border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
            >
              Page suivante
            </Link>
          )}
        </nav>
      )}
    </>
  );
}
