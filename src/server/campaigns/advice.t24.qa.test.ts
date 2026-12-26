// QA T24 : cas limites des conseils de campagne — minuit, changements d'heure
// (29/03/2026 et 25/10/2026) pour « tous les jours », créneau qui passe
// minuit, plage de 59 min, réglage serveur invalide, textes anglais, et
// jamais de refus à l'enregistrement à cause d'un conseil.
import { describe, expect, it } from "vitest";
import { adviceText, campaignAdviceWarnings, DEFAULT_CAMPAIGN_ADVICE, shortSlotText } from "./advice";
import { readCampaignAdviceSettings } from "./advice-settings";
import type { CampaignTiming } from "./rule";
import { validateCampaignRule } from "./validate";

const once = (patch: Partial<CampaignTiming> = {}): CampaignTiming => ({
  frequency: "once",
  weekdays: [],
  allDay: false,
  startTime: "11:10",
  endTime: "12:10",
  startDate: "2026-12-02",
  endDate: null,
  mode: "replace",
  ...patch,
});
const daily = (patch: Partial<CampaignTiming> = {}): CampaignTiming =>
  once({ frequency: "daily", startDate: "2026-12-01", endDate: "2026-12-31", ...patch });
const create = { creating: true };
const edit = { creating: false };

describe("QA T24 — autour de minuit (heure de Paris)", () => {
  // 2 décembre 2026, heure d'hiver : 23:56 à Paris = 22:56 UTC.
  it("une seule fois à 00:00 le lendemain : 23:55:01 → bientôt ; 23:55 → non", () => {
    const rule = once({ startDate: "2026-12-03", startTime: "00:00", endTime: "02:00" });
    expect(campaignAdviceWarnings(rule, new Date("2026-12-02T22:55:01Z"), DEFAULT_CAMPAIGN_ADVICE, create).startsSoon).toBe(true);
    expect(campaignAdviceWarnings(rule, new Date("2026-12-02T22:55:00Z"), DEFAULT_CAMPAIGN_ADVICE, create).startsSoon).toBe(false);
  });

  it("toute la journée à partir de demain, créée à 23:57 : bientôt", () => {
    const rule = daily({ allDay: true, startTime: null, endTime: null, startDate: "2026-12-03" });
    expect(campaignAdviceWarnings(rule, new Date("2026-12-02T22:57:00Z"), DEFAULT_CAMPAIGN_ADVICE, create)).toEqual({
      startsSoon: true,
      shortSlot: false,
    });
  });

  it("tous les jours 00:00–08:00, à 23:58 : le créneau de demain (00:00) compte → bientôt", () => {
    const rule = daily({ startTime: "00:00", endTime: "08:00" });
    expect(campaignAdviceWarnings(rule, new Date("2026-12-10T22:58:00Z"), DEFAULT_CAMPAIGN_ADVICE, edit).startsSoon).toBe(true);
  });

  it("tous les jours, créneau du jour fini : prochain créneau demain → pas « bientôt »", () => {
    const rule = daily({ startTime: "08:00", endTime: "10:00" });
    expect(campaignAdviceWarnings(rule, new Date("2026-12-10T12:00:00Z"), DEFAULT_CAMPAIGN_ADVICE, create).startsSoon).toBe(false);
  });

  it("plage qui finit à minuit : 23:01–24:00 (59 min) courte ; 23:00–24:00 non", () => {
    const now = new Date("2026-11-20T10:00:00Z");
    expect(campaignAdviceWarnings(daily({ startTime: "23:01", endTime: "24:00" }), now).shortSlot).toBe(true);
    expect(campaignAdviceWarnings(daily({ startTime: "23:00", endTime: "24:00" }), now).shortSlot).toBe(false);
  });

  it("tous les jours 00:00–00:59 : courte (59 min)", () => {
    expect(campaignAdviceWarnings(daily({ startTime: "00:00", endTime: "00:59" }), new Date("2026-11-20T10:00:00Z")).shortSlot).toBe(true);
  });
});

describe("QA T24 — créneau qui passe minuit (22:00 → 01:00)", () => {
  const now = new Date("2026-11-20T10:00:00Z");

  it("une seule fois, 22:00 le 2 → 01:00 le 3 : 3 h, pas courte", () => {
    const rule = once({ startTime: "22:00", endTime: "01:00", endDate: "2026-12-03" });
    expect(validateCampaignRule({ ...rule, name: "Nuit" }, now).ok).toBe(true);
    expect(campaignAdviceWarnings(rule, now)).toEqual({ startsSoon: false, shortSlot: false });
  });

  it("une seule fois, 23:30 → 00:29 le lendemain : 59 min → courte ; 00:30 → non", () => {
    const rule = once({ startTime: "23:30", endTime: "00:29", endDate: "2026-12-03" });
    expect(campaignAdviceWarnings(rule, now).shortSlot).toBe(true);
    expect(campaignAdviceWarnings({ ...rule, endTime: "00:30" }, now).shortSlot).toBe(false);
  });

  it("tous les jours 22:00–01:00 : refusé à la saisie (le formulaire n'affiche alors aucun avertissement)", () => {
    const check = validateCampaignRule({ ...daily({ startTime: "22:00", endTime: "01:00" }), name: "Nuit" }, now);
    expect(check.ok).toBe(false);
  });
});

describe("QA T24 — changements d'heure, « tous les jours »", () => {
  it("29/03/2026 : tous les jours 03:00–06:00, à 01:57 (heure d'hiver) → 3 minutes → bientôt (pas 1 h 03)", () => {
    const rule = daily({ startDate: "2026-03-20", endDate: "2026-04-10", startTime: "03:00", endTime: "06:00" });
    expect(campaignAdviceWarnings(rule, new Date("2026-03-29T00:57:00Z"), DEFAULT_CAMPAIGN_ADVICE, edit).startsSoon).toBe(true);
    expect(campaignAdviceWarnings(rule, new Date("2026-03-29T00:55:00Z"), DEFAULT_CAMPAIGN_ADVICE, edit).startsSoon).toBe(false);
  });

  it("29/03/2026 : tous les jours 01:00–03:00 dure 1 h ce jour-là (pas 2 h) → pas courte (borne 1 h)", () => {
    const rule = daily({ startDate: "2026-03-28", endDate: "2026-03-30", startTime: "01:00", endTime: "03:00" });
    expect(campaignAdviceWarnings(rule, new Date("2026-03-01T10:00:00Z")).shortSlot).toBe(false);
  });

  it("29/03/2026 : tous les jours 01:30–03:29 ne dure que 59 min ce jour-là → courte", () => {
    const rule = daily({ startDate: "2026-03-28", endDate: "2026-03-30", startTime: "01:30", endTime: "03:29" });
    expect(campaignAdviceWarnings(rule, new Date("2026-03-01T10:00:00Z")).shortSlot).toBe(true);
    // Le jour du changement d'heure déjà passé : plus d'avertissement.
    expect(campaignAdviceWarnings(rule, new Date("2026-03-29T12:00:00Z")).shortSlot).toBe(false);
  });

  it("25/10/2026 : tous les jours 02:30–03:00 dure 1 h 30 ce jour-là, 30 min les autres → courte", () => {
    const rule = daily({ startDate: "2026-10-24", endDate: "2026-10-26", startTime: "02:30", endTime: "03:00" });
    expect(campaignAdviceWarnings(rule, new Date("2026-10-01T10:00:00Z")).shortSlot).toBe(true);
    // Seulement le 25/10 : 1 h 30 → pas courte.
    expect(campaignAdviceWarnings({ ...rule, startDate: "2026-10-25", endDate: "2026-10-25" }, new Date("2026-10-01T10:00:00Z")).shortSlot).toBe(false);
  });

  it("25/10/2026 : tous les jours 02:00–04:00, à 02:58 (2e passage, hiver) : créneau déjà commencé → bientôt seulement à la création", () => {
    const rule = daily({ startDate: "2026-10-20", endDate: "2026-10-30", startTime: "02:00", endTime: "04:00" });
    const now = new Date("2026-10-25T01:58:00Z");
    expect(campaignAdviceWarnings(rule, now, DEFAULT_CAMPAIGN_ADVICE, create).startsSoon).toBe(true);
    expect(campaignAdviceWarnings(rule, now, DEFAULT_CAMPAIGN_ADVICE, edit).startsSoon).toBe(false);
  });

  it("25/10/2026 : tous les jours 03:00–05:00, à 02:56 heure d'hiver (01:56 UTC) → 4 min → bientôt ; à 02:56 heure d'été (00:56 UTC) → non", () => {
    const rule = daily({ startDate: "2026-10-20", endDate: "2026-10-30", startTime: "03:00", endTime: "05:00" });
    expect(campaignAdviceWarnings(rule, new Date("2026-10-25T01:56:00Z")).startsSoon).toBe(true);
    expect(campaignAdviceWarnings(rule, new Date("2026-10-25T00:56:00Z")).startsSoon).toBe(false);
  });
});

describe("QA T24 — autres cas", () => {
  it("campagne sans date de fin : calcul borné et rapide (pas de boucle sans fin)", () => {
    const rule = daily({ endDate: null, startTime: "17:00", endTime: "17:59" });
    const t0 = performance.now();
    expect(campaignAdviceWarnings(rule, new Date("2026-11-20T10:00:00Z")).shortSlot).toBe(true);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it("certains jours sans jour qui tombe dans la période : aucun avertissement, aucune erreur", () => {
    // Du mardi 1er au mercredi 2 décembre, seulement le dimanche.
    const rule = daily({ frequency: "weekdays", weekdays: [7], startDate: "2026-12-01", endDate: "2026-12-02", startTime: "10:00", endTime: "10:30" });
    expect(campaignAdviceWarnings(rule, new Date("2026-11-20T10:00:00Z"))).toEqual({ startsSoon: false, shortSlot: false });
  });

  it("campagne lointaine (dans 6 mois) : créneau court quand même signalé", () => {
    const rule = once({ startDate: "2027-06-01", startTime: "10:00", endTime: "10:30" });
    expect(campaignAdviceWarnings(rule, new Date("2026-12-01T10:00:00Z")).shortSlot).toBe(true);
  });

  it("modification d'une campagne en cours dont il reste 10 minutes : le créneau entier compte (2 h, pas courte)", () => {
    const rule = once({ startTime: "10:00", endTime: "12:00" });
    // 11:50 à Paris.
    expect(campaignAdviceWarnings(rule, new Date("2026-12-02T10:50:00Z"), DEFAULT_CAMPAIGN_ADVICE, edit)).toEqual({
      startsSoon: false,
      shortSlot: false,
    });
  });
});

describe("QA T24 — réglage serveur invalide ou à 0", () => {
  it.each(["0", "00", "-0", "+5", "0x10", "٥", " ", "\t", "5 min", "5,5", "NaN", "Infinity", "10081"])(
    "« %s » → valeur par défaut",
    (raw) => {
      expect(readCampaignAdviceSettings({ SCREEN_COLLECT_INTERVAL_MIN: raw, CAMPAIGN_ADVISED_DURATION_MIN: raw })).toEqual(DEFAULT_CAMPAIGN_ADVICE);
    },
  );

  it("valeurs limites acceptées : 05 → 5, 10080 (une semaine), espaces et retour à la ligne autour", () => {
    expect(readCampaignAdviceSettings({ SCREEN_COLLECT_INTERVAL_MIN: "05", CAMPAIGN_ADVISED_DURATION_MIN: "10080" })).toEqual({
      collectIntervalMinutes: 5,
      advisedMinDurationMinutes: 10080,
    });
    expect(readCampaignAdviceSettings({ SCREEN_COLLECT_INTERVAL_MIN: "\t7\n" }).collectIntervalMinutes).toBe(7);
  });

  it("un seul des deux réglages invalide : l'autre est gardé", () => {
    expect(readCampaignAdviceSettings({ SCREEN_COLLECT_INTERVAL_MIN: "0", CAMPAIGN_ADVISED_DURATION_MIN: "30" })).toEqual({
      collectIntervalMinutes: 5,
      advisedMinDurationMinutes: 30,
    });
  });

  it("sans argument : lit process.env", () => {
    const saved = { a: process.env.SCREEN_COLLECT_INTERVAL_MIN, b: process.env.CAMPAIGN_ADVISED_DURATION_MIN };
    try {
      process.env.SCREEN_COLLECT_INTERVAL_MIN = "2";
      process.env.CAMPAIGN_ADVISED_DURATION_MIN = "45";
      expect(readCampaignAdviceSettings()).toEqual({ collectIntervalMinutes: 2, advisedMinDurationMinutes: 45 });
    } finally {
      if (saved.a === undefined) delete process.env.SCREEN_COLLECT_INTERVAL_MIN;
      else process.env.SCREEN_COLLECT_INTERVAL_MIN = saved.a;
      if (saved.b === undefined) delete process.env.CAMPAIGN_ADVISED_DURATION_MIN;
      else process.env.CAMPAIGN_ADVISED_DURATION_MIN = saved.b;
    }
  });
});

describe("QA T24 — textes anglais", () => {
  it("1 minute / 2 heures / 90 minutes / 1 minute conseillée", () => {
    expect(adviceText("en", { collectIntervalMinutes: 1, advisedMinDurationMinutes: 120 })).toBe(
      "Your screens check for updates every minute. To make sure your campaign plays: set it up at least 1 minute before it starts, and plan at least 2 hours of airtime.",
    );
    expect(adviceText("en", { collectIntervalMinutes: 60, advisedMinDurationMinutes: 90 })).toBe(
      "Your screens check for updates every hour. To make sure your campaign plays: set it up at least 1 hour before it starts, and plan at least 90 minutes of airtime.",
    );
    expect(adviceText("en", { collectIntervalMinutes: 10, advisedMinDurationMinutes: 60 })).toContain("every 10 minutes");
    expect(shortSlotText("en", { collectIntervalMinutes: 5, advisedMinDurationMinutes: 1 })).toBe(
      "Short airtime: a campaign shorter than 1 minute may go almost unnoticed.",
    );
    expect(shortSlotText("en", { collectIntervalMinutes: 5, advisedMinDurationMinutes: 30 })).toBe(
      "Short airtime: a campaign shorter than 30 minutes may go almost unnoticed.",
    );
  });

  it("aucun mot français dans les textes anglais, aucun mot anglais technique dans les textes français", () => {
    for (const s of [
      { collectIntervalMinutes: 5, advisedMinDurationMinutes: 60 },
      { collectIntervalMinutes: 1, advisedMinDurationMinutes: 1 },
      { collectIntervalMinutes: 120, advisedMinDurationMinutes: 180 },
    ]) {
      expect(`${adviceText("en", s)} ${shortSlotText("en", s)}`).not.toMatch(/écran|campagne|diffusion|heure|moins|chaque|toutes/);
      expect(`${adviceText("fr", s)} ${shortSlotText("fr", s)}`).not.toMatch(/\{|\}|undefined|NaN|xibo|collect/i);
      expect(`${adviceText("en", s)} ${shortSlotText("en", s)}`).not.toMatch(/\{|\}|undefined|NaN|xibo|collect/i);
    }
  });
});
