import type { Metadata } from "next";
import { getDataAccess } from "@/server/auth";
import { OTHER_TAB_ERROR, requireAdminSpace } from "@/server/auth/next";
import { loadAdminAlerts } from "@/server/alerts/view";
import { listBlockedDeletions } from "@/server/media/library";
import { debloquerMedia, ouvrirEspace } from "./actions";
import { AlertesSection } from "./alertes-section";

export const metadata: Metadata = { title: "Clients — Tevee Screens" };

export default async function AdminPage({ searchParams }: PageProps<"/admin">) {
  const session = await requireAdminSpace();
  const { erreur, media, alerte, type } = await searchParams;
  const alertType = typeof type === "string" ? type : undefined;
  const alertsData = await loadAdminAlerts(session.ctx, { type: alertType });
  const allClients = await getDataAccess().clients.list(session.ctx);
  const clients = allClients.filter((c) => c.active);
  const blocked = await listBlockedDeletions(session.ctx);
  const clientName = new Map(allClients.map((c) => [c.id, c.name]));
  return (
    <>
      <h1 className="text-3xl font-bold tracking-tight text-prune">Clients</h1>
      {erreur === "client-introuvable" && (
        <p role="alert" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          Ce client n&apos;existe pas ou a été désactivé.
        </p>
      )}
      {erreur === "autre-onglet" && (
        <p role="alert" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          {OTHER_TAB_ERROR}
        </p>
      )}
      {erreur === "media-introuvable" && (
        <p role="alert" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          Ce média n&apos;existe plus.
        </p>
      )}
      {erreur === "suppression-active" && (
        <p role="alert" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          Une suppression de ce média est en cours : attendez qu&apos;elle soit terminée.
        </p>
      )}
      {erreur === "alerte-introuvable" && (
        <p role="alert" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          Cette alerte n&apos;existe plus.
        </p>
      )}
      {alerte === "traitee" && (
        <p role="status" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          Alerte marquée comme traitée.
        </p>
      )}
      {media === "debloque" && (
        <p role="status" className="rounded-xl bg-creme px-4 py-3 font-medium text-prune">
          Média débloqué : le client peut de nouveau l&apos;utiliser ou réessayer de le supprimer.
        </p>
      )}
      {clients.length === 0 ? (
        <p className="text-prune/80">Aucun client actif pour l&apos;instant.</p>
      ) : (
        <ul className="flex flex-col gap-3" aria-label="Clients actifs">
          {clients.map((client) => (
            <li
              key={client.id}
              className="flex flex-col gap-3 rounded-2xl bg-white px-5 py-4 shadow-sm sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <p className="text-lg font-semibold text-prune-noir">{client.name}</p>
                {client.city && <p className="text-prune/75">{client.city}</p>}
                <p data-testid="alertes-client" className="text-sm text-prune/75">
                  {alertCount(alertsData.openByClient.get(client.id) ?? 0)}
                </p>
              </div>
              <form action={ouvrirEspace}>
                <input type="hidden" name="clientId" value={client.id} />
                <button
                  type="submit"
                  className="min-h-11 rounded-lg bg-rose px-5 font-semibold text-prune-noir hover:bg-rose/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
                >
                  Ouvrir son espace<span className="sr-only"> : {client.name}</span>
                </button>
              </form>
            </li>
          ))}
        </ul>
      )}
      <AlertesSection
        alerts={alertsData.alerts}
        totalOpen={alertsData.totalOpen}
        type={alertsData.type}
      />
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

function alertCount(n: number): string {
  if (n === 0) return "Aucune alerte ouverte";
  return n === 1 ? "1 alerte ouverte" : `${n} alertes ouvertes`;
}
