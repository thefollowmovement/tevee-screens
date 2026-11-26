import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AutoRefresh } from "@/components/auto-refresh";
import { RestaurantSettingsForm } from "@/components/restaurant-settings-form";
import { loadAdminClient } from "@/server/admin/overview";
import { NotFoundError } from "@/server/auth";
import { requireAdminSpace } from "@/server/auth/next";
import { closingTimeNote } from "@/server/restaurants/settings";
import { ouvrirEspace } from "../../actions";
import { MoveScreenForm, RemoveButton } from "../../ecrans/formulaires";
import {
  desactiverClient,
  desactiverUtilisateur,
  modifierRestaurant,
  reactiverClient,
  reactiverUtilisateur,
} from "../../gestion-actions";
import { card, darkButton, notice, outlineButton } from "../../styles";
import { restaurantAccessLabel } from "../acces";
import { NewRestaurantForm, NewUserForm, UserRestaurantsForm } from "../formulaires";

export const metadata: Metadata = { title: "Client — Tevee Screens" };

const MESSAGES: Record<string, string> = {
  "client=cree": "Client créé. Ajoutez-lui un utilisateur, puis attribuez-lui ses écrans depuis la vue d'ensemble.",
  "client=desactive": "Client désactivé : ses utilisateurs ne peuvent plus se connecter.",
  "client=reactive": "Client réactivé.",
  "utilisateur=desactive": "Utilisateur désactivé : il ne peut plus se connecter.",
  "utilisateur=reactive": "Utilisateur réactivé.",
};
const ERRORS: Record<string, string> = {
  "utilisateur-introuvable": "Cet utilisateur est introuvable.",
  refuse: "Action refusée. Rechargez la page.",
};

function pick(table: Record<string, string>, key: string): string | null {
  return Object.hasOwn(table, key) ? table[key]! : null;
}

/** Équipe Tevee : un client, ses utilisateurs et ses écrans. */
export default async function AdminClientPage({ params, searchParams }: PageProps<"/admin/clients/[id]">) {
  const session = await requireAdminSpace();
  const { id } = await params;
  const query = await searchParams;
  let detail;
  try {
    detail = await loadAdminClient(session.ctx, id, new Date());
  } catch (error) {
    if (error instanceof NotFoundError) notFound();
    throw error;
  }
  const { client, users, screens, restaurants, restaurantAccess } = detail;
  const restaurantNames = new Map(restaurants.map((r) => [r.id, r.name]));
  const restaurantChoices = restaurants.map((r) => ({ id: r.id, name: r.name }));
  const severalRestaurants = restaurants.length > 1;
  const message =
    (typeof query.client === "string" && pick(MESSAGES, `client=${query.client}`)) ||
    (typeof query.utilisateur === "string" && pick(MESSAGES, `utilisateur=${query.utilisateur}`)) ||
    null;
  const error = typeof query.erreur === "string" ? pick(ERRORS, query.erreur) : null;
  const preparing = screens.some((s) => s.latestJob?.active);

  return (
    <>
      {preparing && <AutoRefresh active />}
      <nav aria-label="Fil d'Ariane" className="text-sm">
        <Link href="/admin/clients" className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline">
          ← Tous les clients
        </Link>
      </nav>
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h1 className="text-3xl font-bold tracking-tight break-words text-prune">{client.name}</h1>
          <p className="text-prune/80">
            {[client.city, client.active ? "Client actif" : "Client désactivé"].filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {client.active && (
            <form action={ouvrirEspace}>
              <input type="hidden" name="clientId" value={client.id} />
              <button type="submit" className={darkButton}>
                Ouvrir son espace<span className="sr-only"> : {client.name}</span>
              </button>
            </form>
          )}
          <form action={client.active ? desactiverClient : reactiverClient}>
            <input type="hidden" name="clientId" value={client.id} />
            <button type="submit" className={outlineButton}>
              {client.active ? "Désactiver le client" : "Réactiver le client"}
            </button>
          </form>
        </div>
      </header>

      {message && (
        <p role="status" className={notice}>
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className={notice}>
          {error}
        </p>
      )}

      <div className="flex flex-wrap items-start gap-6">
        <section aria-labelledby="utilisateurs" className={`${card} flex min-w-0 flex-[3_1_28rem] flex-col gap-3`}>
          <h2 id="utilisateurs" className="text-xl font-bold text-prune-noir">
            Utilisateurs ({users.length})
          </h2>
          {users.length === 0 ? (
            <p className="text-prune/80">Aucun utilisateur pour ce client.</p>
          ) : (
            <ul className="flex flex-col divide-y divide-prune/10" aria-label="Utilisateurs du client">
              {users.map((u) => (
                <li key={u.id} data-testid="utilisateur" className="flex flex-col gap-2 py-3">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <p className="font-semibold break-words text-prune-noir">
                        {u.name}
                        {!u.active && (
                          <span className="ml-2 rounded-full bg-prune/10 px-2 py-0.5 text-xs font-semibold text-prune">
                            désactivé
                          </span>
                        )}
                      </p>
                      <p className="text-sm break-all text-prune/75">{u.email}</p>
                      {/* Accès en clair (T15c3) ; client à un seul restaurant : seulement un compte limité. */}
                      {(severalRestaurants || u.limitedToRestaurants) && (
                        <p className="text-sm font-semibold break-words text-prune" data-testid="acces-utilisateur">
                          {restaurantAccessLabel(u.limitedToRestaurants, restaurantAccess.get(u.id) ?? [], restaurantNames, {
                            singleRestaurant: !severalRestaurants,
                          })}
                        </p>
                      )}
                    </div>
                    <form action={u.active ? desactiverUtilisateur : reactiverUtilisateur}>
                      <input type="hidden" name="clientId" value={client.id} />
                      <input type="hidden" name="userId" value={u.id} />
                      <button type="submit" className={outlineButton}>
                        {u.active ? "Désactiver" : "Réactiver"}
                        <span className="sr-only"> : {u.name}</span>
                      </button>
                    </form>
                  </div>
                  <UserRestaurantsForm
                    clientId={client.id}
                    user={{ id: u.id, name: u.name }}
                    restaurants={restaurantChoices}
                    limited={u.limitedToRestaurants}
                    restaurantIds={restaurantAccess.get(u.id) ?? []}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
        {client.active && (
          <section aria-labelledby="nouvel-utilisateur" className={`${card} flex min-w-0 flex-[2_1_20rem] flex-col gap-3`}>
            <h2 id="nouvel-utilisateur" className="text-xl font-bold text-prune-noir">
              Nouvel utilisateur
            </h2>
            <NewUserForm clientId={client.id} clientName={client.name} restaurants={restaurantChoices} />
          </section>
        )}
      </div>

      <section aria-labelledby="restaurants-client" className={`${card} flex flex-col gap-3`}>
        <h2 id="restaurants-client" className="text-xl font-bold text-prune-noir">
          Restaurants ({restaurants.length})
        </h2>
        <p className="text-sm text-prune/80">
          L&apos;heure de fermeture sert à la diffusion express « Jusqu&apos;à la fermeture » (heure de Paris). Une
          heure avant 06:00 veut dire dans la nuit, après minuit (ex. 01:30). Le commerçant peut aussi la régler
          lui-même.
        </p>
        <ul className="flex flex-col divide-y divide-prune/10" aria-label="Restaurants du client">
          {restaurants.map((r) => (
            <li key={r.id} data-testid="restaurant" className="flex flex-col gap-2 py-3">
              <p className="font-semibold break-words text-prune-noir">{r.name}</p>
              <p className="text-sm text-prune/75">
                {r.screenCount} écran{r.screenCount > 1 ? "s" : ""} ·{" "}
                {r.openAllDay
                  ? "ouvert 24 h/24"
                  : r.closingTime === null
                    ? "heure de fermeture pas encore indiquée"
                    : `ferme à ${r.closingTime}${closingTimeNote(r.closingTime)}`}
              </p>
              <RestaurantSettingsForm
                action={modifierRestaurant}
                restaurant={{ id: r.id, name: r.name, closingTime: r.closingTime, openAllDay: r.openAllDay }}
                showName
                formLabel={`Réglages du restaurant ${r.name}`}
              />
            </li>
          ))}
        </ul>
        <NewRestaurantForm clientId={client.id} clientName={client.name} />
      </section>

      <section aria-labelledby="ecrans-client" className={`${card} flex flex-col gap-3`}>
        <h2 id="ecrans-client" className="text-xl font-bold text-prune-noir">
          Écrans ({screens.length})
        </h2>
        {screens.length === 0 ? (
          <p className="text-prune/80">
            Aucun écran. Attribuez-en un depuis « Nouveaux écrans détectés » sur la{" "}
            <Link href="/admin" className="inline-flex min-h-11 items-center font-semibold underline">
              vue d&apos;ensemble
            </Link>
            .
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-prune/10" aria-label="Écrans du client">
            {screens.map((s) => (
              <li key={s.id} className="flex flex-col gap-3 py-3 md:flex-row md:items-center md:justify-between">
                <div className="min-w-0">
                  <p className="font-semibold break-words text-prune-noir">{s.name}</p>
                  {severalRestaurants && (
                    <p className="text-sm font-semibold break-words text-prune" data-testid="restaurant-ecran">
                      Restaurant : {(s.restaurantId && restaurantNames.get(s.restaurantId)) ?? "aucun"}
                    </p>
                  )}
                  <p className="text-sm text-prune/75">
                    Écran Xibo n° {s.xiboDisplayId} · {s.stateLabel} · dernier contact {s.lastContact}
                  </p>
                  {s.latestJob && (
                    <p className="text-sm font-semibold text-prune-noir" data-testid="etat-preparation">
                      {s.latestJob.title}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-start gap-2">
                  {severalRestaurants && (
                    <MoveScreenForm
                      screenId={s.id}
                      screenName={s.name}
                      restaurantId={s.restaurantId}
                      restaurants={restaurantChoices}
                    />
                  )}
                  <Link
                    href={`/admin/ecrans/${encodeURIComponent(s.id)}`}
                    className={outlineButton}
                  >
                    Gérer l&apos;écran<span className="sr-only"> : {s.name}</span>
                  </Link>
                  <RemoveButton
                    expected={{ screenId: s.id, clientId: s.clientId, latestJobId: s.latestJobId }}
                    screenName={s.name}
                    clientName={client.name}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
