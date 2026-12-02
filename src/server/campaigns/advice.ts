// Conseils au commerçant dans le formulaire de campagne (T24) : fonctions
// pures, utilisables par le serveur et par le formulaire (navigateur).
//
// Jamais bloquant : ces conseils n'empêchent aucun enregistrement.
// - « commence très bientôt » : le prochain créneau commence dans moins de
//   `collectIntervalMinutes` (les écrans ne vérifient les nouveautés qu'à cet
//   intervalle). Un créneau déjà commencé compte seulement à la création.
// - « diffusion courte » : un créneau dure moins de `advisedMinDurationMinutes`.
// Les durées sont de vrais écarts entre instants, calculés en heure de Paris
// (`occurrences`) : un créneau 01:30–03:20 du dernier dimanche de mars ne dure
// que 50 minutes (l'heure 02:00–03:00 n'existe pas).
import { DEFAULT_LOCALE, translate, translatePlural, type Locale } from "@/i18n";
import { formatNumber } from "@/i18n/format";
import { parisInstant } from "./calendar";
import { occurrences } from "./occurrences";
import type { CampaignTiming } from "./rule";

/** Réglage unique (lu côté serveur, voir `advice-settings.ts`). */
export interface CampaignAdviceSettings {
  /** Intervalle de vérification des nouveautés par les écrans, en minutes. */
  collectIntervalMinutes: number;
  /** Durée de diffusion conseillée (au moins), en minutes. */
  advisedMinDurationMinutes: number;
}

export const DEFAULT_CAMPAIGN_ADVICE: Readonly<CampaignAdviceSettings> = Object.freeze({
  collectIntervalMinutes: 5,
  advisedMinDurationMinutes: 60,
});

export interface CampaignAdviceWarnings {
  startsSoon: boolean;
  shortSlot: boolean;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Créneaux examinés : un peu plus d'un an après le début (au plus MAX_OCCURRENCES). */
const HORIZON_MS = 367 * DAY_MS;

/**
 * Avertissements d'une règle VALIDE à `now`. `creating` : nouvelle campagne
 * (un créneau déjà en cours arrivera aussi en retard sur les écrans).
 */
export function campaignAdviceWarnings(
  rule: CampaignTiming,
  now: Date,
  settings: CampaignAdviceSettings = DEFAULT_CAMPAIGN_ADVICE,
  options: { creating?: boolean } = {},
): CampaignAdviceWarnings {
  if (Number.isNaN(now.getTime())) return { startsSoon: false, shortSlot: false };
  const begin = Math.max(now.getTime(), parisInstant(rule.startDate, "00:00").getTime());
  const slots = occurrences(rule, now, new Date(begin + HORIZON_MS));
  const first = slots[0];
  let startsSoon = false;
  if (first) {
    const wait = first.start.getTime() - now.getTime();
    startsSoon = wait >= 0 ? wait < settings.collectIntervalMinutes * MINUTE_MS : options.creating === true;
  }
  const minMs = settings.advisedMinDurationMinutes * MINUTE_MS;
  const shortSlot = slots.some((o) => o.end.getTime() - o.start.getTime() < minMs);
  return { startsSoon, shortSlot };
}

/** Durée exprimée en heures si elle tombe juste (60, 120…), sinon en minutes. */
function unit(minutes: number): { hours: boolean; count: number } {
  return minutes % 60 === 0 ? { hours: true, count: minutes / 60 } : { hours: false, count: minutes };
}

/** « toutes les 5 minutes », « chaque minute », « chaque heure », « toutes les 2 heures ». */
function every(locale: Locale, minutes: number): string {
  const { hours, count } = unit(minutes);
  if (count === 1) return translate(locale, hours ? "campaignAdvice.everyHour" : "campaignAdvice.everyMinute");
  return translate(locale, hours ? "campaignAdvice.everyHours" : "campaignAdvice.everyMinutes", { count: formatNumber(locale, count) });
}

/** « au moins 5 minutes », « au moins 1 heure ». */
function atLeast(locale: Locale, minutes: number): string {
  const { hours, count } = unit(minutes);
  return translatePlural(locale, hours ? "campaignAdvice.atLeastHours" : "campaignAdvice.atLeastMinutes", count);
}

/** Texte de l'encadré de conseil permanent. */
export function adviceText(locale: Locale = DEFAULT_LOCALE, settings: CampaignAdviceSettings = DEFAULT_CAMPAIGN_ADVICE): string {
  return translate(locale, "campaignAdvice.text", {
    every: every(locale, settings.collectIntervalMinutes),
    atLeastBefore: atLeast(locale, settings.collectIntervalMinutes),
    atLeastDuration: atLeast(locale, settings.advisedMinDurationMinutes),
  });
}

/** Avertissement « diffusion courte » (« de moins d'1 heure », « de moins de 2 heures »). */
export function shortSlotText(locale: Locale = DEFAULT_LOCALE, settings: CampaignAdviceSettings = DEFAULT_CAMPAIGN_ADVICE): string {
  const { hours, count } = unit(settings.advisedMinDurationMinutes);
  return translate(locale, "campaignAdvice.short", {
    lessThan: translatePlural(locale, hours ? "campaignAdvice.lessThanHours" : "campaignAdvice.lessThanMinutes", count),
  });
}
