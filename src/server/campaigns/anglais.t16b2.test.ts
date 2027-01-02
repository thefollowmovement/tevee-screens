// T16b2 : moteur des campagnes en anglais — phrase « En clair », aperçu de la
// semaine, état, période, refus par code et messages de mise à jour. Le
// français reste strictement identique (langue par défaut). Heures : toujours
// celles de Paris, y compris autour des changements d'heure (29 mars et
// 25 octobre 2026).
import { describe, expect, it } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { describeCampaign, formatCalendarDay, formatCalendarDayIn } from "./describe";
import { campaignState, formatCampaignState } from "./occurrences";
import type { CampaignTiming } from "./rule";
import { CAMPAIGN_MESSAGES as SYNC, campaignSyncFailureMessage } from "./sync-messages";
import { campaignErrorText, checkCampaignRule, MESSAGES, validateCampaignRule, type CampaignRuleInput } from "./validate";
import { formatShortDay, formatWeekTitle, weekPreview } from "./week-preview";

/** Espace insécable avant AM/PM → espace simple, pour lire les attentes. */
const plain = (text: string) => text.replace(/ /g, " ");

function rule(overrides: Partial<CampaignTiming> = {}): CampaignTiming {
  return {
    frequency: "daily",
    weekdays: [],
    allDay: false,
    startTime: "18:00",
    endTime: "20:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    ...overrides,
  };
}

const english = (r: CampaignTiming, options: Parameters<typeof describeCampaign>[1] = {}) =>
  plain(describeCampaign(r, { ...options, locale: "en" }));

/** Aucune lettre ni ponctuation française dans un texte anglais. */
function expectNoFrenchLetters(text: string) {
  expect(text, text).not.toMatch(/[àâçéèêëîïôûùüÿœ«»]/i);
  expect(text, text).not.toMatch(/\b(le|la|du|au|de|à|tous|jours|toute|journée|minuit|rien)\b/);
}

describe("T16b2 : phrase « In plain words » en anglais", () => {
  it("tous les jours, heures au format anglais (heure de Paris), période fermée", () => {
    expect(english(rule())).toBe(
      "Every day from 6:00 PM to 8:00 PM, Tuesday, December 1, 2026 through Thursday, December 31, 2026, instead of your usual content.",
    );
  });

  it("certains jours : week-end, du lundi au vendredi, liste de jours, sans date de fin, avec le reste du contenu", () => {
    expect(
      english(rule({ frequency: "weekdays", weekdays: [7, 6], allDay: true, startTime: null, endTime: null, startDate: "2026-12-05", endDate: null, mode: "rotation" })),
    ).toBe("Every Saturday and Sunday, all day, starting Saturday, December 5, 2026, with no end date, along with the rest of your content.");
    expect(english(rule({ frequency: "weekdays", weekdays: [1, 2, 3, 4, 5], startTime: "11:30", endTime: "14:00" }))).toMatch(
      /^Monday to Friday from 11:30 AM to 2:00 PM, Tuesday, December 1, 2026/,
    );
    expect(english(rule({ frequency: "weekdays", weekdays: [2, 4, 6] }))).toMatch(
      /^Every Tuesday, Thursday, and Saturday from 6:00 PM to 8:00 PM,/,
    );
    expect(english(rule({ frequency: "weekdays", weekdays: [3] }))).toMatch(/^Every Wednesday from 6:00 PM/);
    // Les 7 jours cochés = tous les jours.
    expect(english(rule({ frequency: "weekdays", weekdays: [1, 2, 3, 4, 5, 6, 7] }))).toMatch(/^Every day from/);
  });

  it("une seule fois : même jour, toute la journée, plusieurs jours, designs et écrans nommés", () => {
    const once = rule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-04", startTime: "10:00", endTime: "12:00" });
    expect(english(once, { screenNames: ["Comptoir"], mediaCount: 1 })).toBe(
      "Just once, on Friday, December 4, 2026 from 10:00 AM to 12:00 PM, 1 design on Comptoir, instead of your usual content.",
    );
    expect(english(once, { screenNames: ["Comptoir", "Vitrine", "Salle"], mediaCount: 3 })).toContain(
      "3 designs on Comptoir, Vitrine, and Salle,",
    );
    expect(english(once, { screenNames: ["A", "B", "C", "D"] })).toContain(", on 4 screens,");
    expect(english({ ...once, allDay: true, startTime: null, endTime: null })).toBe(
      "Just once, on Friday, December 4, 2026, all day, instead of your usual content.",
    );
    expect(english({ ...once, allDay: true, startTime: null, endTime: null, endDate: "2026-12-06" })).toBe(
      "Just once, non-stop from Friday, December 4, 2026 through Sunday, December 6, 2026, instead of your usual content.",
    );
  });

  it("plage qui passe minuit : « midnight », nuit du 31 décembre, fin du lendemain", () => {
    expect(english(rule({ startTime: "22:00", endTime: "24:00" }))).toMatch(/^Every day from 10:00 PM to midnight,/);
    expect(
      english(rule({ frequency: "once", startDate: "2026-12-31", endDate: "2027-01-01", startTime: "22:00", endTime: "02:00" })),
    ).toBe(
      "Just once, from Thursday, December 31, 2026 at 10:00 PM to Friday, January 1, 2027 at 2:00 AM, instead of your usual content.",
    );
    expect(
      english(rule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-05", startTime: "20:00", endTime: "24:00" })),
    ).toBe("Just once, from Friday, December 4, 2026 at 8:00 PM until the end of Saturday, December 5, 2026, instead of your usual content.");
    expect(english(rule({ startDate: "2026-12-04", endDate: "2026-12-04" }))).toBe(
      "Only on Friday, December 4, 2026, from 6:00 PM to 8:00 PM, instead of your usual content.",
    );
  });

  it("changements d'heure : l'heure dite reste celle de Paris (29 mars et 25 octobre 2026)", () => {
    expect(english(rule({ startTime: "01:00", endTime: "04:00", startDate: "2026-03-28", endDate: "2026-03-30" }))).toBe(
      "Every day from 1:00 AM to 4:00 AM, Saturday, March 28, 2026 through Monday, March 30, 2026, instead of your usual content.",
    );
    expect(
      english(rule({ frequency: "once", startDate: "2026-10-25", endDate: "2026-10-25", startTime: "01:00", endTime: "04:00", mode: "rotation" })),
    ).toBe("Just once, on Sunday, October 25, 2026 from 1:00 AM to 4:00 AM, along with the rest of your content.");
  });

  it("jamais de français dans les phrases anglaises ; le français reste identique (défaut et « fr »)", () => {
    const rules = [
      rule(),
      rule({ frequency: "weekdays", weekdays: [6, 7], allDay: true, startTime: null, endTime: null, endDate: null }),
      rule({ frequency: "once", endDate: "2026-12-02", startTime: "22:00", endTime: "24:00" }),
      rule({ frequency: "once", allDay: true, startTime: null, endTime: null }),
    ];
    for (const r of rules) {
      expectNoFrenchLetters(english(r, { screenNames: ["Bar"], mediaCount: 2 }));
      expect(describeCampaign(r, { locale: "fr", mediaCount: 2 })).toBe(describeCampaign(r, { mediaCount: 2 }));
    }
    expect(describeCampaign(rule())).toBe(
      "Tous les jours de 18:00 à 20:00, du mardi 1er décembre 2026 au jeudi 31 décembre 2026, à la place du contenu habituel.",
    );
  });

  it("jours du calendrier : anglais « Tuesday, December 1, 2026 », français inchangé", () => {
    expect(formatCalendarDayIn("en", "2026-12-01")).toBe("Tuesday, December 1, 2026");
    expect(formatCalendarDayIn("fr", "2026-12-01")).toBe("mardi 1er décembre 2026");
    expect(formatCalendarDay("2026-12-01")).toBe("mardi 1er décembre 2026");
  });
});

describe("T16b2 : aperçu de la semaine en anglais", () => {
  it("titre, jours courts, créneaux, « nothing », ligne lisible seule", () => {
    const preview = weekPreview(rule({ frequency: "weekdays", weekdays: [1, 3] }), new Date("2026-12-02T10:00:00Z"), 0, "en")!;
    expect(preview.title).toBe("Week of November 30, 2026");
    expect(preview.days.map((d) => d.label)).toEqual([
      "Mon, Nov 30",
      "Tue, Dec 1",
      "Wed, Dec 2",
      "Thu, Dec 3",
      "Fri, Dec 4",
      "Sat, Dec 5",
      "Sun, Dec 6",
    ]);
    // Lundi 30 novembre : la campagne commence le 1er décembre.
    expect(preview.days[0]!.text).toBe("Mon, Nov 30: nothing");
    expect(plain(preview.days[2]!.text)).toBe("Wed, Dec 2: 6:00 PM – 8:00 PM");
    expect(preview.days[2]!.segments).toEqual([{ from: 1080, to: 1200 }]);
  });

  it("toute la journée, jusqu'à minuit, et nuit du 31 décembre (« from » / « until »)", () => {
    const allDay = weekPreview(rule({ allDay: true, startTime: null, endTime: null }), new Date("2026-12-02T10:00:00Z"), 0, "en")!;
    expect(allDay.days[1]!.slots).toEqual(["all day"]);
    const late = weekPreview(rule({ startTime: "22:00", endTime: "24:00" }), new Date("2026-12-02T10:00:00Z"), 0, "en")!;
    expect(plain(late.days[1]!.slots[0]!)).toBe("10:00 PM – midnight");
    const newYear = weekPreview(
      rule({ frequency: "once", startDate: "2026-12-31", endDate: "2027-01-01", startTime: "22:00", endTime: "02:00" }),
      new Date("2026-12-01T10:00:00Z"),
      0,
      "en",
    )!;
    expect(newYear.title).toBe("Week of December 28, 2026");
    expect(plain(newYear.days[3]!.text)).toBe("Thu, Dec 31: from 10:00 PM");
    expect(plain(newYear.days[4]!.text)).toBe("Fri, Jan 1: until 2:00 AM");
    expect(newYear.days[5]!.text).toBe("Sat, Jan 2: nothing");
  });

  it("changements d'heure : mêmes heures murales de Paris le 29 mars et le 25 octobre 2026", () => {
    const march = weekPreview(
      rule({ startTime: "01:00", endTime: "04:00", startDate: "2026-03-28", endDate: "2026-03-30" }),
      new Date("2026-03-01T10:00:00Z"),
      0,
      "en",
    )!;
    expect(march.title).toBe("Week of March 23, 2026");
    expect(plain(march.days[5]!.text)).toBe("Sat, Mar 28: 1:00 AM – 4:00 AM");
    expect(plain(march.days[6]!.text)).toBe("Sun, Mar 29: 1:00 AM – 4:00 AM");
    expect(march.days[6]!.segments).toEqual([{ from: 60, to: 240 }]);
    const october = weekPreview(
      rule({ frequency: "once", startDate: "2026-10-25", endDate: "2026-10-25", startTime: "01:00", endTime: "04:00" }),
      new Date("2026-10-01T10:00:00Z"),
      0,
      "en",
    )!;
    expect(october.title).toBe("Week of October 19, 2026");
    expect(plain(october.days[6]!.text)).toBe("Sun, Oct 25: 1:00 AM – 4:00 AM");
  });

  it("français par défaut, identique", () => {
    const r = rule({ frequency: "weekdays", weekdays: [1, 3] });
    const now = new Date("2026-12-02T10:00:00Z");
    expect(weekPreview(r, now, 0, "fr")).toEqual(weekPreview(r, now));
    expect(weekPreview(r, now)!.days[2]!.text).toBe("mer. 2 déc.\u00a0: 18:00 – 20:00");
    expect(formatShortDay("2026-12-01")).toBe("mar. 1er déc.");
    expect(formatShortDay("2026-12-01", "en")).toBe("Tue, Dec 1");
    expect(formatWeekTitle("2026-11-30")).toBe("Semaine du 30 novembre 2026");
  });
});

describe("T16b2 : état d'une campagne en anglais", () => {
  it("en pause, en cours, terminée, prochaine (heure de Paris, année si autre année)", () => {
    const now = new Date("2026-11-20T09:00:00Z");
    expect(formatCampaignState({ kind: "paused" }, now, "en")).toBe("Paused");
    expect(formatCampaignState({ kind: "live", until: now }, now, "en")).toBe("Playing now");
    expect(formatCampaignState({ kind: "ended" }, now, "en")).toBe("Finished");
    const next = { kind: "next" as const, at: new Date("2026-11-22T09:00:00Z") };
    expect(plain(formatCampaignState(next, now, "en"))).toBe("Next: Sun, Nov 22, 10:00 AM");
    expect(plain(formatCampaignState(next, new Date("2025-12-31T12:00:00Z"), "en"))).toBe("Next: Sun, Nov 22, 2026, 10:00 AM");
    expect(formatCampaignState(next, now)).toBe("Prochaine\u00a0: dim. 22 nov. 10:00");
  });

  it("autour du passage à l'heure d'été et à l'heure d'hiver", () => {
    const now = new Date("2026-03-01T09:00:00Z");
    // 29 mars 2026 : 00:30 UTC = 01:30 à Paris (heure d'hiver) ; 01:30 UTC = 03:30 (heure d'été).
    expect(plain(formatCampaignState({ kind: "next", at: new Date("2026-03-29T00:30:00Z") }, now, "en"))).toBe(
      "Next: Sun, Mar 29, 1:30 AM",
    );
    expect(plain(formatCampaignState({ kind: "next", at: new Date("2026-03-29T01:30:00Z") }, now, "en"))).toBe(
      "Next: Sun, Mar 29, 3:30 AM",
    );
    // 25 octobre 2026 : 00:30 UTC = 02:30 (été), 01:30 UTC = 02:30 (hiver).
    expect(plain(formatCampaignState({ kind: "next", at: new Date("2026-10-25T01:30:00Z") }, now, "en"))).toBe(
      "Next: Sun, Oct 25, 2:30 AM",
    );
    // Campagne de nuit le dimanche du changement d'heure : prochain passage calculé en heure de Paris.
    const state = campaignState(
      rule({ frequency: "once", startDate: "2026-10-25", endDate: "2026-10-25", startTime: "04:00", endTime: "06:00" }),
      "active",
      new Date("2026-10-24T12:00:00Z"),
    );
    expect(plain(formatCampaignState(state, now, "en"))).toBe("Next: Sun, Oct 25, 4:00 AM");
  });
});

const NOW = new Date("2026-11-27T10:00:00Z");
function input(overrides: Partial<CampaignRuleInput> = {}): CampaignRuleInput {
  return {
    name: "Happy hour",
    frequency: "daily",
    allDay: false,
    startTime: "18:00",
    endTime: "20:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    ...overrides,
  };
}

describe("T16b2 : refus de validation par code", () => {
  it("chaque refus a un code ; anglais dans la langue demandée, français identique (constantes depuis le dictionnaire)", () => {
    const refused = checkCampaignRule(input({ name: "", frequency: "x", mode: "y", startDate: "", mediaIds: [], screenIds: [] }), NOW);
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.refs.name).toEqual({ key: "campaignError.nameMissing" });
    const enErrors = validateCampaignRule(input({ name: "", mediaIds: [], screenIds: [] }), NOW, { locale: "en" });
    expect(enErrors).toEqual({
      ok: false,
      errors: { name: "Give the campaign a name.", mediaIds: "Choose at least one design.", screenIds: "Choose at least one screen." },
    });
    // Textes français écrits en toutes lettres : identiques à T09a.
    expect(MESSAGES.nameTooLong).toBe("Le nom doit faire 80 caractères au plus.");
    expect(MESSAGES.dateOutOfRange).toBe("Choisissez une date entre le 1er janvier 2000 et le 31 décembre 2037.");
    expect(MESSAGES.alreadyEnded).toBe("Cette campagne serait déjà terminée\u00a0: choisissez une date ou une heure à venir.");
    expect(validateCampaignRule(input({ startDate: "1999-01-01" }), NOW, { locale: "en" })).toEqual({
      ok: false,
      errors: { startDate: "Choose a date between January 1, 2000 and December 31, 2037." },
    });
  });

  it("heure sautée du 29 mars 2026 : date et heure au format de chaque langue", () => {
    const once = input({ frequency: "once", startDate: "2026-03-29", endDate: "2026-03-29", startTime: "02:30", endTime: "04:00" });
    const en = validateCampaignRule(once, new Date("2026-03-01T10:00:00Z"), { locale: "en" });
    expect(en.ok).toBe(false);
    if (en.ok) return;
    expect(plain(en.errors.startTime!)).toBe(
      "Sunday, March 29, 2026 at 2:30 AM doesn't exist in Paris (the clocks go forward from 2:00 AM to 3:00 AM that night): choose 3:00 AM or later.",
    );
    const fr = validateCampaignRule(once, new Date("2026-03-01T10:00:00Z"));
    expect(fr.ok || fr.errors.startTime).toBe(
      "Le 29/03/2026 à 02:30 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00)\u00a0: choisissez 03:00 ou plus tard.",
    );
    expect(campaignErrorText("en", { key: "campaignError.skippedHour", params: { day: "2026-03-29", time: "02:00" } })).not.toContain(
      "{",
    );
  });

  it("récurrence : 02:xx refusé (heure qui n'existe pas ou existe deux fois), fin avant début, campagne déjà terminée", () => {
    const amb = validateCampaignRule(input({ startTime: "02:15" }), NOW, { locale: "en" });
    expect(amb.ok || amb.errors.startTime).toBe(en["campaignError.ambiguousHour"]);
    const cross = validateCampaignRule(input({ startTime: "22:00", endTime: "01:00" }), NOW, { locale: "en" });
    expect(cross.ok || cross.errors.endTime).toBe(en["campaignError.crossesMidnight"]);
    const ended = validateCampaignRule(input({ startDate: "2026-01-01", endDate: "2026-01-31" }), NOW, { creating: true, locale: "en" });
    expect(ended.ok || ended.errors.endDate).toBe("This campaign would already be over: choose a later date or time.");
    expect(ended.ok || ended.errors.endDate).not.toBe(fr["campaignError.alreadyEnded"]);
  });
});

describe("T16b2 : messages de mise à jour des écrans par code", () => {
  it("message connu du worker → traduit ; inconnu ou technique → message générique, jamais le texte brut", () => {
    expect(campaignSyncFailureMessage(SYNC.mediaNotReady, "en")).toBe(en["campaignSync.mediaNotReady"]);
    expect(campaignSyncFailureMessage(` ${SYNC.screenNotReady} `, "en")).toBe(en["campaignSync.screenNotReady"]);
    expect(campaignSyncFailureMessage("Xibo : erreur HTTP 500", "en")).toBe(en["campaignSync.failed"]);
    expect(campaignSyncFailureMessage(SYNC.requestedAgain, "en")).toBe(en["campaignSync.failed"]);
    expect(campaignSyncFailureMessage(null, "en")).toBe(en["campaignSync.failed"]);
    // Français : texte d'avant (constantes fabriquées depuis le dictionnaire).
    expect(SYNC.screenNotReady).toBe("Un écran de la campagne n'est pas encore prêt\u00a0: l'équipe Tevee termine sa mise en service.");
    expect(campaignSyncFailureMessage(SYNC.mediaNotReady)).toBe(SYNC.mediaNotReady);
    for (const key of Object.keys(en).filter((k) => k.startsWith("campaign"))) {
      expect(en[key as keyof typeof en].toLowerCase(), key).not.toMatch(/xibo|layout|display group|schedule|event|playlist/);
    }
  });
});
