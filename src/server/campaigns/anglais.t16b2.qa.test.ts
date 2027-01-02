// QA T16b2 : moteur des campagnes en anglais, cas limites.
// - Changements d'heure 2026 (29 mars : 02:00–02:59 n'existe pas ; 25 octobre :
//   02:00–02:59 existe deux fois), plages de nuit qui les traversent.
// - Heures 12 h anglaises aux bornes (minuit, midi), fuseau de la machine sans effet.
// - Chaque refus de validation en anglais : jamais de français, de mot technique ni de code HTTP.
// - Noms saisis (émoji, guillemets, apostrophes) jamais traduits ni abîmés.
// - Endroits d'un média encore utilisé (MediaInUseError) traduits, français inchangé.
import { afterEach, describe, expect, it } from "vitest";
import { selectedScreensText, screensCountText } from "@/components/screen-picker";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { otherScreensLabel, screensLine } from "@/server/restaurants/shared-labels";
import { MediaInUseError, describeUsage, describeUsageIn } from "@/server/media/delete";
import { describeCampaign } from "./describe";
import { campaignState, formatCampaignState } from "./occurrences";
import type { CampaignTiming } from "./rule";
import { CAMPAIGN_MESSAGES as SYNC, campaignSyncFailureMessage } from "./sync-messages";
import { checkCampaignRule, validateCampaignRule, type CampaignRuleInput } from "./validate";
import { weekPreview } from "./week-preview";

const plain = (text: string) => text.replace(/[  ]/g, " ");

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

const once = (startDate: string, startTime: string | null, endDate: string, endTime: string | null): CampaignTiming =>
  rule({ frequency: "once", startDate, endDate, startTime, endTime, allDay: startTime === null });

/** Aucun reste de français, de jargon Xibo ni de code HTTP dans un texte anglais. */
function expectCleanEnglish(text: string) {
  expect(text, text).not.toMatch(/[àâçéèêëîïôûùüÿœ«»]/i);
  expect(text, text).not.toMatch(/\b(le|la|les|du|au|de|à|des|et|tous|jours|toute|journée|minuit|rien|écran|campagne)\b/i);
  expect(text, text).not.toMatch(/xibo|layout|display ?group|playlist|\bevent\b|HTTP|\b[45]\d\d\b/i);
}

// --- Changements d'heure ---------------------------------------------------------

describe("QA T16b2 : 25 octobre 2026, l'heure 02:00–02:59 existe deux fois", () => {
  it("une seule fois de 02:30 à 03:30 : phrase et aperçu en heure murale de Paris (première 02:30, heure d'été)", () => {
    const input: CampaignRuleInput = {
      name: "Nuit d'octobre",
      frequency: "once",
      allDay: false,
      startTime: "02:30",
      endTime: "03:30",
      startDate: "2026-10-25",
      endDate: "2026-10-25",
      mode: "replace",
    };
    const checked = validateCampaignRule(input, new Date("2026-10-01T10:00:00Z"), { creating: true, locale: "en" });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(plain(describeCampaign(checked.rule, { locale: "en" }))).toBe(
      "Just once, on Sunday, October 25, 2026 from 2:30 AM to 3:30 AM, instead of your usual content.",
    );
    const week = weekPreview(checked.rule, new Date("2026-10-20T10:00:00Z"), 0, "en")!;
    expect(week.title).toBe("Week of October 19, 2026");
    expect(plain(week.days[6]!.text)).toBe("Sun, Oct 25: 2:30 AM – 3:30 AM");
    expect(week.days[6]!.segments).toEqual([{ from: 150, to: 210 }]);
    // L'état « Prochaine » dit l'heure de Paris, pas l'heure UTC (00:30).
    const state = campaignState(checked.rule, "active", new Date("2026-10-24T12:00:00Z"));
    expect(plain(formatCampaignState(state, new Date("2026-10-24T12:00:00Z"), "en"))).toBe("Next: Sun, Oct 25, 2:30 AM");
  });

  it("fin à 02:15 après un début à 02:45 le 25 octobre : refus anglais « end time after start time » (pas de français)", () => {
    const refused = validateCampaignRule(
      {
        name: "Heure double",
        frequency: "once",
        allDay: false,
        startTime: "02:45",
        endTime: "02:15",
        startDate: "2026-10-25",
        endDate: "2026-10-25",
        mode: "replace",
      },
      new Date("2026-10-01T10:00:00Z"),
      { locale: "en" },
    );
    expect(refused).toEqual({ ok: false, errors: { endTime: en["campaignError.endTimeNotAfterStart"] } });
  });

  it("nuit du 24 au 25 octobre (22:00 → 04:00) : « from 10:00 PM » le samedi, « until 4:00 AM » le dimanche", () => {
    const night = once("2026-10-24", "22:00", "2026-10-25", "04:00");
    expect(plain(describeCampaign(night, { locale: "en" }))).toBe(
      "Just once, from Saturday, October 24, 2026 at 10:00 PM to Sunday, October 25, 2026 at 4:00 AM, instead of your usual content.",
    );
    const week = weekPreview(night, new Date("2026-10-20T10:00:00Z"), 0, "en")!;
    expect(plain(week.days[5]!.text)).toBe("Sat, Oct 24: from 10:00 PM");
    expect(plain(week.days[6]!.text)).toBe("Sun, Oct 25: until 4:00 AM");
    expect(week.days[6]!.segments).toEqual([{ from: 0, to: 240 }]);
    // Français inchangé.
    expect(weekPreview(night, new Date("2026-10-20T10:00:00Z"))!.days[6]!.text).toBe("dim. 25 oct.\u00a0: jusqu'à 04:00");
  });

  it("tous les jours 22:00 → minuit et toute la journée : le dimanche de 25 h reste « 10:00 PM – midnight » / « all day »", () => {
    const evening = weekPreview(rule({ startTime: "22:00", endTime: "24:00", startDate: "2026-10-01", endDate: null }), new Date("2026-10-20T10:00:00Z"), 0, "en")!;
    expect(evening.days.map((d) => plain(d.text))).toEqual([
      "Mon, Oct 19: 10:00 PM – midnight",
      "Tue, Oct 20: 10:00 PM – midnight",
      "Wed, Oct 21: 10:00 PM – midnight",
      "Thu, Oct 22: 10:00 PM – midnight",
      "Fri, Oct 23: 10:00 PM – midnight",
      "Sat, Oct 24: 10:00 PM – midnight",
      "Sun, Oct 25: 10:00 PM – midnight",
    ]);
    const allDay = weekPreview(
      rule({ allDay: true, startTime: null, endTime: null, startDate: "2026-10-25", endDate: "2026-10-25" }),
      new Date("2026-10-20T10:00:00Z"),
      0,
      "en",
    )!;
    expect(allDay.days[6]!.text).toBe("Sun, Oct 25: all day");
    expect(allDay.days[6]!.segments).toEqual([{ from: 0, to: 1440 }]);
    expect(allDay.days[5]!.text).toBe("Sat, Oct 24: nothing");
  });
});

describe("QA T16b2 : 29 mars 2026, l'heure 02:00–02:59 n'existe pas", () => {
  it("heure de FIN sautée : refus anglais sur la fin, avec le jour et l'heure au format anglais", () => {
    const refused = validateCampaignRule(
      {
        name: "Brunch",
        frequency: "once",
        allDay: false,
        startTime: "01:00",
        endTime: "02:30",
        startDate: "2026-03-29",
        endDate: "2026-03-29",
        mode: "replace",
      },
      new Date("2026-03-01T10:00:00Z"),
      { locale: "en" },
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(Object.keys(refused.errors)).toEqual(["endTime"]);
    expect(plain(refused.errors.endTime!)).toBe(
      "Sunday, March 29, 2026 at 2:30 AM doesn't exist in Paris (the clocks go forward from 2:00 AM to 3:00 AM that night): choose 3:00 AM or later.",
    );
    expectCleanEnglish(refused.errors.endTime!);
  });

  it("heure sautée sur le jour de fin d'une plage de plusieurs jours : c'est la date de fin qui est citée", () => {
    const refused = validateCampaignRule(
      {
        name: "Week-end",
        frequency: "once",
        allDay: false,
        startTime: "20:00",
        endTime: "02:00",
        startDate: "2026-03-28",
        endDate: "2026-03-29",
        mode: "replace",
      },
      new Date("2026-03-01T10:00:00Z"),
      { locale: "en" },
    );
    expect(refused.ok || plain(refused.errors.endTime!)).toBe(
      "Sunday, March 29, 2026 at 2:00 AM doesn't exist in Paris (the clocks go forward from 2:00 AM to 3:00 AM that night): choose 3:00 AM or later.",
    );
  });

  it("nuit du 28 au 29 mars (23:00 → 03:00, 3 h réelles) et 01:30 → 03:30 : heures murales intactes", () => {
    const night = once("2026-03-28", "23:00", "2026-03-29", "03:00");
    const week = weekPreview(night, new Date("2026-03-20T10:00:00Z"), 0, "en")!;
    expect(plain(week.days[5]!.text)).toBe("Sat, Mar 28: from 11:00 PM");
    expect(plain(week.days[6]!.text)).toBe("Sun, Mar 29: until 3:00 AM");
    expect(week.days[6]!.segments).toEqual([{ from: 0, to: 180 }]);
    const short = once("2026-03-29", "01:30", "2026-03-29", "03:30");
    expect(plain(describeCampaign(short, { locale: "en" }))).toBe(
      "Just once, on Sunday, March 29, 2026 from 1:30 AM to 3:30 AM, instead of your usual content.",
    );
    expect(plain(weekPreview(short, new Date("2026-03-20T10:00:00Z"), 0, "en")!.days[6]!.text)).toBe("Sun, Mar 29: 1:30 AM – 3:30 AM");
  });

  it("toute la journée le dimanche de 23 h : « all day », barre pleine", () => {
    const week = weekPreview(
      rule({ frequency: "weekdays", weekdays: [7], allDay: true, startTime: null, endTime: null, startDate: "2026-03-01", endDate: null }),
      new Date("2026-03-25T10:00:00Z"),
      0,
      "en",
    )!;
    expect(week.days[6]!.text).toBe("Sun, Mar 29: all day");
    expect(week.days[6]!.segments).toEqual([{ from: 0, to: 1440 }]);
  });

  it("« Prochaine » juste après le saut (01:00 UTC = 03:00 à Paris)", () => {
    expect(plain(formatCampaignState({ kind: "next", at: new Date("2026-03-29T01:00:00Z") }, new Date("2026-03-01T00:00:00Z"), "en"))).toBe(
      "Next: Sun, Mar 29, 3:00 AM",
    );
  });
});

// --- Heures anglaises aux bornes, fuseau de la machine -------------------------------

describe("QA T16b2 : minuit, midi, nouvel an, fuseau de la machine", () => {
  const originalTz = process.env.TZ;
  afterEach(() => {
    process.env.TZ = originalTz;
  });

  it("00:00 → « 12:00 AM », 12:00 → « 12:00 PM », 12:30 → « 12:30 PM », 23:59 → « 11:59 PM »", () => {
    expect(plain(describeCampaign(rule({ startTime: "00:00", endTime: "12:00" }), { locale: "en" }))).toMatch(
      /^Every day from 12:00 AM to 12:00 PM,/,
    );
    expect(plain(describeCampaign(rule({ startTime: "12:30", endTime: "23:59" }), { locale: "en" }))).toMatch(
      /^Every day from 12:30 PM to 11:59 PM,/,
    );
    const week = weekPreview(rule({ startTime: "00:00", endTime: "00:30" }), new Date("2026-12-02T10:00:00Z"), 0, "en")!;
    expect(plain(week.days[2]!.text)).toBe("Wed, Dec 2: 12:00 AM – 12:30 AM");
  });

  it("« Next » à minuit et à midi de Paris", () => {
    const now = new Date("2026-11-27T10:00:00Z");
    expect(plain(formatCampaignState({ kind: "next", at: new Date("2026-11-30T23:00:00Z") }, now, "en"))).toBe("Next: Tue, Dec 1, 12:00 AM");
    expect(plain(formatCampaignState({ kind: "next", at: new Date("2026-12-01T11:00:00Z") }, now, "en"))).toBe("Next: Tue, Dec 1, 12:00 PM");
  });

  it("année affichée selon l'année de Paris (31 décembre 23:30 UTC = déjà 2027 à Paris)", () => {
    const at = new Date("2027-01-02T09:00:00Z");
    // À Paris on est le 1er janvier 2027 : pas d'année à afficher.
    expect(plain(formatCampaignState({ kind: "next", at }, new Date("2026-12-31T23:30:00Z"), "en"))).toBe("Next: Sat, Jan 2, 10:00 AM");
    // Encore 2026 à Paris : année affichée.
    expect(plain(formatCampaignState({ kind: "next", at }, new Date("2026-12-31T22:30:00Z"), "en"))).toBe(
      "Next: Sat, Jan 2, 2027, 10:00 AM",
    );
  });

  it("fuseau de la machine (Los Angeles, Tokyo) sans effet sur les textes anglais", () => {
    const r = once("2026-10-24", "22:00", "2026-10-25", "04:00");
    const now = new Date("2026-10-20T10:00:00Z");
    const reference = {
      sentence: describeCampaign(r, { locale: "en" }),
      week: weekPreview(r, now, 0, "en"),
      next: formatCampaignState({ kind: "next", at: new Date("2026-10-25T01:30:00Z") }, now, "en"),
    };
    for (const tz of ["America/Los_Angeles", "Asia/Tokyo", "UTC"]) {
      process.env.TZ = tz;
      expect(describeCampaign(r, { locale: "en" }), tz).toBe(reference.sentence);
      expect(weekPreview(r, now, 0, "en"), tz).toEqual(reference.week);
      expect(formatCampaignState({ kind: "next", at: new Date("2026-10-25T01:30:00Z") }, now, "en"), tz).toBe(reference.next);
    }
  });
});

// --- Refus de validation ---------------------------------------------------------------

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
    mediaIds: ["m"],
    screenIds: ["s"],
    ...overrides,
  };
}

const BAD_INPUTS: readonly [string, Partial<CampaignRuleInput>, { creating?: boolean }?][] = [
  ["nom vide", { name: "" }],
  ["nom fait d'espaces et d'invisibles", { name: " ​  " }],
  ["nom avec émoji", { name: "Promo 🍕" }],
  ["nom avec drapeau", { name: "Fête 🇫🇷" }],
  ["nom avec saut de ligne", { name: "Promo\nsoir" }],
  ["nom trop long", { name: "x".repeat(81) }],
  ["fréquence inconnue", { frequency: "hourly" }],
  ["mode inconnu", { mode: "xibo" }],
  ["aucun jour coché", { frequency: "weekdays", weekdays: [] }],
  ["jour 8", { frequency: "weekdays", weekdays: ["8"] }],
  ["aucun jour coché dans la période", { frequency: "weekdays", weekdays: [7], startDate: "2026-12-01", endDate: "2026-12-04" }],
  ["date de début vide", { startDate: "" }],
  ["30 février", { startDate: "2026-02-30" }],
  ["date de fin invalide", { endDate: "31/12/2026" }],
  ["1999", { startDate: "1999-12-31" }],
  ["2038", { endDate: "2038-01-01" }],
  ["fin avant début", { startDate: "2026-12-10", endDate: "2026-12-01" }],
  ["heure de début vide", { startTime: "" }],
  ["25:00", { startTime: "25:00" }],
  ["heure de fin vide", { endTime: "" }],
  ["24:01", { endTime: "24:01" }],
  ["texte à la place d'une heure", { startTime: "<script>", endTime: "midi" }],
  ["plage qui passe minuit (répétée)", { startTime: "22:00", endTime: "01:00" }],
  ["début = fin", { startTime: "18:00", endTime: "18:00" }],
  ["02:30 en récurrence", { startTime: "02:30", endTime: "05:00" }],
  ["02:59 en fin de récurrence", { startTime: "01:00", endTime: "02:59" }],
  ["une seule fois, fin avant début (jours différents)", { frequency: "once", startDate: "2026-12-02", endDate: "2026-12-02", startTime: "10:00", endTime: "09:00" }],
  ["une seule fois, jour de fin avant le jour de début", { frequency: "once", startDate: "2026-12-02", endDate: "2026-12-01", startTime: "10:00", endTime: "12:00" }],
  ["heure sautée (début)", { frequency: "once", startDate: "2026-03-29", endDate: "2026-03-29", startTime: "02:00", endTime: "05:00" }],
  ["déjà terminée", { startDate: "2026-01-01", endDate: "2026-01-31" }, { creating: true }],
  ["aucun design", { mediaIds: [] }],
  ["aucun écran", { screenIds: [] }],
];

describe("QA T16b2 : chaque refus de validation, en anglais", () => {
  for (const [label, overrides, options] of BAD_INPUTS) {
    it(`${label} : refus anglais propre, différent du français, même champ`, () => {
      const enResult = validateCampaignRule(input(overrides), NOW, { ...options, locale: "en" });
      const frResult = validateCampaignRule(input(overrides), NOW, options);
      expect(enResult.ok, label).toBe(false);
      if (enResult.ok || frResult.ok) return;
      expect(Object.keys(enResult.errors).sort()).toEqual(Object.keys(frResult.errors).sort());
      for (const [field, text] of Object.entries(enResult.errors)) {
        expectCleanEnglish(text);
        expect(text).not.toContain("{");
        expect(text, field).not.toBe(frResult.errors[field as keyof typeof frResult.errors]);
      }
      // Le français reste le texte du dictionnaire (constantes inchangées) : aucune clé brute.
      for (const text of Object.values(frResult.errors)) expect(text).not.toMatch(/campaignError\.|\{/);
    });
  }

  it("les codes ne dépendent pas de la langue : checkCampaignRule ne contient que des clés", () => {
    for (const [, overrides, options] of BAD_INPUTS) {
      const r = checkCampaignRule(input(overrides), NOW, options);
      if (r.ok) continue;
      for (const ref of Object.values(r.refs)) expect(ref.key in en && ref.key in fr, ref.key).toBe(true);
    }
  });

  it("toutes les clés campaignError / campaignSync anglaises : pas de français, pas de jargon, paramètres identiques au français", () => {
    for (const key of Object.keys(en).filter((k) => k.startsWith("campaignError.") || k.startsWith("campaignSync."))) {
      const enText = en[key as keyof typeof en];
      const frText = fr[key as keyof typeof fr];
      expectCleanEnglish(enText.replace(/\{\w+\}/g, ""));
      const params = (t: string) => (t.match(/\{\w+\}/g) ?? []).sort();
      expect(params(enText), key).toEqual(params(frText));
    }
  });
});

// --- Messages du worker --------------------------------------------------------------

describe("QA T16b2 : messages de mise à jour (worker) montrés en anglais", () => {
  it("textes techniques, vides, piégés ou presque connus → message générique anglais, jamais le texte brut", () => {
    const raw = [
      "",
      "   ",
      "HTTP 500 Internal Server Error",
      "Xibo: token expired (401)",
      "ETIMEDOUT 10.0.0.1:443",
      `${SYNC.mediaNotReady} Xibo 500`,
      SYNC.mediaNotReady.toUpperCase(),
      "<script>alert(1)</script>",
    ];
    for (const text of raw) {
      const shown = campaignSyncFailureMessage(text, "en");
      expect(shown, text).toBe(en["campaignSync.failed"]);
      expectCleanEnglish(shown);
    }
    expect(campaignSyncFailureMessage(`\n${SYNC.screenNotReady}\t`, "en")).toBe(en["campaignSync.screenNotReady"]);
    expect(campaignSyncFailureMessage(SYNC.failed, "en")).toBe(en["campaignSync.failed"]);
  });
});

// --- Noms saisis ------------------------------------------------------------------

const TRICKY_NAMES = [
  "L'apéro du « jeudi »",
  'Le "Bar" d\'en face',
  "Café ☕ & Co",
  "Promo $& $1 $' {name} {count}",
  "Écran 👨‍👩‍👧 famille",
  "Vitrine (rue)",
];

describe("QA T16b2 : noms saisis jamais traduits ni abîmés", () => {
  it("phrase « In plain words » : noms d'écrans repris à l'identique", () => {
    for (const name of TRICKY_NAMES) {
      const sentence = describeCampaign(rule(), { locale: "en", screenNames: [name, "Salle"] });
      expect(sentence, name).toContain(`on ${name} and Salle,`);
    }
    const three = describeCampaign(rule(), { locale: "en", screenNames: TRICKY_NAMES.slice(0, 3) });
    expect(three).toContain(`on ${TRICKY_NAMES[0]}, ${TRICKY_NAMES[1]}, and ${TRICKY_NAMES[2]},`);
  });

  it("endroits d'un média encore utilisé : traduits en anglais, noms intacts ; français identique à avant", () => {
    for (const name of TRICKY_NAMES) {
      expect(describeUsageIn("en", { kind: "screen", id: "s", name })).toBe(`screen “${name}”`);
      expect(describeUsageIn("en", { kind: "campaign", id: "c", name })).toBe(`campaign “${name}”`);
      expect(describeUsage({ kind: "screen", id: "s", name })).toBe(`l'écran « ${name} »`);
      expect(describeUsage({ kind: "campaign", id: "c", name })).toBe(`la campagne « ${name} »`);
    }
  });

  it("diffusion express encore utilisatrice, autour du 25 octobre : heure de Paris au format anglais, « (finished) » traduit", () => {
    const first = describeUsageIn("en", {
      kind: "express",
      id: "e",
      startsAt: new Date("2026-10-25T00:30:00Z"),
      endsAt: new Date("2026-10-25T03:00:00Z"),
      status: "ended",
    });
    const second = describeUsageIn("en", {
      kind: "express",
      id: "e",
      startsAt: new Date("2026-10-25T01:30:00Z"),
      endsAt: new Date("2026-10-25T03:00:00Z"),
      status: "active",
    });
    // T112 : décision de Mehdi du 2026-12-25 (une diffusion finie qui bloque n'est pas encore retirée des écrans).
    expect(plain(first)).toBe("express broadcast of Oct 25, 2026, 2:30 AM (summer time) (finished, not yet removed from screens)");
    expect(plain(second)).toBe("express broadcast of Oct 25, 2026, 2:30 AM (winter time)");
    // T161 : une diffusion « en échec » (jamais lancée) n'est plus dite « finished ».
    // T211 : une diffusion annulée est dite « stopped ».
    for (const [status, state] of [["cancelled", "stopped"], ["failed", "failed"]] as const) {
      expect(
        describeUsageIn("en", { kind: "express", id: "e", startsAt: new Date("2026-03-29T01:00:00Z"), endsAt: new Date(), status }),
      ).toMatch(new RegExp(`Mar 29, 2026, 3:00\\sAM \\(${state}, not yet removed from screens\\)$`));
    }
    expectCleanEnglish(first);
  });

  it("MediaInUseError : placesIn(en) en anglais, places / message en français (compatibilité), même ordre", () => {
    const error = new MediaInUseError([
      { kind: "screen", id: "s", name: "Vitrine" },
      { kind: "campaign", id: "c", name: "L'apéro" },
      { kind: "express", id: "e", startsAt: new Date("2026-11-27T17:00:00Z"), endsAt: new Date("2026-11-27T18:00:00Z"), status: "ended" },
    ]);
    // T112 : décision de Mehdi du 2026-12-25 (libellé et fin du texte de la diffusion express).
    expect(error.placesIn("en").map(plain)).toEqual([
      "screen “Vitrine”",
      "campaign “L'apéro”",
      "express broadcast of Nov 27, 2026, 6:00 PM (finished, not yet removed from screens)",
    ]);
    expect(error.places).toEqual(["l'écran « Vitrine »", "la campagne « L'apéro »", "la diffusion express du 27 novembre 2026 à 18:00 (terminée, pas encore retirée des écrans)"]);
    expect(error.message).toBe(
      "Ce média est encore utilisé\u00a0: l'écran « Vitrine », la campagne « L'apéro », la diffusion express du 27 novembre 2026 à 18:00 (terminée, pas encore retirée des écrans). Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans.",
    );
    expect(new MediaInUseError([]).placesIn("en")).toEqual([]);
  });
});

// --- Pluriels des écrans --------------------------------------------------------------

describe("QA T16b2 : pluriels des écrans (0, 1, 2, grands nombres)", () => {
  it("compteur du sélecteur et ligne « En clair »", () => {
    expect(selectedScreensText(0, 0, true, "en")).toBe("0 screens selected");
    expect(selectedScreensText(0, 0, false, "en")).toBe("0 screens selected");
    expect(selectedScreensText(1, 1, false, "en")).toBe("1 screen selected");
    expect(selectedScreensText(2, 2, true, "en")).toBe("2 screens in 2 restaurants selected");
    expect(selectedScreensText(1_000_000, 1_000, true, "en")).toBe("1,000,000 screens in 1,000 restaurants selected");
    expect(screensCountText(1, 1, true, "en")).toBe("1 screen in 1 restaurant");
    expect(screensCountText(12_345, 3, false, "en")).toBe("12,345 screens");
    // Français : singulier pour 0 et 1, comme avant.
    expect(selectedScreensText(1, 1, true)).toBe("1 écran dans 1 restaurant sélectionné");
    expect(selectedScreensText(2, 2, true)).toBe("2 écrans dans 2 restaurants sélectionnés");
  });

  it("écrans d'autres restaurants (gérant) : 0, 1, 2, 1 000 ; valeurs absurdes ignorées", () => {
    expect(otherScreensLabel(0, "en")).toBeNull();
    expect(otherScreensLabel(-1, "en")).toBeNull();
    expect(otherScreensLabel(1.5, "en")).toBeNull();
    expect(otherScreensLabel(Number.NaN, "en")).toBeNull();
    expect(otherScreensLabel(1, "en")).toBe("+ 1 screen at another restaurant");
    expect(otherScreensLabel(2, "en")).toBe("+ 2 screens at other restaurants");
    expect(screensLine([], 1, "en")).toBe("1 screen at another restaurant");
    expect(screensLine([], 0, "en")).toBe("No screens");
    expect(screensLine(["L'apéro 🍷"], 3, "en")).toBe("L'apéro 🍷 + 3 screens at other restaurants");
    // Français inchangé (nombre brut).
    expect(otherScreensLabel(1)).toBe("+ 1 écran d'un autre restaurant");
    expect(screensLine([], 0)).toBe("Aucun écran");
  });
});
