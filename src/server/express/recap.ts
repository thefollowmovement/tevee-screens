// Récapitulatif de la page « Diffusion express » (T10b2a) : module pur, sans
// base, utilisé par le formulaire dans le navigateur. Rien n'est envoyé au
// serveur pour l'afficher ; la fin réelle est recalculée par le serveur à
// l'envoi (horloge du serveur).
import { formatExpressUntil } from "./display";
import { parseExpressEnd, type ExpressEndInput } from "./end-input";
import { validateExpressEnd } from "./rules";

/** Règle française : 0 et 1 au singulier. */
const plural = (n: number, one: string, many: string) => `${n} ${n <= 1 ? one : many}`;

/** « 3 écrans », « 1 écran », et « dans 2 restaurants » si le client en a plusieurs. */
export function screensCountLabel(screens: number, restaurants: number, multiRestaurant: boolean): string {
  const base = plural(screens, "écran", "écrans");
  return multiRestaurant && screens > 0 ? `${base} dans ${plural(restaurants, "restaurant", "restaurants")}` : base;
}

/** « 1 heure », « 30 minutes », « 2 heures », « 1 h 30 ». */
export function durationLabel(minutes: number): string {
  if (minutes % 60 === 0) return plural(minutes / 60, "heure", "heures");
  if (minutes < 60) return plural(minutes, "minute", "minutes");
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * Fin en clair : « pendant 1 heure », « jusqu'à 18:30 », « jusqu'à demain
 * 02:00 », « jusqu'au jeudi 3 décembre 18:30 » ; `null` si la saisie n'est pas
 * encore complète ou valide, ou hors des bornes du service (au moins 5 min,
 * au plus 7 jours : `validateExpressEnd`) — le serveur dira pourquoi à l'envoi.
 */
export function endSummary(input: ExpressEndInput, now: Date): string | null {
  const end = parseExpressEnd(input, now);
  // Hors bornes (moins de 5 min, plus de 7 jours) : le serveur refusera → « à préciser ».
  if (!end.ok || validateExpressEnd(end.endsAt, now) !== null) return null;
  if (input.fin === "duree") return `pendant ${durationLabel(Number(input.dureeMinutes))}`;
  return formatExpressUntil(end.endsAt, now);
}

export interface ReplacementInput {
  mediaName: string;
  screenIds: readonly string[];
}

/**
 * « Remplacera la diffusion en cours sur : … » : pour chaque diffusion à
 * l'antenne qui passe sur un écran coché, « Vitrine, Terrasse (« Promo ») ».
 * Vide si aucun écran coché n'a de diffusion en cours.
 */
export function replacementParts(
  replacements: readonly ReplacementInput[],
  checked: ReadonlySet<string>,
  screenName: ReadonlyMap<string, string>,
): string[] {
  const parts: string[] = [];
  for (const r of replacements) {
    const names = r.screenIds
      .filter((id) => checked.has(id))
      .map((id) => screenName.get(id))
      .filter((n): n is string => n !== undefined)
      .sort((a, b) => a.localeCompare(b, "fr"));
    if (names.length > 0) parts.push(`${names.join(", ")} (« ${r.mediaName} »)`);
  }
  return parts;
}
