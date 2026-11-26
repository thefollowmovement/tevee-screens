// Validation du formulaire « Nouvelle campagne / modifier une campagne » (T09a).
//
// Messages en français simple, un par champ. Les heures et dates saisies sont
// des heures murales de Paris.
// - Une seule fois : heure sautée de mars (02:00–02:59) refusée, heure répétée
//   d'octobre = la première (heure d'été), comme les périodes d'affichage
//   (src/server/publish/period.ts).
// - Tous les jours / certains jours : 02:00–02:59 refusé en début et en fin
//   (cette heure n'existe pas ou existe deux fois selon le jour) ; la plage
//   finit le même jour (24:00 au plus tard).
import { MAX_ITEM_YEAR, MIN_ITEM_YEAR } from "@/server/auth/period-limits";
import { isCalendarDay, isWallTime, parisInstants } from "./calendar";
import { lastOccurrenceDay, lastOccurrenceEnd } from "./occurrences";
import {
  CAMPAIGN_FREQUENCIES,
  CAMPAIGN_MODES,
  NAME_MAX_LENGTH,
  type CampaignFrequency,
  type CampaignMode,
  type CampaignRule,
} from "./rule";

/** Valeurs brutes du formulaire. */
export interface CampaignRuleInput {
  name: string;
  frequency: string;
  weekdays?: readonly (number | string)[];
  allDay: boolean;
  startTime?: string | null;
  endTime?: string | null;
  startDate: string;
  endDate?: string | null;
  mode: string;
  /** Designs choisis (vérifiés par la garde ailleurs) : seul « au moins un » est contrôlé ici. */
  mediaIds?: readonly string[];
  /** Écrans choisis (vérifiés par la garde ailleurs) : seul « au moins un » est contrôlé ici. */
  screenIds?: readonly string[];
}

export type CampaignRuleField =
  | "name"
  | "frequency"
  | "weekdays"
  | "startDate"
  | "startTime"
  | "endDate"
  | "endTime"
  | "mode"
  | "mediaIds"
  | "screenIds";

export type CampaignRuleErrors = Partial<Record<CampaignRuleField, string>>;

export type CampaignRuleValidation = { ok: true; rule: CampaignRule } | { ok: false; errors: CampaignRuleErrors };

export const MESSAGES = {
  nameMissing: "Donnez un nom à la campagne.",
  nameTooLong: `Le nom doit faire ${NAME_MAX_LENGTH} caractères au plus.`,
  nameInvalid: "Le nom contient un caractère non autorisé.",
  nameEmoji: "Les emojis ne sont pas acceptés dans le nom.",
  frequency: "Choisissez quand la campagne passe : une seule fois, tous les jours ou certains jours.",
  mode: "Choisissez si la campagne passe à la place du contenu habituel ou avec le reste du contenu.",
  weekdaysMissing: "Cochez au moins un jour.",
  weekdaysInvalid: "Les jours choisis ne sont pas valides.",
  noDayInRange: "Aucun des jours choisis ne tombe entre ces deux dates.",
  startDateMissing: "Choisissez la date de début.",
  startDateInvalid: "La date de début n'est pas valide.",
  endDateInvalid: "La date de fin n'est pas valide.",
  dateOutOfRange: `Choisissez une date entre le 1er janvier ${MIN_ITEM_YEAR} et le 31 décembre ${MAX_ITEM_YEAR}.`,
  endDateBeforeStart: "La date de fin doit être le même jour que la date de début ou après.",
  startTimeMissing: "Choisissez l'heure de début.",
  startTimeInvalid: "L'heure de début n'est pas valide.",
  endTimeMissing: "Choisissez l'heure de fin.",
  endTimeInvalid: "L'heure de fin n'est pas valide.",
  endNotAfterStart: "La fin doit être après le début.",
  endTimeNotAfterStart: "L'heure de fin doit être après l'heure de début.",
  crossesMidnight: "La plage doit finir le même jour : pour aller après minuit, choisissez 24:00 comme fin.",
  ambiguousHour:
    "Choisissez une heure hors de 02:00–02:59 : lors des changements d'heure, cette heure n'existe pas ou existe deux fois.",
  alreadyEnded: "Cette campagne serait déjà terminée.",
  mediaMissing: "Choisissez au moins un design.",
  screensMissing: "Choisissez au moins un écran.",
} as const;

// Caractères de contrôle et de mise en forme invisibles (comme
// src/server/media/formats.ts) : sauts de ligne, tabulations, espaces sans
// chasse, inversion du sens d'écriture, séparateurs de ligne/paragraphe…
const HIDDEN_CHARACTERS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const HIDDEN_CHARACTERS_ALL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

// Emojis (réponse de Mehdi, T09e) : caractères affichés en emoji par défaut
// (😀, ⌚, 🎄…), modificateurs de teinte, indicateurs régionaux (drapeaux),
// sélecteur de variante emoji U+FE0F (❤️, ☀️, keycap « 1️⃣ ») et cabochon de
// touche U+20E3. Les séquences composées (ZWJ, drapeaux, teintes, étiquettes)
// contiennent toujours l'un d'eux. Les symboles de texte sans U+FE0F restent
// acceptés : ©, ®, ™, ‼, ♥, ✔, chiffres, « », €…
const EMOJI = /[\p{Emoji_Presentation}\p{Emoji_Modifier}\p{Regional_Indicator}\u{FE0F}\u{20E3}]/u;

/** Vrai si le texte contient un emoji (simple ou composé). */
export function containsEmoji(text: string): boolean {
  return EMOJI.test(text);
}

/** Heure saisie « HH:MM » (secondes « :00 » facultatives, envoyées par certains navigateurs). */
function readTime(raw: string | null | undefined): string {
  const value = (raw ?? "").trim();
  return value.length === 8 && value.endsWith(":00") ? value.slice(0, 5) : value;
}

function skippedHourMessage(day: string, time: string): string {
  const [y, m, d] = day.split("-");
  return `Le ${d}/${m}/${y} à ${time} n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00) : choisissez 03:00 ou plus tard.`;
}

function isAmbiguousHour(time: string): boolean {
  return time.startsWith("02:");
}

/** Date saisie : message d'erreur, ou null si elle est acceptable. */
function dateError(value: string, invalid: string): string | null {
  if (!isCalendarDay(value)) return invalid;
  const year = Number(value.slice(0, 4));
  if (year < MIN_ITEM_YEAR || year > MAX_ITEM_YEAR) return MESSAGES.dateOutOfRange;
  return null;
}

/**
 * Valide la saisie et renvoie la règle normalisée (nom sans espaces autour,
 * jours triés sans doublon, heures nulles si toute la journée, date de fin
 * d'une campagne « une seule fois » toujours remplie).
 * `creating` : refuse aussi une campagne déjà entièrement terminée à `now`.
 */
export function validateCampaignRule(
  input: CampaignRuleInput,
  now: Date,
  options: { creating?: boolean } = {},
): CampaignRuleValidation {
  const errors: CampaignRuleErrors = {};

  const name = (input.name ?? "").trim();
  // Un nom fait seulement d'espaces et de caractères invisibles est un nom manquant.
  if (name.replace(HIDDEN_CHARACTERS_ALL, "").trim() === "") errors.name = MESSAGES.nameMissing;
  // Avant les invisibles : une séquence ZWJ (👨‍👩‍👧) parle d'emoji, pas de caractère invisible.
  else if (containsEmoji(name)) errors.name = MESSAGES.nameEmoji;
  else if (HIDDEN_CHARACTERS.test(name)) errors.name = MESSAGES.nameInvalid;
  else if ([...name].length > NAME_MAX_LENGTH) errors.name = MESSAGES.nameTooLong;

  const frequency = (CAMPAIGN_FREQUENCIES as readonly string[]).includes(input.frequency)
    ? (input.frequency as CampaignFrequency)
    : null;
  if (frequency === null) errors.frequency = MESSAGES.frequency;

  const mode = (CAMPAIGN_MODES as readonly string[]).includes(input.mode) ? (input.mode as CampaignMode) : null;
  if (mode === null) errors.mode = MESSAGES.mode;

  if (input.mediaIds && input.mediaIds.length === 0) errors.mediaIds = MESSAGES.mediaMissing;
  if (input.screenIds && input.screenIds.length === 0) errors.screenIds = MESSAGES.screensMissing;

  // Jours cochés (« certains jours » seulement).
  let weekdays: number[] = [];
  if (frequency === "weekdays") {
    const raw = (input.weekdays ?? []).map((d) => (typeof d === "number" ? d : Number(String(d).trim())));
    if (raw.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) errors.weekdays = MESSAGES.weekdaysInvalid;
    else if (raw.length === 0) errors.weekdays = MESSAGES.weekdaysMissing;
    else weekdays = [...new Set(raw)].sort((a, b) => a - b);
  }

  // Dates.
  const startDate = (input.startDate ?? "").trim();
  let endDate: string | null = (input.endDate ?? "").trim() || null;
  if (startDate === "") errors.startDate = MESSAGES.startDateMissing;
  else {
    const e = dateError(startDate, MESSAGES.startDateInvalid);
    if (e) errors.startDate = e;
  }
  if (endDate !== null) {
    const e = dateError(endDate, MESSAGES.endDateInvalid);
    if (e) errors.endDate = e;
    else if (!errors.startDate && endDate < startDate) errors.endDate = MESSAGES.endDateBeforeStart;
  }
  if (frequency === "once" && endDate === null) endDate = startDate;

  // Heures.
  const allDay = input.allDay === true;
  let startTime: string | null = null;
  let endTime: string | null = null;
  if (!allDay) {
    startTime = readTime(input.startTime);
    endTime = readTime(input.endTime);
    if (startTime === "") errors.startTime = MESSAGES.startTimeMissing;
    else if (!isWallTime(startTime)) errors.startTime = MESSAGES.startTimeInvalid;
    if (endTime === "") errors.endTime = MESSAGES.endTimeMissing;
    else if (!isWallTime(endTime, true)) errors.endTime = MESSAGES.endTimeInvalid;
  }

  if ((frequency === "daily" || frequency === "weekdays") && !allDay) {
    const startOk = !errors.startTime;
    const endOk = !errors.endTime;
    if (startOk && endOk) {
      // « HH:MM » se compare comme du texte ; « 24:00 » est après tout le reste.
      if (endTime! < startTime!) errors.endTime = MESSAGES.crossesMidnight;
      else if (endTime === startTime) errors.endTime = MESSAGES.endTimeNotAfterStart;
    }
    if (startOk && isAmbiguousHour(startTime!)) errors.startTime = MESSAGES.ambiguousHour;
    if (endOk && !errors.endTime && isAmbiguousHour(endTime!)) errors.endTime = MESSAGES.ambiguousHour;
  }

  if (frequency === "once" && !allDay && !errors.startDate && !errors.endDate) {
    // Heure sautée refusée ; heure répétée : la première (comparaison des instants plus bas).
    if (startTime !== null && !errors.startTime && parisInstants(startDate, startTime).length === 0) {
      errors.startTime = skippedHourMessage(startDate, startTime);
    }
    if (endTime !== null && !errors.endTime && parisInstants(endDate!, endTime).length === 0) {
      errors.endTime = skippedHourMessage(endDate!, endTime);
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };

  const rule: CampaignRule = {
    name,
    frequency: frequency!,
    weekdays,
    allDay,
    startTime,
    endTime,
    startDate,
    endDate,
    mode: mode!,
  };

  if (rule.frequency === "once" && !allDay) {
    const start = parisInstants(startDate, startTime!)[0]!;
    const end = parisInstants(endDate!, endTime!)[0]!;
    if (end.getTime() <= start.getTime()) {
      return {
        ok: false,
        errors: endDate === startDate ? { endTime: MESSAGES.endTimeNotAfterStart } : { endDate: MESSAGES.endNotAfterStart },
      };
    }
  }

  if (rule.frequency === "weekdays" && rule.endDate !== null) {
    // Aucun jour coché entre la date de début et la date de fin (incluses).
    if (lastOccurrenceDay(rule) === null) {
      return { ok: false, errors: { weekdays: MESSAGES.noDayInRange } };
    }
  }

  if (options.creating) {
    const lastEnd = lastOccurrenceEnd(rule);
    if (lastEnd !== null && lastEnd.getTime() <= now.getTime()) {
      return { ok: false, errors: { endDate: MESSAGES.alreadyEnded } };
    }
  }

  return { ok: true, rule };
}

