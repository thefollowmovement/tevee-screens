// Rangée de liens « Tous les restaurants » + un lien par restaurant (T15b2),
// même allure que les onglets des campagnes. De simples liens : marche sans
// JavaScript. Composant serveur (aucun état).
import Link from "next/link";
import { translator, type Locale } from "@/i18n";

export const FILTER_PILL =
  "inline-flex min-h-11 items-center max-w-full rounded-full px-4 font-semibold wrap-anywhere focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-prune-noir";
export const FILTER_PILL_ACTIVE = "bg-prune-noir text-creme";
export const FILTER_PILL_IDLE = "border border-prune/30 bg-white text-prune-noir hover:bg-creme";

/** Adresse `path` avec les paramètres non vides, dans l'ordre donné. */
export function hrefWith(path: string, params: Record<string, string | null | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

export function RestaurantFilter({
  restaurants,
  activeId,
  hrefFor,
  locale = "fr",
}: {
  restaurants: readonly { id: string; name: string }[];
  activeId: string | null;
  /** Adresse du lien (null : « Tous les restaurants »), qui garde les autres paramètres de la page. */
  hrefFor: (restaurantId: string | null) => string;
  /** Langue de la personne connectée (T16b1) ; français par défaut (page des campagnes jusqu'à T16b2). */
  locale?: Locale;
}) {
  const t = translator(locale);
  const links = [{ id: null as string | null, name: t("restaurantFilter.all") }, ...restaurants];
  return (
    <nav aria-label={t("restaurantFilter.label")} data-testid="filtre-restaurant" className="flex flex-wrap gap-2">
      {links.map((link) => {
        const active = link.id === activeId;
        return (
          <Link
            key={link.id ?? "tous"}
            href={hrefFor(link.id)}
            aria-current={active ? "page" : undefined}
            data-restaurant={link.id ?? "tous"}
            className={`${FILTER_PILL} ${active ? FILTER_PILL_ACTIVE : FILTER_PILL_IDLE}`}
          >
            {link.name}
          </Link>
        );
      })}
    </nav>
  );
}
