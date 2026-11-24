import type { Metadata } from "next";
import Link from "next/link";
import { loadAdminClients } from "@/server/admin/overview";
import { requireAdminSpace } from "@/server/auth/next";
import { card, notice } from "../styles";
import { NewClientForm } from "./formulaires";

export const metadata: Metadata = { title: "Clients — Tevee Screens" };

const ERRORS: Record<string, string> = {
  "client-introuvable": "Ce client est introuvable.",
  refuse: "Action refusée. Rechargez la page.",
};

/** Équipe Tevee : tous les clients (actifs et désactivés) et création d'un client. */
export default async function AdminClientsPage({ searchParams }: PageProps<"/admin/clients">) {
  const session = await requireAdminSpace();
  const { erreur } = await searchParams;
  const clients = await loadAdminClients(session.ctx);
  const error = typeof erreur === "string" && Object.hasOwn(ERRORS, erreur) ? ERRORS[erreur] : null;
  return (
    <>
      <h1 className="text-3xl font-bold tracking-tight text-prune">Clients</h1>
      {error && (
        <p role="alert" className={notice}>
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-start gap-6">
        <section aria-labelledby="tous-clients" className={`${card} flex min-w-0 flex-[3_1_32rem] flex-col gap-3`}>
          <h2 id="tous-clients" className="text-xl font-bold text-prune-noir">
            Tous les clients ({clients.length})
          </h2>
          {clients.length === 0 ? (
            <p className="text-prune/80">Aucun client pour l&apos;instant.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-prune/10" aria-label="Liste des clients">
              {clients.map((c) => (
                <li key={c.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <p className="font-semibold break-words text-prune-noir">
                      {c.name}
                      {!c.active && (
                        <span className="ml-2 rounded-full bg-prune/10 px-2 py-0.5 text-xs font-semibold text-prune">
                          désactivé
                        </span>
                      )}
                    </p>
                    <p className="text-sm text-prune/75">
                      {[c.city, plural(c.userCount, "utilisateur actif", "utilisateurs actifs"), plural(c.screenCount, "écran", "écrans")]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  </div>
                  <Link
                    href={`/admin/clients/${encodeURIComponent(c.id)}`}
                    className="inline-flex min-h-11 items-center justify-center rounded-xl border-2 border-prune-noir px-4 font-semibold text-prune-noir hover:bg-creme focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir"
                  >
                    Gérer<span className="sr-only"> : {c.name}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section id="nouveau-client" aria-labelledby="titre-nouveau-client" className={`${card} flex min-w-0 flex-[2_1_20rem] flex-col gap-3`}>
          <h2 id="titre-nouveau-client" className="text-xl font-bold text-prune-noir">
            Nouveau client
          </h2>
          <NewClientForm />
        </section>
      </div>
    </>
  );
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n <= 1 ? one : many}`;
}
