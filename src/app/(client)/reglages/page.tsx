import type { Metadata } from "next";
import Link from "next/link";
import { EspaceClient } from "@/components/espace-shell";
import { RestaurantSettingsForm } from "@/components/restaurant-settings-form";
import { getDataAccess } from "@/server/auth";
import { requireClientSpace } from "@/server/auth/next";
import { closingTimeNote } from "@/server/restaurants/settings";
import { enregistrerRestaurant } from "./actions";

export const metadata: Metadata = { title: "Réglages — Tevee Screens" };

const card = "flex flex-col gap-3 rounded-2xl border border-[#ECE1E6] bg-white px-5 py-5 md:px-6";

function closingSummary(closingTime: string | null, openAllDay: boolean): string {
  if (openAllDay) return "Ouvert 24 h/24";
  if (closingTime === null) return "Heure de fermeture pas encore indiquée";
  return `Ferme à ${closingTime}${closingTimeNote(closingTime)}`;
}

/**
 * Réglages du commerce (T15a2). Plusieurs restaurants : « Mes restaurants »,
 * nom et heure de fermeture de chacun. Un seul : uniquement l'heure de
 * fermeture, sans jamais parler de « restaurant » (rester ultra simple).
 */
export default async function ReglagesPage() {
  // Garde dans la page aussi (le layout ne suffit pas : ils s'exécutent en parallèle).
  const session = await requireClientSpace();
  const restaurants = await getDataAccess().restaurants.list(session.ctx);
  const several = restaurants.length > 1;
  const hidden = { espaceClientId: session.client.id };

  return (
    <EspaceClient session={session}>
      <nav aria-label="Fil d'Ariane" className="text-sm">
        <Link href="/ecrans" className="inline-flex min-h-11 items-center font-semibold text-prune-noir underline">
          ← Mes écrans
        </Link>
      </nav>
      <header className="flex flex-col gap-1.5">
        <h1 className="text-3xl font-bold tracking-tight text-prune-noir md:text-4xl">
          {several ? "Mes restaurants" : "Heure de fermeture de votre commerce"}
        </h1>
        <p className="max-w-2xl text-[15px] text-[#5E4F59]" data-testid="aide-fermeture">
          L&apos;heure de fermeture est utilisée pour la diffusion express « Jusqu&apos;à la fermeture » : la promo
          s&apos;arrête toute seule à cette heure (heure de Paris). Une heure avant 06:00 veut dire dans la nuit, après
          minuit (ex. 01:30 = dans la nuit, après minuit) ; 06:00 veut dire le lendemain matin. Laissez vide si vous ne
          savez pas encore. Cochez « Ouvert 24 h/24 » si vous ne fermez jamais.
        </p>
      </header>

      {restaurants.length === 0 ? (
        <p className="rounded-2xl bg-creme p-6 text-prune">Rien à régler pour l&apos;instant.</p>
      ) : several ? (
        <ul className="flex flex-col gap-4" aria-label="Mes restaurants">
          {restaurants.map((r) => (
            <li key={r.id} data-testid="restaurant" className={card}>
              <h2 className="text-lg font-bold break-words text-prune-noir">{r.name}</h2>
              <p className="text-sm text-[#5E4F59]">
                {r.screenCount} écran{r.screenCount > 1 ? "s" : ""} · {closingSummary(r.closingTime, r.openAllDay)}
              </p>
              <RestaurantSettingsForm
                action={enregistrerRestaurant}
                restaurant={{ id: r.id, name: r.name, closingTime: r.closingTime, openAllDay: r.openAllDay }}
                showName
                hidden={hidden}
                formLabel={`Réglages de ${r.name}`}
              />
            </li>
          ))}
        </ul>
      ) : (
        <section className={card} aria-label="Heure de fermeture" data-testid="fermeture-unique">
          <p className="text-sm text-[#5E4F59]">{closingSummary(restaurants[0]!.closingTime, restaurants[0]!.openAllDay)}</p>
          <RestaurantSettingsForm
            action={enregistrerRestaurant}
            restaurant={{
              id: restaurants[0]!.id,
              name: restaurants[0]!.name,
              closingTime: restaurants[0]!.closingTime,
              openAllDay: restaurants[0]!.openAllDay,
            }}
            showName={false}
            hidden={hidden}
            formLabel="Heure de fermeture"
          />
        </section>
      )}
    </EspaceClient>
  );
}
