import type { Metadata } from "next";
import Link from "next/link";
import { AutoRefresh } from "@/components/auto-refresh";
import { loadAdminOverview, type AdminClientRow } from "@/server/admin/overview";
import { OTHER_TAB_ERROR, requireAdminSpace } from "@/server/auth/next";
import { loadAdminAlerts } from "@/server/alerts/view";
import { listBlockedDeletions } from "@/server/media/library";
import { formatParisDateTime } from "@/server/screens/format";
import { getDataAccess } from "@/server/auth";
import { debloquerMedia, ouvrirEspace } from "./actions";
import { AlertesSection } from "./alertes-section";
import { AssignForm } from "./ecrans/formulaires";
import { card, darkButton, notice, roseButton } from "./styles";

export const metadata: Metadata = { title: "Vue d'ensemble — Tevee Screens" };

const ERRORS: Record<string, string> = {
  "client-introuvable": "Ce client n'existe pas ou a été désactivé.",
  "autre-onglet": OTHER_TAB_ERROR,
  "media-introuvable": "Ce média n'existe plus.",
  "suppression-active": "Une suppression de ce média est en cours : attendez qu'elle soit terminée.",
  "alerte-introuvable": "Cette alerte n'existe plus.",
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
  const { erreur, media, alerte, type, q } = await searchParams;
  const alertType = typeof type === "string" ? type : undefined;
  const [alertsData, overview, blocked, allClients] = await Promise.all([
    loadAdminAlerts(session.ctx, { type: alertType }),
    loadAdminOverview(session.ctx, new Date()),
    listBlockedDeletions(session.ctx),
    getDataAccess().clients.list(session.ctx),
  ]);
  const clientName = new Map(allClients.map((c) => [c.id, c.name]));
  const term = searchTerm(q);
  const shownClients = term
    ? overview.clients.filter((c) => normalize(`${c.name} ${c.city ?? ""}`).includes(normalize(term)))
    : overview.clients;
  const error = typeof erreur === "string" && Object.hasOwn(ERRORS, erreur) ? ERRORS[erreur] : null;
  const { kpis } = overview;

  return (
    <>
      {overview.preparations.some((s) => s.latestJob?.active) && <AutoRefresh active intervalMs={5000} />}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-col gap-1">
          <h1 className="text-3xl font-bold tracking-tight text-prune md:text-4xl">Vue d&apos;ensemble</h1>
          <p className="text-prune/75">États des écrans tels que relevés par la dernière synchronisation avec Xibo.</p>
        </div>
        <Link href="/admin/clients#nouveau-client" className={`${roseButton} border-2 border-prune-noir`}>
          + Nouveau client
        </Link>
      </header>

      {error && (
        <p role="alert" className={notice}>
          {error}
        </p>
      )}
      {alerte === "traitee" && (
        <p role="status" className={notice}>
          Alerte marquée comme traitée.
        </p>
      )}
      {media === "debloque" && (
        <p role="status" className={notice}>
          Média débloqué : le client peut de nouveau l&apos;utiliser ou réessayer de le supprimer.
        </p>
      )}

      <section aria-label="Chiffres clés" className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Clients actifs" value={kpis.activeClients} />
        <Kpi label="Écrans gérés" value={kpis.managedScreens} />
        <Kpi label="En ligne et à jour" value={kpis.onlineUpToDate} tone="text-[#17613A]" />
        <Kpi label="Hors ligne" value={kpis.offline} tone="text-[#A11A10]" border={kpis.offline > 0 ? "border-[#F2B8B1]" : undefined} />
        <Kpi label="Non attribués" value={kpis.unassigned} tone="text-[#7A4300]" />
        <Kpi label="Alertes ouvertes" value={alertsData.totalOpen} tone={alertsData.totalOpen > 0 ? "text-[#A11A10]" : undefined} />
      </section>

      <div className="flex flex-wrap items-start gap-6">
        <section aria-labelledby="titre-clients" className={`${card} flex min-w-0 flex-[3_1_36rem] flex-col gap-3`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="titre-clients" className="text-xl font-bold text-prune-noir">
              Clients
            </h2>
            <form method="get" action="/admin" role="search" className="flex flex-wrap items-center gap-2">
              <label htmlFor="recherche-client" className="sr-only">
                Rechercher un client
              </label>
              <input
                id="recherche-client"
                type="search"
                name="q"
                defaultValue={term}
                placeholder="Rechercher un client"
                maxLength={100}
                className="min-h-11 rounded-xl border border-prune/25 bg-white px-3 text-base text-prune-noir focus-visible:outline-2 focus-visible:outline-prune-noir"
              />
              <button
                type="submit"
                className="min-h-11 rounded-xl border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
              >
                Rechercher
              </button>
            </form>
          </div>
          {overview.clients.length === 0 ? (
            <p className="text-prune/80">Aucun client actif pour l&apos;instant.</p>
          ) : shownClients.length === 0 ? (
            <p className="text-prune/80">Aucun client ne correspond à « {term} ».</p>
          ) : (
            <ClientsTable clients={shownClients} openAlerts={alertsData.openByClient} />
          )}
        </section>

        <aside className="flex min-w-0 flex-[2_1_20rem] flex-col gap-6">
          <section
            aria-labelledby="titre-nouveaux-ecrans"
            className={`${card} flex flex-col gap-4 ${overview.unassigned.length > 0 ? "border-2 border-[#E9C68A]" : ""}`}
          >
            <h2 id="titre-nouveaux-ecrans" className="text-xl font-bold text-prune-noir">
              Nouveaux écrans détectés ({overview.unassigned.length})
            </h2>
            {overview.unassigned.length === 0 ? (
              <p className="text-prune/80">Aucun écran en attente : tous les écrans connus de Xibo sont attribués.</p>
            ) : (
              <ul className="flex flex-col gap-5" aria-label="Écrans à attribuer">
                {overview.unassigned.map((s) => (
                  <li key={s.id} data-testid="ecran-detecte" className="flex flex-col gap-3 border-t border-prune/10 pt-4 first:border-t-0 first:pt-0">
                    <div className="flex flex-col gap-0.5">
                      <p className="font-semibold break-words text-prune-noir">« {s.name} »</p>
                      <p className="text-sm text-prune/75">
                        Écran Xibo n° {s.xiboDisplayId} · {s.stateLabel} · dernier contact {s.lastContact}
                        {s.lastSeenAt && (
                          <>
                            {" "}
                            (<time dateTime={s.lastSeenAtIso ?? undefined}>{s.lastSeenAt}</time>, heure de Paris)
                          </>
                        )}
                      </p>
                      {s.latestJob?.active && (
                        <p className="text-sm font-semibold text-prune-noir">{s.latestJob.title}</p>
                      )}
                    </div>
                    <AssignForm
                      expected={{ screenId: s.id, clientId: null, latestJobId: s.latestJobId }}
                      screenName={s.name}
                      defaultName={s.name}
                      clients={overview.assignableClients}
                      submitLabel="Attribuer et préparer l'écran"
                      help="Crée automatiquement son groupe, sa playlist et son contenu par défaut dans Xibo."
                    />
                  </li>
                ))}
              </ul>
            )}
          </section>

          {overview.preparations.length > 0 && (
            <section aria-labelledby="titre-preparations" className={`${card} flex flex-col gap-3`}>
              <h2 id="titre-preparations" className="text-xl font-bold text-prune-noir">
                Préparations en cours ou en échec
              </h2>
              <ul className="flex flex-col gap-3" aria-label="Préparations d'écrans">
                {overview.preparations.map((s) => (
                  <li
                    key={s.id}
                    data-testid="preparation"
                    data-etat={s.latestJob!.state}
                    className={`flex flex-col gap-2 rounded-xl p-3 ${s.latestJob!.state === "failed" ? "bg-[#FDE7E4]" : "bg-creme"}`}
                  >
                    <p className="font-semibold break-words text-prune-noir">
                      {s.name} — {s.clientName ?? "non attribué"}
                    </p>
                    <p className="text-sm text-prune-noir">{s.latestJob!.title}</p>
                    <Link
                      href={`/admin/ecrans/${encodeURIComponent(s.id)}`}
                      className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline"
                    >
                      Voir le suivi<span className="sr-only"> : {s.name}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </aside>
      </div>

      <AlertesSection alerts={alertsData.alerts} totalOpen={alertsData.totalOpen} type={alertsData.type} />

      {blocked.length > 0 && (
        <section aria-labelledby="medias-bloques" className="flex flex-col gap-3">
          <h2 id="medias-bloques" className="text-2xl font-bold text-prune">
            Médias bloqués en suppression
          </h2>
          <p className="text-prune/80">
            La suppression de ces médias a échoué sans que l&apos;on sache si Xibo les a déjà effacés : ils ne
            peuvent plus être utilisés. <strong>Vérifiez d&apos;abord dans Xibo</strong> (médiathèque, dossier du
            client, nom « tevee-media-… ») : si le média y est encore, « Débloquer » le rend de nouveau utilisable ;
            s&apos;il n&apos;y est plus, demandez plutôt au client de réessayer la suppression.
          </p>
          <ul className="flex flex-col gap-3" aria-label="Médias bloqués">
            {blocked.map((m) => (
              <li
                key={m.id}
                className="flex flex-col gap-3 rounded-2xl bg-white px-5 py-4 shadow-sm sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0">
                  <p className="font-semibold break-words text-prune-noir">{m.name}</p>
                  <p className="text-prune/75">
                    {clientName.get(m.clientId) ?? "Client inconnu"} · nom dans Xibo : tevee-media-{m.id}
                  </p>
                  {m.lastError && <p className="text-sm break-words text-prune/75">{m.lastError}</p>}
                </div>
                <form action={debloquerMedia}>
                  <input type="hidden" name="mediaId" value={m.id} />
                  <button
                    type="submit"
                    className="min-h-11 rounded-lg border-2 border-prune-noir px-5 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
                  >
                    Débloquer<span className="sr-only"> : {m.name}</span>
                  </button>
                </form>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function Kpi({ label, value, tone, border }: { label: string; value: number; tone?: string; border?: string }) {
  return (
    <div className={`flex flex-col gap-1 rounded-2xl border bg-white p-4 ${border ?? "border-prune/10"}`}>
      <span className="text-sm text-prune/75">{label}</span>
      <strong className={`text-3xl font-bold ${tone ?? "text-prune-noir"}`} data-testid={`kpi-${label}`}>
        {value}
      </strong>
    </div>
  );
}

/** État d'un client en une étiquette (jamais une couleur seule). */
function StateBadge({ row }: { row: AdminClientRow }) {
  const problems = row.offlineCount + row.missingCount;
  if (row.screenCount === 0) {
    return <span className="rounded-full bg-prune/10 px-2.5 py-1 text-xs font-semibold text-prune">Aucun écran</span>;
  }
  if (problems === 0) {
    return <span className="rounded-full bg-[#E2F3E6] px-2.5 py-1 text-xs font-semibold text-[#17613A]">Tout est à jour</span>;
  }
  const parts = [
    row.offlineCount > 0 ? `${row.offlineCount} hors ligne` : null,
    row.missingCount > 0 ? `${row.missingCount} introuvable${row.missingCount > 1 ? "s" : ""}` : null,
  ].filter(Boolean);
  return (
    <span className="rounded-full bg-[#FDE7E4] px-2.5 py-1 text-xs font-semibold text-[#A11A10]">{parts.join(" · ")}</span>
  );
}

/** Tableau des clients ; sous 640 px, chaque ligne devient une carte. */
function ClientsTable({ clients, openAlerts }: { clients: AdminClientRow[]; openAlerts: Map<string | null, number> }) {
  const cell = "px-2 py-3 align-middle max-sm:px-0 max-sm:py-1";
  const mobileLabel = "font-semibold sm:hidden";
  return (
    <table className="w-full border-collapse text-sm max-sm:block" aria-labelledby="titre-clients">
      <thead className="max-sm:sr-only">
        <tr className="border-b border-prune/10 text-left text-prune/75">
          <th scope="col" className="px-2 py-2 font-semibold">
            Client
          </th>
          <th scope="col" className="px-2 py-2 font-semibold">
            Écrans
          </th>
          <th scope="col" className="px-2 py-2 font-semibold">
            État
          </th>
          <th scope="col" className="px-2 py-2 font-semibold">
            Dernière publication
          </th>
          <th scope="col" className="px-2 py-2 font-semibold">
            <span className="sr-only">Actions</span>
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
              <strong className="text-base break-words text-prune-noir">{c.name}</strong>
              <br />
              <span className="text-prune/75">
                {[c.city, `${c.userCount} utilisateur${c.userCount > 1 ? "s" : ""}`].filter(Boolean).join(" · ")}
              </span>
              <br />
              <span data-testid="alertes-client" className="text-prune/75">
                {alertCount(openAlerts.get(c.id) ?? 0)}
              </span>
            </td>
            <td className={cell}>
              <span className={mobileLabel}>Écrans : </span>
              {c.screenCount}
            </td>
            <td className={cell}>
              <span className={mobileLabel}>État : </span>
              <StateBadge row={c} />
            </td>
            <td className={cell}>
              <span className={mobileLabel}>Dernière publication : </span>
              <span data-testid="derniere-publication">
                {c.lastPublishedAt ? (
                  <time dateTime={c.lastPublishedAt.toISOString()}>{formatParisDateTime(c.lastPublishedAt)}</time>
                ) : (
                  "Jamais"
                )}
              </span>
            </td>
            <td className={`${cell} sm:text-right`}>
              <div className="flex flex-wrap gap-2 sm:justify-end max-sm:pt-2">
                <form action={ouvrirEspace}>
                  <input type="hidden" name="clientId" value={c.id} />
                  <button type="submit" className={`${darkButton} min-h-11 whitespace-nowrap`}>
                    Ouvrir son espace<span className="sr-only"> : {c.name}</span>
                  </button>
                </form>
                <Link
                  href={`/admin/clients/${encodeURIComponent(c.id)}`}
                  className="inline-flex min-h-11 items-center justify-center rounded-xl border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
                >
                  Gérer<span className="sr-only"> : {c.name}</span>
                </Link>
              </div>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function alertCount(n: number): string {
  if (n === 0) return "Aucune alerte ouverte";
  return n === 1 ? "1 alerte ouverte" : `${n} alertes ouvertes`;
}
