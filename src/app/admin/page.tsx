import type { Metadata } from "next";
import { getDataAccess } from "@/server/auth";
import { OTHER_TAB_ERROR, requireAdminSpace } from "@/server/auth/next";
import { ouvrirEspace } from "./actions";

export const metadata: Metadata = { title: "Clients — Tevee Screens" };

export default async function AdminPage({ searchParams }: PageProps<"/admin">) {
  const session = await requireAdminSpace();
  const { erreur } = await searchParams;
  const clients = (await getDataAccess().clients.list(session.ctx)).filter((c) => c.active);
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
    </>
  );
}
