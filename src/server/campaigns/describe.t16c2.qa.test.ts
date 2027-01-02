// QA T16c2 : phrase « En clair » en anglais sur toutes les combinaisons
// (fréquence × jours × heures × dates, dont les changements d'heure du
// 25 octobre 2026 et du 28 mars 2027) : « from » au plus une fois, ponctuation
// propre, aucun reste de français ; nombre d'écrans d'autres restaurants
// formaté dans les deux langues (0, 1, 2, 1 000, 1 234 567, valeurs invalides).
import { describe, expect, it } from "vitest";
import { formatNumber } from "@/i18n/format";
import { otherScreensLabel } from "@/server/restaurants/shared-labels";
import { describeCampaign } from "./describe";
import type { CampaignTiming } from "./rule";

function allRules(): CampaignTiming[] {
  const rules: CampaignTiming[] = [];
  for (const frequency of ["once", "daily", "weekdays"] as const)
    for (const weekdays of frequency === "weekdays" ? [[1, 2, 3, 4, 5], [6, 7], [2], [1, 3, 5], [1, 2, 3, 4, 5, 6, 7]] : [[]])
      for (const [allDay, startTime, endTime] of [
        [true, null, null],
        [false, "18:00", "20:00"],
        [false, "22:00", "24:00"],
        [false, "02:00", "03:00"],
      ] as const)
        for (const [startDate, endDate] of [
          ["2026-10-25", "2026-10-25"],
          ["2026-10-24", "2026-10-25"],
          ["2027-03-28", null],
          ["2027-03-27", "2027-03-29"],
          ["2026-12-01", "2026-12-31"],
        ] as const)
          for (const mode of ["replace", "rotation"] as const)
            rules.push({ frequency, weekdays, allDay, startTime, endTime, startDate, endDate, mode });
  return rules;
}

describe("QA T16c2 : « En clair » en anglais, toutes combinaisons", () => {
  it("« from » au plus une fois, pas de double espace ni « , , », point final, aucun français", () => {
    const problems: string[] = [];
    for (const rule of allRules())
      for (const options of [{}, { screenNames: ["A"], mediaCount: 1 }, { screenNames: ["A", "B", "C", "D", "E", "F", "G"], mediaCount: 2 }]) {
        const text = describeCampaign(rule, { ...options, locale: "en" });
        if ((text.match(/\bfrom\b/g) ?? []).length > 1) problems.push(`from ×2 : ${text}`);
        if (/ {2}|, ,|,,| ,|\.\.|\.$/.test(text.slice(0, -1)) || !text.endsWith(".")) problems.push(`ponctuation : ${text}`);
        if (/[àâçéèêëîïôûùüÿœ«»]|\b(du|au|le|les|de|à)\b/i.test(text)) problems.push(`français : ${text}`);
        // La date de fin suit toujours « through » ou « until the end of » / « to … at » (once) : jamais coupée.
        if (rule.endDate && rule.endDate !== rule.startDate && !/through|until the end of| to .+ at /.test(text))
          problems.push(`fin manquante : ${text}`);
      }
    expect(problems).toEqual([]);
  });

  it("dates aux changements d'heure : jours de la semaine justes (dimanche 25 octobre 2026, dimanche 28 mars 2027)", () => {
    const sp = (x: string) => x.replace(/[\u00a0\u202f]/g, " ");
    const base = { weekdays: [], allDay: false, startTime: "02:00", endTime: "03:00", mode: "replace" } as const;
    expect(sp(describeCampaign({ ...base, frequency: "once", startDate: "2026-10-25", endDate: null }, { locale: "en" }))).toBe(
      "Just once, on Sunday, October 25, 2026 from 2:00 AM to 3:00 AM, instead of your usual content.",
    );
    expect(sp(describeCampaign({ ...base, frequency: "daily", startDate: "2027-03-27", endDate: "2027-03-29" }, { locale: "en" }))).toBe(
      "Every day from 2:00 AM to 3:00 AM, Saturday, March 27, 2027 through Monday, March 29, 2027, instead of your usual content.",
    );
  });
});

describe("QA T16c2 : « + N écrans d'autres restaurants », pluriels et nombres", () => {
  it.each([
    [1, "+ 1 écran d'un autre restaurant", "+ 1 screen at another restaurant"],
    [2, "+ 2 écrans d'autres restaurants", "+ 2 screens at other restaurants"],
    [999, "+ 999 écrans d'autres restaurants", "+ 999 screens at other restaurants"],
  ])("%i", (count, fr, en) => {
    expect(otherScreensLabel(count, "fr")).toBe(fr);
    expect(otherScreensLabel(count)).toBe(fr);
    expect(otherScreensLabel(count, "en")).toBe(en);
  });

  it("1 000 et 1 234 567 : séparateur de milliers de la langue (comme le récapitulatif)", () => {
    expect(otherScreensLabel(1000, "fr")).toBe(`+ ${formatNumber("fr", 1000)} écrans d'autres restaurants`);
    expect(otherScreensLabel(1000, "fr")!.replace(/[  ]/g, " ")).toBe("+ 1 000 écrans d'autres restaurants");
    expect(otherScreensLabel(1_234_567, "en")).toBe("+ 1,234,567 screens at other restaurants");
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])("valeur %s : rien", (count) => {
    expect(otherScreensLabel(count, "fr")).toBeNull();
    expect(otherScreensLabel(count, "en")).toBeNull();
  });
});
