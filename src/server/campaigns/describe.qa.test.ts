// T09a QA : phrase « En clair » pour chaque fréquence, typographie, fuseau de la machine.
import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { describeCampaign, formatCalendarDay } from "./describe";
import type { CampaignRule } from "./rule";

const allDay = { allDay: true, startTime: null, endTime: null } as const;

/** Règles d'exemple couvrant chaque fréquence et chaque forme de période. */
const SAMPLES: Partial<CampaignRule>[] = [
  {},
  { endDate: null },
  { ...allDay },
  { startTime: "00:00", endTime: "24:00" },
  { frequency: "weekdays", weekdays: [6, 7], ...allDay, endDate: null },
  { frequency: "weekdays", weekdays: [1, 2, 3, 4, 5] },
  { frequency: "weekdays", weekdays: [1, 2, 3, 4, 5, 6, 7] },
  { frequency: "weekdays", weekdays: [3] },
  { frequency: "weekdays", weekdays: [1, 3, 5, 7] },
  { frequency: "once", endDate: "2026-12-01" },
  { frequency: "once", endDate: "2026-12-03", startTime: "22:00", endTime: "06:00" },
  { frequency: "once", endDate: "2026-12-01", ...allDay },
  { frequency: "once", endDate: "2026-12-03", ...allDay },
  { frequency: "once", endDate: null, startTime: "22:00", endTime: "24:00" },
];

describe("QA describeCampaign — forme de la phrase", () => {
  it.each(SAMPLES.map((s) => [JSON.stringify(s), s] as const))("%s : majuscule, point final, ni double espace ni espace avant virgule", (_, s) => {
    for (const mode of ["replace", "rotation"] as const) {
      for (const options of [{}, { screenNames: ["Comptoir"], mediaCount: 2 }, { screenNames: ["A", "B", "C", "D"], mediaCount: 1 }]) {
        const text = describeCampaign(makeRule({ ...s, mode }), options);
        expect(text).toMatch(/^[A-ZÉ]/);
        expect(text).toMatch(/[^.]\.$/);
        expect(text).not.toMatch(/ {2}| ,|,,|\.\.|undefined|null|NaN/);
        expect(text).not.toMatch(/xibo|playlist|layout|événement|récurren|utc|iso|priorit|schedule|display/i);
      }
    }
  });

  it("chaque fréquence, phrase complète attendue", () => {
    expect(describeCampaign(makeRule({ endDate: null }))).toBe(
      "Tous les jours de 18:00 à 20:00, à partir du mardi 1er décembre 2026, sans date de fin, à la place du contenu habituel.",
    );
    expect(describeCampaign(makeRule({ frequency: "weekdays", weekdays: [3], mode: "rotation" }))).toBe(
      "Le mercredi de 18:00 à 20:00, du mardi 1er décembre 2026 au jeudi 31 décembre 2026, avec le reste du contenu.",
    );
    expect(
      describeCampaign(makeRule({ frequency: "once", endDate: "2026-12-03", startTime: "22:00", endTime: "06:00" }), {
        screenNames: ["Vitrine", "Comptoir"],
      }),
    ).toBe(
      "Une seule fois, du mardi 1er décembre 2026 à 22:00 au jeudi 3 décembre 2026 à 06:00, sur Vitrine et Comptoir, à la place du contenu habituel.",
    );
  });

  it("une seule fois sans date de fin (ligne de base) : même jour", () => {
    expect(describeCampaign(makeRule({ frequency: "once", endDate: null, ...allDay }))).toBe(
      "Une seule fois, le mardi 1er décembre 2026, toute la journée, à la place du contenu habituel.",
    );
  });

  it("noms d'écrans gardés tels quels, y compris virgules et « et »", () => {
    expect(describeCampaign(makeRule(), { screenNames: ["Salle 1, côté rue", "Bar et terrasse"] })).toContain(
      "sur Salle 1, côté rue et Bar et terrasse,",
    );
  });

  it("nombre de designs : 0 ou négatif omis, 1 au singulier, 2 au pluriel", () => {
    expect(describeCampaign(makeRule(), { mediaCount: 0 })).not.toContain("design");
    expect(describeCampaign(makeRule(), { mediaCount: -3 })).not.toContain("design");
    expect(describeCampaign(makeRule(), { mediaCount: 1 })).toContain(", 1 design,");
    expect(describeCampaign(makeRule(), { mediaCount: 2 })).toContain(", 2 designs,");
  });
});

describe("QA formatCalendarDay — dates particulières", () => {
  it("29 février, 1er janvier 2000, 31 décembre 2037, mois accentués", () => {
    expect(formatCalendarDay("2028-02-29")).toBe("mardi 29 février 2028");
    expect(formatCalendarDay("2000-01-01")).toBe("samedi 1er janvier 2000");
    expect(formatCalendarDay("2037-12-31")).toBe("jeudi 31 décembre 2037");
    expect(formatCalendarDay("2026-08-15")).toBe("samedi 15 août 2026");
  });

  it.each(["America/New_York", "Pacific/Kiritimati", "Pacific/Pago_Pago"])("TZ=%s : mêmes jours de la semaine", (tz) => {
    const before = process.env.TZ;
    const days = ["2026-03-29", "2026-10-25", "2027-01-01", "2028-02-29", "2037-12-31"];
    const paris = days.map(formatCalendarDay);
    process.env.TZ = tz;
    try {
      expect(days.map(formatCalendarDay)).toEqual(paris);
      expect(describeCampaign(makeRule({ frequency: "weekdays", weekdays: [7] }))).toContain("Le dimanche");
    } finally {
      process.env.TZ = before;
    }
  });
});
