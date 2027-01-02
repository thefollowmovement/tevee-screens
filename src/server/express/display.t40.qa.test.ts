// QA T40 : heures d'une diffusion express aux bords exacts des changements
// d'heure, et confirmation de suppression d'un média.
import { describe, expect, it } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { findClientJargon } from "@/test-utils/jargon";
import { formatExpressMoment, formatExpressUntil } from "./display";

const at = (iso: string) => new Date(iso);

describe("formatExpressMoment aux bords des changements d'heure", () => {
  it.each([
    // Octobre : la première et la dernière milliseconde de chaque passage.
    ["2026-10-24T23:59:59.999Z", "2026-10-25T12:00:00Z", "01:59"],
    ["2026-10-25T00:00:00.000Z", "2026-10-25T12:00:00Z", "02:00 (heure d'été)"],
    ["2026-10-25T00:59:59.999Z", "2026-10-25T12:00:00Z", "02:59 (heure d'été)"],
    ["2026-10-25T01:00:00.000Z", "2026-10-25T12:00:00Z", "02:00 (heure d'hiver)"],
    ["2026-10-25T01:59:59.999Z", "2026-10-25T12:00:00Z", "02:59 (heure d'hiver)"],
    ["2026-10-25T02:00:00.000Z", "2026-10-25T12:00:00Z", "03:00"],
    // Mars : 02:xx n'existe pas, aucune précision.
    ["2027-03-28T00:59:59.999Z", "2027-03-28T12:00:00Z", "01:59"],
    ["2027-03-28T01:00:00.000Z", "2027-03-28T12:00:00Z", "03:00"],
    // Veille, lendemain, minuit de Paris avec un jour de 25 h ou de 23 h.
    ["2026-10-25T00:30:45.500Z", "2026-10-24T21:59:59.999Z", "demain 02:30 (heure d'été)"],
    ["2026-10-25T01:30:45.500Z", "2026-10-25T23:00:00.000Z", "hier 02:30 (heure d'hiver)"],
    ["2026-10-25T22:59:59.999Z", "2026-10-25T23:00:00.000Z", "hier 23:59"],
    ["2027-03-28T21:59:59.999Z", "2027-03-28T22:00:00.000Z", "hier 23:59"],
    // Autre jour et autre année.
    ["2027-10-31T00:30:45Z", "2026-12-01T12:00:00Z", "dimanche 31 octobre 2027 02:30 (heure d'été)"],
  ])("%s vu à %s → « %s »", (iso, now, expected) => {
    expect(formatExpressMoment(at(iso), at(now)).replace(/\s/g, " ")).toBe(expected);
  });

  it("toute la nuit d'octobre, toutes les 17 s environ : été puis hiver, sans trou", () => {
    const start = at("2026-10-25T00:00:00Z").getTime();
    const now = at("2026-10-25T12:00:00Z");
    for (let ms = 0; ms < 2 * 3_600_000; ms += 17_389) {
      const expected = ms < 3_600_000 ? "(heure d'été)" : "(heure d'hiver)";
      expect(formatExpressMoment(new Date(start + ms), now), String(ms)).toContain(expected);
    }
  });

  it("une diffusion de 60 min lancée à 02:30:45 (été) finit à 02:30 (hiver), en français et en anglais", () => {
    const now = at("2026-10-25T00:30:45.123Z");
    const end = new Date(now.getTime() + 3_600_000);
    expect([formatExpressMoment(now, now), formatExpressUntil(end, now)]).toEqual(["02:30 (heure d'été)", "jusqu'à 02:30 (heure d'hiver)"]);
    expect(formatExpressUntil(end, now, "en").replace(/\s/g, " ")).toBe("until 2:30 AM (winter time)");
  });
});

it("confirmation de suppression d'un média : écran, campagne et diffusion express pas encore terminée et retirée, dans les deux langues, sans jargon", () => {
  // T112 : décision de Mehdi du 2026-12-25 (une diffusion express finie et retirée des écrans ne bloque plus).
  expect(fr["mediaActions.confirmText"]).toMatch(/écran.*campagne.*diffusion express pas encore terminée et retirée des écrans/);
  // T161 : une seule forme en anglais, « removed from screens » (comme le libellé des endroits).
  expect(en["mediaActions.confirmText"]).toMatch(/screen.*campaign.*express broadcast that hasn't yet finished and been removed from screens\./);
  for (const text of [fr["mediaActions.confirmText"], en["mediaActions.confirmText"]]) {
    expect(findClientJargon(text)).toBeNull();
    expect(text).not.toMatch(/[{}]/);
    expect(text.length).toBeLessThan(260);
  }
});
