// Validation du formulaire « Nouvelle campagne / modifier une campagne » (T09a).
//
// Un message par champ, rendu par CODE (T16b2) : `checkCampaignRule` renvoie
// clé + paramètres, `validateCampaignRule` le texte dans la langue demandée
// (français par défaut, texte identique à T09a). Les heures et dates saisies
// sont des heures murales de Paris.
// - Une seule fois : heure sautée de mars (02:00–02:59) refusée, heure répétée
//   d'octobre = la première (heure d'été), comme les périodes d'affichage
//   (src/server/publish/period.ts).
// - Tous les jours / certains jours : 02:00–02:59 refusé en début et en fin
//   (cette heure n'existe pas ou existe deux fois selon le jour) ; la plage
//   finit le même jour (24:00 au plus tard).
import { DEFAULT_LOCALE, translate, translateRef, type Locale, type MessageKey, type MessageRef } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import { MAX_ITEM_YEAR, MIN_ITEM_YEAR } from "@/server/auth/period-limits";
import { isCalendarDay, isWallTime, parisInstants } from "./calendar";
import { formatCalendarDayIn } from "./describe";
import { hasForbiddenCharacters } from "@/server/text";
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
/** Refus par code (clé + paramètres), traduits au moment d'être montrés. */
export type CampaignRuleErrorRefs = Partial<Record<CampaignRuleField, MessageRef>>;

export type CampaignRuleValidation = { ok: true; rule: CampaignRule } | { ok: false; errors: CampaignRuleErrors };
export type CampaignRuleCheck = { ok: true; rule: CampaignRule } | { ok: false; refs: CampaignRuleErrorRefs };

/** Codes des refus sans paramètre variable (bornes fixes comprises). */
const REFS = {
  nameMissing: { key: "campaignError.nameMissing" },
  nameTooLong: { key: "campaignError.nameTooLong", params: { max: NAME_MAX_LENGTH } },
  nameInvalid: { key: "campaignError.nameInvalid" },
  nameEmoji: { key: "campaignError.nameEmoji" },
  frequency: { key: "campaignError.frequency" },
  mode: { key: "campaignError.mode" },
  weekdaysMissing: { key: "campaignError.weekdaysMissing" },
  weekdaysInvalid: { key: "campaignError.weekdaysInvalid" },
  noDayInRange: { key: "campaignError.noDayInRange" },
  startDateMissing: { key: "campaignError.startDateMissing" },
  startDateInvalid: { key: "campaignError.startDateInvalid" },
  endDateInvalid: { key: "campaignError.endDateInvalid" },
  dateOutOfRange: { key: "campaignError.dateOutOfRange", params: { min: MIN_ITEM_YEAR, max: MAX_ITEM_YEAR } },
  endDateBeforeStart: { key: "campaignError.endDateBeforeStart" },
  startTimeMissing: { key: "campaignError.startTimeMissing" },
  startTimeInvalid: { key: "campaignError.startTimeInvalid" },
  endTimeMissing: { key: "campaignError.endTimeMissing" },
  endTimeInvalid: { key: "campaignError.endTimeInvalid" },
  endNotAfterStart: { key: "campaignError.endNotAfterStart" },
  endTimeNotAfterStart: { key: "campaignError.endTimeNotAfterStart" },
  crossesMidnight: { key: "campaignError.crossesMidnight" },
  ambiguousHour: { key: "campaignError.ambiguousHour" },
  alreadyEnded: { key: "campaignError.alreadyEnded" },
  mediaMissing: { key: "campaignError.mediaMissing" },
  screensMissing: { key: "campaignError.screensMissing" },
} as const satisfies Record<string, MessageRef & { key: MessageKey }>;

type MessageName = keyof typeof REFS;

/** Messages d'une langue, par nom (`MESSAGES` = le français). */
export function campaignMessages(locale: Locale): { readonly [K in MessageName]: string } {
  return Object.fromEntries(Object.entries(REFS).map(([name, ref]) => [name, translateRef(locale, ref)])) as {
    [K in MessageName]: string;
  };
}

/** Messages français (fabriqués depuis le dictionnaire : texte identique à T09a). */
export const MESSAGES = campaignMessages("fr");

/**
 * Texte d'un refus de campagne dans une langue. Le paramètre `day` (jour
 * « AAAA-MM-JJ ») devient `{date}` : « 29/03/2026 » en français, « Sunday,
 * March 29, 2026 » en anglais ; `{time}` (« HH:MM » de Paris) : « 02:30 » /
 * « 2:30 AM ».
 */
export function campaignErrorText(locale: Locale, ref: MessageRef): string {
  const params: Record<string, string | number> = { ...ref.params };
  if (typeof params.day === "string") {
    const [y, m, d] = params.day.split("-");
    params.date = locale === "en" ? formatCalendarDayIn("en", params.day) : `${d}/${m}/${y}`;
    delete params.day;
  }
  if (typeof params.time === "string" && locale !== "fr") params.time = formatWallTime(locale, params.time);
  return translateRef(locale, { key: ref.key, params });
}

/** Refus par champ → textes dans la langue demandée. */
export function campaignErrorTexts(locale: Locale, refs: CampaignRuleErrorRefs): CampaignRuleErrors {
  const errors: CampaignRuleErrors = {};
  for (const [field, ref] of Object.entries(refs) as [CampaignRuleField, MessageRef][]) {
    errors[field] = campaignErrorText(locale, ref);
  }
  return errors;
}

/** Vrai si `text` est le refus « campagne déjà terminée » (dans la langue donnée). */
export function isAlreadyEnded(text: string | undefined, locale: Locale = DEFAULT_LOCALE): boolean {
  return text !== undefined && text === translate(locale, "campaignError.alreadyEnded");
}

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

function skippedHourRef(day: string, time: string): MessageRef {
  return { key: "campaignError.skippedHour", params: { day, time } };
}

function isAmbiguousHour(time: string): boolean {
  return time.startsWith("02:");
}

/** Date saisie : refus, ou null si elle est acceptable. */
function dateError(value: string, invalid: MessageRef): MessageRef | null {
  if (!isCalendarDay(value)) return invalid;
  const year = Number(value.slice(0, 4));
  if (year < MIN_ITEM_YEAR || year > MAX_ITEM_YEAR) return REFS.dateOutOfRange;
  return null;
}

/**
 * Valide la saisie et renvoie la règle normalisée (nom sans espaces autour,
 * jours triés sans doublon, heures nulles si toute la journée, date de fin
 * d'une campagne « une seule fois » toujours remplie).
 * `creating` : refuse aussi une campagne déjà entièrement terminée à `now`.
 * Refus en texte, dans la langue `locale` (français par défaut).
 */
export function validateCampaignRule(
  input: CampaignRuleInput,
  now: Date,
  options: { creating?: boolean; locale?: Locale } = {},
): CampaignRuleValidation {
  const result = checkCampaignRule(input, now, options);
  return result.ok ? result : { ok: false, errors: campaignErrorTexts(options.locale ?? DEFAULT_LOCALE, result.refs) };
}

/** Comme `validateCampaignRule`, refus par code (clé + paramètres). */
export function checkCampaignRule(
  input: CampaignRuleInput,
  now: Date,
  options: { creating?: boolean } = {},
): CampaignRuleCheck {
  const errors: CampaignRuleErrorRefs = {};

  const name = (input.name ?? "").trim();
  // Un nom fait seulement d'espaces et de caractères invisibles est un nom manquant.
  if (name.replace(HIDDEN_CHARACTERS_ALL, "").trim() === "") errors.name = REFS.nameMissing;
  // Avant les invisibles : une séquence ZWJ (👨‍👩‍👧) parle d'emoji, pas de caractère invisible.
  else if (containsEmoji(name)) errors.name = REFS.nameEmoji;
  // Moitié d'emoji isolée et contrôles : même contrôle partagé que les autres noms (T14t).
  else if (HIDDEN_CHARACTERS.test(name) || hasForbiddenCharacters(name)) errors.name = REFS.nameInvalid;
  else if ([...name].length > NAME_MAX_LENGTH) errors.name = REFS.nameTooLong;

  const frequency = (CAMPAIGN_FREQUENCIES as readonly string[]).includes(input.frequency)
    ? (input.frequency as CampaignFrequency)
    : null;
  if (frequency === null) errors.frequency = REFS.frequency;

  const mode = (CAMPAIGN_MODES as readonly string[]).includes(input.mode) ? (input.mode as CampaignMode) : null;
  if (mode === null) errors.mode = REFS.mode;

  if (input.mediaIds && input.mediaIds.length === 0) errors.mediaIds = REFS.mediaMissing;
  if (input.screenIds && input.screenIds.length === 0) errors.screenIds = REFS.screensMissing;

  // Jours cochés (« certains jours » seulement).
  let weekdays: number[] = [];
  if (frequency === "weekdays") {
    const raw = (input.weekdays ?? []).map((d) => (typeof d === "number" ? d : Number(String(d).trim())));
    if (raw.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) errors.weekdays = REFS.weekdaysInvalid;
    else if (raw.length === 0) errors.weekdays = REFS.weekdaysMissing;
    else weekdays = [...new Set(raw)].sort((a, b) => a - b);
  }

  // Dates.
  const startDate = (input.startDate ?? "").trim();
  let endDate: string | null = (input.endDate ?? "").trim() || null;
  if (startDate === "") errors.startDate = REFS.startDateMissing;
  else {
    const e = dateError(startDate, REFS.startDateInvalid);
    if (e) errors.startDate = e;
  }
  if (endDate !== null) {
    const e = dateError(endDate, REFS.endDateInvalid);
    if (e) errors.endDate = e;
    else if (!errors.startDate && endDate < startDate) errors.endDate = REFS.endDateBeforeStart;
  }
  if (frequency === "once" && endDate === null) endDate = startDate;

  // Heures.
  const allDay = input.allDay === true;
  let startTime: string | null = null;
  let endTime: string | null = null;
  if (!allDay) {
    startTime = readTime(input.startTime);
    endTime = readTime(input.endTime);
    if (startTime === "") errors.startTime = REFS.startTimeMissing;
    else if (!isWallTime(startTime)) errors.startTime = REFS.startTimeInvalid;
    if (endTime === "") errors.endTime = REFS.endTimeMissing;
    else if (!isWallTime(endTime, true)) errors.endTime = REFS.endTimeInvalid;
  }

  if ((frequency === "daily" || frequency === "weekdays") && !allDay) {
    const startOk = !errors.startTime;
    const endOk = !errors.endTime;
    if (startOk && endOk) {
      // « HH:MM » se compare comme du texte ; « 24:00 » est après tout le reste.
      if (endTime! < startTime!) errors.endTime = REFS.crossesMidnight;
      else if (endTime === startTime) errors.endTime = REFS.endTimeNotAfterStart;
    }
    if (startOk && isAmbiguousHour(startTime!)) errors.startTime = REFS.ambiguousHour;
    if (endOk && !errors.endTime && isAmbiguousHour(endTime!)) errors.endTime = REFS.ambiguousHour;
  }

  if (frequency === "once" && !allDay && !errors.startDate && !errors.endDate) {
    // Heure sautée refusée ; heure répétée : la première (comparaison des instants plus bas).
    if (startTime !== null && !errors.startTime && parisInstants(startDate, startTime).length === 0) {
      errors.startTime = skippedHourRef(startDate, startTime);
    }
    if (endTime !== null && !errors.endTime && parisInstants(endDate!, endTime).length === 0) {
      errors.endTime = skippedHourRef(endDate!, endTime);
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, refs: errors };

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
        refs: endDate === startDate ? { endTime: REFS.endTimeNotAfterStart } : { endDate: REFS.endNotAfterStart },
      };
    }
  }

  if (rule.frequency === "weekdays" && rule.endDate !== null) {
    // Aucun jour coché entre la date de début et la date de fin (incluses).
    if (lastOccurrenceDay(rule) === null) {
      return { ok: false, refs: { weekdays: REFS.noDayInRange } };
    }
  }

  if (options.creating) {
    const lastEnd = lastOccurrenceEnd(rule);
    if (lastEnd !== null && lastEnd.getTime() <= now.getTime()) {
      return { ok: false, refs: { endDate: REFS.alreadyEnded } };
    }
  }

  return { ok: true, rule };
}

