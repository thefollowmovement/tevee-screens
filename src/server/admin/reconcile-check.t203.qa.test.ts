// QA T203 — heure du résultat de « Revérifier » (T155) dans les deux langues, aux
// heures pièges : minuit, midi, 23:59, et nuits des changements d'heure de Paris
// (dernier dimanche de mars et d'octobre, 2026 et 2027). Vérifie l'espace exacte :
// - anglais : U+00A0 devant AM/PM (jamais l'espace ordinaire ni U+202F d'ICU),
//   y compris « yesterday at … » et « on Nov 18 at … » ;
// - français : 24 h, jamais AM/PM, U+00A0 devant « : ».
// Mêmes contrôles sur `formatTime`, `formatDateTime`, `formatWallTime`.
// Dates fixes seulement ici (tests purs, chacun avec son propre « maintenant »).
import { describe, expect, it } from "vitest";
import { formatDateTime, formatTime, formatWallTime } from "@/i18n/format";
import { RECONCILE_RESULT_KEY, reconcileCheckView } from "@/server/admin/reconcile-check";

const NB = "\u00a0";
type CheckJob = Parameters<typeof reconcileCheckView>[0];

const done = (finishedAt: Date, drifts: number): CheckJob => ({
  id: "job-1",
  status: "succeeded",
  payload: { screenId: "s1", [RECONCILE_RESULT_KEY]: { outcome: "checked", drifts } },
  error: null,
  finishedAt,
  updatedAt: finishedAt,
});

const view = (finishedAt: Date, now: Date, locale: "fr" | "en", drifts = 1) =>
  reconcileCheckView(done(finishedAt, drifts), now, locale, { showCampaigns: true }).text;

/** Aucun U+202F, aucune espace ordinaire devant AM/PM. */
function expectCleanEnglish(text: string) {
  expect(text).not.toContain("\u202f");
  expect(text).not.toMatch(/ [AP]M\b/);
  expect(text).toMatch(new RegExp(`\\d${NB}[AP]M`));
}
/** Pas d'AM/PM, pas d'U+202F, aucune espace ordinaire devant « : ». */
function expectCleanFrench(text: string) {
  expect(text).not.toMatch(/[AP]M\b/);
  expect(text).not.toContain("\u202f");
  expect(text).not.toMatch(/ [:;?!]/);
}

// [instant UTC, heure de Paris FR, heure EN, description]
const INSTANTS: [string, string, string, string][] = [
  ["2026-11-26T23:00:00Z", "00:00", `12:00${NB}AM`, "minuit (hiver)"],
  ["2026-11-26T11:00:00Z", "12:00", `12:00${NB}PM`, "midi (hiver)"],
  ["2026-11-26T22:59:00Z", "23:59", `11:59${NB}PM`, "23:59 (hiver)"],
  ["2026-07-14T22:00:00Z", "00:00", `12:00${NB}AM`, "minuit (été)"],
  ["2026-07-14T10:00:00Z", "12:00", `12:00${NB}PM`, "midi (été)"],
  ["2026-07-14T10:30:00Z", "12:30", `12:30${NB}PM`, "12:30 (été)"],
  // Dimanche 29 mars 2026 : 02:00 → 03:00.
  ["2026-03-29T00:59:00Z", "01:59", `1:59${NB}AM`, "mars 2026, juste avant le saut"],
  ["2026-03-29T01:00:00Z", "03:00", `3:00${NB}AM`, "mars 2026, juste après le saut"],
  // Dimanche 25 octobre 2026 : 03:00 → 02:00 (02:30 existe deux fois).
  ["2026-10-25T00:30:00Z", "02:30", `2:30${NB}AM`, "octobre 2026, 1er 02:30 (été)"],
  ["2026-10-25T01:30:00Z", "02:30", `2:30${NB}AM`, "octobre 2026, 2e 02:30 (hiver)"],
  ["2026-10-25T00:59:00Z", "02:59", `2:59${NB}AM`, "octobre 2026, juste avant le recul"],
  ["2026-10-25T01:00:00Z", "02:00", `2:00${NB}AM`, "octobre 2026, juste après le recul"],
  // Dimanche 28 mars 2027 et dimanche 31 octobre 2027.
  ["2027-03-28T00:59:00Z", "01:59", `1:59${NB}AM`, "mars 2027, juste avant le saut"],
  ["2027-03-28T01:00:00Z", "03:00", `3:00${NB}AM`, "mars 2027, juste après le saut"],
  ["2027-10-31T00:30:00Z", "02:30", `2:30${NB}AM`, "octobre 2027, 1er 02:30"],
  ["2027-10-31T01:30:00Z", "02:30", `2:30${NB}AM`, "octobre 2027, 2e 02:30"],
];

describe("QA T203 — formatTime / formatDateTime aux heures pièges", () => {
  for (const [iso, fr, en, label] of INSTANTS) {
    it(`${label} (${iso})`, () => {
      const d = new Date(iso);
      expect(formatTime("fr", d)).toBe(fr);
      expect(formatTime("en", d)).toBe(en);
      expectCleanEnglish(formatTime("en", d));
      expectCleanFrench(formatTime("fr", d));
      const enDateTime = formatDateTime("en", d);
      expect(enDateTime.endsWith(`, ${en}`)).toBe(true);
      expectCleanEnglish(enDateTime);
      expect(formatDateTime("fr", d).endsWith(` ${fr}`)).toBe(true);
      expectCleanFrench(formatDateTime("fr", d));
    });
  }

  it("formatWallTime : minuit, midi, 23:59 et 01:30 (heure murale, sans fuseau)", () => {
    expect(formatWallTime("en", "00:00")).toBe(`12:00${NB}AM`);
    expect(formatWallTime("en", "12:00")).toBe(`12:00${NB}PM`);
    expect(formatWallTime("en", "23:59")).toBe(`11:59${NB}PM`);
    expect(formatWallTime("en", "01:30")).toBe(`1:30${NB}AM`);
    expect(formatWallTime("fr", "00:00")).toBe("00:00");
    expect(formatWallTime("fr", "12:00")).toBe("12:00");
  });
});

describe("QA T203 — résultat de « Revérifier » aux heures pièges (même jour)", () => {
  for (const [iso, fr, en, label] of INSTANTS) {
    it(`${label} : « Revérifié à ${fr} » / « Checked again at ${en} »`, () => {
      const d = new Date(iso);
      // « Maintenant » : le même instant (même jour de Paris, même à 23:59).
      const now = d;
      expect(view(d, now, "fr")).toBe(`Revérifié à ${fr}${NB}: 1 écart toujours présent.`);
      expect(view(d, now, "en")).toBe(`Checked again at ${en}: 1 difference still there.`);
      expect(view(d, now, "fr", 0)).toBe(`Revérifié à ${fr}${NB}: aucun écart.`);
      expect(view(d, now, "en", 0)).toBe(`Checked again at ${en}: no differences.`);
      expect(view(d, now, "en", 2)).toBe(`Checked again at ${en}: 2 differences still there.`);
      for (const drifts of [0, 1, 2]) {
        expectCleanEnglish(view(d, now, "en", drifts));
        expectCleanFrench(view(d, now, "fr", drifts));
      }
    });
  }
});

describe("QA T203 — résultat de « Revérifier » de part et d'autre de minuit et des changements d'heure", () => {
  it("23:59 la veille, lu à 00:01 : « hier à 23:59 » / « yesterday at 11:59 PM »", () => {
    const d = new Date("2026-11-26T22:59:00Z");
    const now = new Date("2026-11-26T23:01:00Z");
    expect(view(d, now, "fr")).toBe(`Revérifié hier à 23:59${NB}: 1 écart toujours présent.`);
    expect(view(d, now, "en")).toBe(`Checked again yesterday at 11:59${NB}PM: 1 difference still there.`);
    expectCleanEnglish(view(d, now, "en"));
    expectCleanFrench(view(d, now, "fr"));
  });

  it("nuit du saut de mars 2027 : 01:59 lu à 03:00 = même jour (pas « hier »)", () => {
    const d = new Date("2027-03-28T00:59:00Z");
    const now = new Date("2027-03-28T01:00:00Z");
    expect(view(d, now, "fr")).toBe(`Revérifié à 01:59${NB}: 1 écart toujours présent.`);
    expect(view(d, now, "en")).toBe(`Checked again at 1:59${NB}AM: 1 difference still there.`);
  });

  it("samedi 23:30 avant le saut de mars 2027, lu le dimanche à 03:30 : « hier »", () => {
    const d = new Date("2027-03-27T22:30:00Z");
    const now = new Date("2027-03-28T01:30:00Z");
    expect(view(d, now, "fr")).toBe(`Revérifié hier à 23:30${NB}: 1 écart toujours présent.`);
    expect(view(d, now, "en")).toBe(`Checked again yesterday at 11:30${NB}PM: 1 difference still there.`);
  });

  it("samedi 23:30 avant le recul d'octobre 2027 (journée de 25 h), lu le lundi à 00:30 : date, pas « hier »", () => {
    const d = new Date("2027-10-30T21:30:00Z"); // samedi 30, 23:30 (heure d'été)
    const now = new Date("2027-10-31T23:30:00Z"); // lundi 1er novembre, 00:30 (hiver)
    const frText = view(d, now, "fr");
    const enText = view(d, now, "en");
    expect(frText).toBe(`Revérifié le 30 oct. à 23:30${NB}: 1 écart toujours présent.`);
    expect(enText).toBe(`Checked again on Oct 30 at 11:30${NB}PM: 1 difference still there.`);
    expectCleanEnglish(enText);
    expectCleanFrench(frText);
  });

  it("dimanche du recul d'octobre 2027 (25 h), 23:59, lu le lundi 00:00 : « hier à 23:59 »", () => {
    const d = new Date("2027-10-31T22:59:00Z"); // dimanche 31, 23:59 (hiver)
    const now = new Date("2027-10-31T23:00:00Z"); // lundi 1er novembre, 00:00
    expect(view(d, now, "fr")).toBe(`Revérifié hier à 23:59${NB}: 1 écart toujours présent.`);
    expect(view(d, now, "en")).toBe(`Checked again yesterday at 11:59${NB}PM: 1 difference still there.`);
  });
});
