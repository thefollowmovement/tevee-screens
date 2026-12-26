// Récapitulatif de la page « Diffusion express » (T10b2a) : module pur, sans
// base, utilisé par le formulaire dans le navigateur. Rien n'est envoyé au
// serveur pour l'afficher ; la fin réelle est recalculée par le serveur à
// l'envoi (horloge du serveur).
// T16b3 : langue en option (français par défaut, texte identique).
import { DEFAULT_LOCALE, type Locale } from "@/i18n";
import { screensCountText } from "@/i18n/counts";
import { formatExpressUntil } from "./display";
import { parseExpressEnd, type ExpressEndInput } from "./end-input";
import { validateExpressEnd } from "./rules";

/** Règle française : 0 et 1 au singulier. */
const plural = (n: number, one: string, many: string) => `${n} ${n <= 1 ? one : many}`;
/** Règle anglaise : seulement 1 au singulier. */
const pluralEn = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * « 3 écrans », « 1 écran », et « dans 2 restaurants » si le client en a
 * plusieurs ; « 3 screens in 2 restaurants ». Même fonction que le sélecteur
 * d'écrans (`screensCountText`, T16b3).
 */
export function screensCountLabel(
  screens: number,
  restaurants: number,
  multiRestaurant: boolean,
  locale: Locale = DEFAULT_LOCALE,
): string {
  return screensCountText(screens, restaurants, multiRestaurant, locale);
}

/**
 * « 1 heure », « 30 minutes », « 2 heures », « 1 h 30 » ; anglais « 1 hour »,
 * « 30 minutes », « 2 hours », « 1 hr 30 min ». Écrit pour chaque langue
 * (« minutes » est le même mot dans les deux langues).
 */
export function durationLabel(minutes: number, locale: Locale = DEFAULT_LOCALE): string {
  if (locale === "en") {
    if (minutes % 60 === 0) return pluralEn(minutes / 60, "hour", "hours");
    if (minutes < 60) return pluralEn(minutes, "minute", "minutes");
    return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
  }
  if (minutes % 60 === 0) return plural(minutes / 60, "heure", "heures");
  if (minutes < 60) return plural(minutes, "minute", "minutes");
  return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")}`;
}

/**
 * Fin en clair : « pendant 1 heure », « jusqu'à 18:30 », « jusqu'à demain
 * 02:00 », « jusqu'au jeudi 3 décembre 18:30 » (anglais : « for 1 hour »,
 * « until 6:30 PM »…) ; `null` si la saisie n'est pas encore complète ou
 * valide, ou hors des bornes du service (au moins 5 min, au plus 7 jours :
 * `validateExpressEnd`) — le serveur dira pourquoi à l'envoi.
 */
export function endSummary(input: ExpressEndInput, now: Date, locale: Locale = DEFAULT_LOCALE): string | null {
  const end = parseExpressEnd(input, now, locale);
  // Hors bornes (moins de 5 min, plus de 7 jours) : le serveur refusera → « à préciser ».
  if (!end.ok || validateExpressEnd(end.endsAt, now) !== null) return null;
  if (input.fin === "duree") {
    const duration = durationLabel(Number(input.dureeMinutes), locale);
    return locale === "en" ? `for ${duration}` : `pendant ${duration}`;
  }
  return formatExpressUntil(end.endsAt, now, locale);
}

export interface ReplacementInput {
  mediaName: string;
  screenIds: readonly string[];
}

/**
 * « Remplacera la diffusion en cours sur : … » : chaque écran coché une seule
 * fois, avec toutes ses diffusions à l'antenne (T61) ; les écrans qui ont les
 * mêmes sont regroupés : « Terrasse, Vitrine (« Promo », « Menu ») ». Vide si
 * aucun écran coché n'a de diffusion en cours. Anglais : guillemets “…”.
 */
export function replacementParts(
  replacements: readonly ReplacementInput[],
  checked: ReadonlySet<string>,
  screenName: ReadonlyMap<string, string>,
  locale: Locale = DEFAULT_LOCALE,
): string[] {
  // Par identifiant d'écran : deux écrans du même nom restent deux écrans.
  const mediaByScreen = new Map<string, Set<string>>();
  for (const r of replacements) {
    for (const id of r.screenIds) {
      if (!checked.has(id) || !screenName.has(id)) continue;
      mediaByScreen.set(id, (mediaByScreen.get(id) ?? new Set<string>()).add(r.mediaName));
    }
  }
  const groups = new Map<string, { screens: string[]; media: string[] }>();
  for (const [id, names] of mediaByScreen) {
    const media = [...names];
    // Même contenu dans un autre ordre : même groupe (T78).
    const key = JSON.stringify([...media].sort());
    const group = groups.get(key) ?? { screens: [], media };
    group.screens.push(screenName.get(id)!);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ screens, media }) => {
    const list = media.map((name) => (locale === "en" ? `“${name}”` : `« ${name} »`)).join(", ");
    return `${screens.sort((a, b) => a.localeCompare(b, "fr")).join(", ")} (${list})`;
  });
}
