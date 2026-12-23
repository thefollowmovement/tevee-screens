// T24 : conseils du formulaire de campagne (fonctions pures + réglage serveur).
// Bornes 4 min 59 / 5 min et 59 min / 1 h, « tous les jours », « certains
// jours », changements d'heure de Paris (29/03/2026 et 25/10/2026), textes
// exacts du backlog en français, anglais, réglage lu côté serveur.
import { describe, expect, it } from "vitest";
import { adviceText, campaignAdviceWarnings, DEFAULT_CAMPAIGN_ADVICE, shortSlotText } from "./advice";
import { readCampaignAdviceSettings } from "./advice-settings";
import type { CampaignTiming } from "./rule";

const MIN = 60_000;
const SEC = 1_000;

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

/** 2 décembre 2026, 11:10 à Paris (heure d'hiver, UTC+1). */
const START = new Date("2026-12-02T10:10:00Z");
const at = (msBeforeStart: number) => new Date(START.getTime() - msBeforeStart);

describe("T24 — « commence très bientôt » (moins de 5 minutes)", () => {
  it("bornes : 4 min 59 avant → avertissement ; 5 min avant → rien", () => {
    expect(campaignAdviceWarnings(once(), at(4 * MIN + 59 * SEC)).startsSoon).toBe(true);
    expect(campaignAdviceWarnings(once(), at(5 * MIN)).startsSoon).toBe(false);
    expect(campaignAdviceWarnings(once(), at(5 * MIN + SEC)).startsSoon).toBe(false);
    expect(campaignAdviceWarnings(once(), at(0)).startsSoon).toBe(true);
  });

  it("tous les jours / certains jours : le prochain créneau compte (heure de Paris)", () => {
    expect(campaignAdviceWarnings(daily(), at(4 * MIN + 59 * SEC)).startsSoon).toBe(true);
    expect(campaignAdviceWarnings(daily(), at(5 * MIN)).startsSoon).toBe(false);
    // Mercredi 2 décembre coché : bientôt ; seulement le jeudi : non.
    expect(campaignAdviceWarnings(daily({ frequency: "weekdays", weekdays: [3] }), at(2 * MIN)).startsSoon).toBe(true);
    expect(campaignAdviceWarnings(daily({ frequency: "weekdays", weekdays: [4] }), at(2 * MIN)).startsSoon).toBe(false);
  });

  it("créneau déjà commencé : averti à la création seulement (une modification n'est pas « un début »)", () => {
    const during = new Date(START.getTime() + 10 * MIN);
    expect(campaignAdviceWarnings(once(), during, DEFAULT_CAMPAIGN_ADVICE, { creating: true }).startsSoon).toBe(true);
    expect(campaignAdviceWarnings(once(), during, DEFAULT_CAMPAIGN_ADVICE, { creating: false }).startsSoon).toBe(false);
  });

  it("campagne terminée : aucun avertissement", () => {
    const after = new Date(START.getTime() + 2 * 3_600_000);
    expect(campaignAdviceWarnings(once(), after, DEFAULT_CAMPAIGN_ADVICE, { creating: true })).toEqual({
      startsSoon: false,
      shortSlot: false,
    });
  });

  it("changement d'heure de mars : 01:57 (hiver) → 03:00 (été) le 29/03/2026 = 3 minutes, pas 1 h 03", () => {
    const rule = once({ startDate: "2026-03-29", startTime: "03:00", endTime: "06:00" });
    // 01:57 à Paris (UTC+1) = 00:57 UTC ; 03:00 à Paris (UTC+2) = 01:00 UTC.
    expect(campaignAdviceWarnings(rule, new Date("2026-03-29T00:57:00Z")).startsSoon).toBe(true);
    expect(campaignAdviceWarnings(rule, new Date("2026-03-29T00:55:00Z")).startsSoon).toBe(false);
  });

  it("changement d'heure d'octobre : 02:58 (2e passage, hiver) → 03:00 = 2 minutes", () => {
    const rule = once({ startDate: "2026-10-25", startTime: "03:00", endTime: "06:00" });
    // 02:58 heure d'hiver = 01:58 UTC ; 03:00 (UTC+1) = 02:00 UTC.
    expect(campaignAdviceWarnings(rule, new Date("2026-10-25T01:58:00Z")).startsSoon).toBe(true);
    // 02:58 heure d'été (1er passage) = 00:58 UTC : encore 1 h 02.
    expect(campaignAdviceWarnings(rule, new Date("2026-10-25T00:58:00Z")).startsSoon).toBe(false);
  });
});

describe("T24 — « diffusion courte » (moins d'1 heure)", () => {
  const early = new Date("2026-11-01T10:00:00Z");

  it("bornes : 59 min → avertissement ; 1 h → rien", () => {
    expect(campaignAdviceWarnings(once({ endTime: "12:09" }), early).shortSlot).toBe(true);
    expect(campaignAdviceWarnings(once({ endTime: "12:10" }), early).shortSlot).toBe(false);
  });

  it("tous les jours et certains jours : durée de la plage horaire", () => {
    expect(campaignAdviceWarnings(daily({ startTime: "17:00", endTime: "17:59" }), early).shortSlot).toBe(true);
    expect(campaignAdviceWarnings(daily({ startTime: "17:00", endTime: "18:00" }), early).shortSlot).toBe(false);
    const weekdays = daily({ frequency: "weekdays", weekdays: [1, 5], startTime: "11:00", endTime: "11:59" });
    expect(campaignAdviceWarnings(weekdays, early).shortSlot).toBe(true);
    expect(campaignAdviceWarnings({ ...weekdays, endTime: "12:00" }, early).shortSlot).toBe(false);
    expect(campaignAdviceWarnings(daily({ allDay: true, startTime: null, endTime: null }), early).shortSlot).toBe(false);
  });

  it("une seule fois sur plusieurs jours : durée totale (pas l'écart des heures)", () => {
    const rule = once({ startTime: "23:30", endTime: "00:45", endDate: "2026-12-03" });
    expect(campaignAdviceWarnings(rule, early).shortSlot).toBe(false);
    expect(campaignAdviceWarnings({ ...rule, endTime: "00:15" }, early).shortSlot).toBe(true);
  });

  it("changement d'heure de mars : 01:30 → 03:20 le 29/03/2026 ne dure que 50 minutes", () => {
    const now = new Date("2026-03-01T10:00:00Z");
    expect(campaignAdviceWarnings(once({ startDate: "2026-03-29", startTime: "01:30", endTime: "03:20" }), now).shortSlot).toBe(true);
    // Le samedi d'avant, le même horaire dure 1 h 50.
    expect(campaignAdviceWarnings(once({ startDate: "2026-03-28", startTime: "01:30", endTime: "03:20" }), now).shortSlot).toBe(false);
    // Tous les jours 10:00–11:00 autour du changement d'heure : 1 h chaque jour.
    expect(
      campaignAdviceWarnings(daily({ startDate: "2026-03-27", endDate: "2026-03-31", startTime: "10:00", endTime: "11:00" }), now).shortSlot,
    ).toBe(false);
    // Tous les jours 01:30–03:20 : le dimanche du changement d'heure, 50 minutes seulement.
    expect(
      campaignAdviceWarnings(daily({ startDate: "2026-03-27", endDate: "2026-03-31", startTime: "01:30", endTime: "03:20" }), now).shortSlot,
    ).toBe(true);
    expect(
      campaignAdviceWarnings(daily({ startDate: "2026-03-30", endDate: "2026-04-05", startTime: "01:30", endTime: "03:20" }), now).shortSlot,
    ).toBe(false);
  });

  it("changement d'heure d'octobre : 02:30 → 03:00 le 25/10/2026 dure 1 h 30 (l'heure 02:00–03:00 passe deux fois)", () => {
    const now = new Date("2026-10-01T10:00:00Z");
    expect(campaignAdviceWarnings(once({ startDate: "2026-10-25", startTime: "02:30", endTime: "03:00" }), now).shortSlot).toBe(false);
    expect(campaignAdviceWarnings(once({ startDate: "2026-10-26", startTime: "02:30", endTime: "03:00" }), now).shortSlot).toBe(true);
  });

  it("réglage différent : seuils suivis (10 min / 30 min)", () => {
    const settings = { collectIntervalMinutes: 10, advisedMinDurationMinutes: 30 };
    expect(campaignAdviceWarnings(once({ endTime: "11:40" }), at(9 * MIN), settings)).toEqual({ startsSoon: true, shortSlot: false });
    expect(campaignAdviceWarnings(once({ endTime: "11:39" }), at(10 * MIN), settings)).toEqual({ startsSoon: false, shortSlot: true });
  });

  it("date invalide : aucun avertissement, aucune erreur", () => {
    expect(campaignAdviceWarnings(once(), new Date(Number.NaN))).toEqual({ startsSoon: false, shortSlot: false });
  });
});

describe("T24 — textes", () => {
  it("français : textes exacts du backlog avec les valeurs par défaut", () => {
    expect(adviceText("fr")).toBe(
      "Vos écrans vérifient les nouveautés toutes les 5 minutes. Pour être sûr que votre campagne passe\u00a0: programmez-la au moins 5 minutes avant son début, et prévoyez au moins 1 heure de diffusion.",
    );
    expect(shortSlotText("fr")).toBe("Diffusion courte\u00a0: une campagne de moins d'1 heure risque de passer presque inaperçue.");
  });

  it("français : autres valeurs (chaque minute, 2 heures, 90 minutes, 45 minutes)", () => {
    expect(adviceText("fr", { collectIntervalMinutes: 1, advisedMinDurationMinutes: 120 })).toBe(
      "Vos écrans vérifient les nouveautés chaque minute. Pour être sûr que votre campagne passe\u00a0: programmez-la au moins 1 minute avant son début, et prévoyez au moins 2 heures de diffusion.",
    );
    expect(shortSlotText("fr", { collectIntervalMinutes: 5, advisedMinDurationMinutes: 90 })).toBe(
      "Diffusion courte\u00a0: une campagne de moins de 90 minutes risque de passer presque inaperçue.",
    );
    expect(shortSlotText("fr", { collectIntervalMinutes: 5, advisedMinDurationMinutes: 45 })).toContain("de moins de 45 minutes");
    expect(shortSlotText("fr", { collectIntervalMinutes: 5, advisedMinDurationMinutes: 1 })).toContain("de moins d'1 minute");
    expect(shortSlotText("fr", { collectIntervalMinutes: 5, advisedMinDurationMinutes: 11 })).toContain("de moins de 11 minutes");
    expect(adviceText("fr", { collectIntervalMinutes: 60, advisedMinDurationMinutes: 60 })).toContain(
      "nouveautés chaque heure. Pour être sûr que votre campagne passe\u00a0: programmez-la au moins 1 heure avant",
    );
    expect(adviceText("fr", { collectIntervalMinutes: 120, advisedMinDurationMinutes: 60 })).toContain("toutes les 2 heures");
  });

  it("anglais", () => {
    expect(adviceText("en")).toBe(
      "Your screens check for updates every 5 minutes. To make sure your campaign plays: set it up at least 5 minutes before it starts, and plan at least 1 hour of airtime.",
    );
    expect(shortSlotText("en")).toBe("Short airtime: a campaign shorter than 1 hour may go almost unnoticed.");
    expect(adviceText("en", { collectIntervalMinutes: 1, advisedMinDurationMinutes: 60 })).toContain("every minute");
  });

  it("aucun mot technique", () => {
    for (const locale of ["fr", "en"] as const) {
      expect(`${adviceText(locale)} ${shortSlotText(locale)}`).not.toMatch(/xibo|collect|playlist|layout|display/i);
    }
  });
});

describe("T24 — réglage unique côté serveur", () => {
  it("valeurs par défaut : 5 minutes et 1 heure", () => {
    expect(readCampaignAdviceSettings({})).toEqual({ collectIntervalMinutes: 5, advisedMinDurationMinutes: 60 });
    expect(DEFAULT_CAMPAIGN_ADVICE).toEqual({ collectIntervalMinutes: 5, advisedMinDurationMinutes: 60 });
  });

  it("valeurs réglées", () => {
    expect(readCampaignAdviceSettings({ SCREEN_COLLECT_INTERVAL_MIN: " 1 ", CAMPAIGN_ADVISED_DURATION_MIN: "90" })).toEqual({
      collectIntervalMinutes: 1,
      advisedMinDurationMinutes: 90,
    });
  });

  it.each(["0", "-3", "2.5", "abc", "", "1e3", "99999999"])("valeur invalide « %s » : valeur par défaut, jamais d'erreur", (raw) => {
    expect(readCampaignAdviceSettings({ SCREEN_COLLECT_INTERVAL_MIN: raw, CAMPAIGN_ADVISED_DURATION_MIN: raw })).toEqual(
      DEFAULT_CAMPAIGN_ADVICE,
    );
  });
});
