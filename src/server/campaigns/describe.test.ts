import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { describeCampaign, formatCalendarDay } from "./describe";

describe("formatCalendarDay", () => {
  it("jour de la semaine, « 1er » pour le premier du mois", () => {
    expect(formatCalendarDay("2026-12-01")).toBe("mardi 1er décembre 2026");
    expect(formatCalendarDay("2026-12-04")).toBe("vendredi 4 décembre 2026");
    expect(formatCalendarDay("2027-08-15")).toBe("dimanche 15 août 2027");
  });
});

describe("describeCampaign", () => {
  it("tous les jours avec date de fin, à la place du contenu habituel", () => {
    expect(describeCampaign(makeRule())).toBe(
      "Tous les jours de 18:00 à 20:00, du mardi 1er décembre 2026 au jeudi 31 décembre 2026, à la place du contenu habituel.",
    );
  });

  it("week-end toute la journée, sans date de fin, avec le reste du contenu", () => {
    const rule = makeRule({
      frequency: "weekdays",
      weekdays: [6, 7],
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: "2026-12-05",
      endDate: null,
      mode: "rotation",
    });
    expect(describeCampaign(rule)).toBe(
      "Le samedi et le dimanche, toute la journée, à partir du samedi 5 décembre 2026, sans date de fin, avec le reste du contenu.",
    );
  });

  it("un seul jour coché", () => {
    expect(describeCampaign(makeRule({ frequency: "weekdays", weekdays: [3] }))).toMatch(/^Le mercredi de 18:00 à 20:00, /);
  });

  it("plusieurs jours dans l'ordre lundi → dimanche", () => {
    expect(describeCampaign(makeRule({ frequency: "weekdays", weekdays: [5, 1, 3] }))).toMatch(
      /^Le lundi, le mercredi et le vendredi de 18:00 à 20:00, /,
    );
  });

  it("5 jours ouvrés : « du lundi au vendredi » ; 7 jours : « tous les jours »", () => {
    expect(describeCampaign(makeRule({ frequency: "weekdays", weekdays: [1, 2, 3, 4, 5] }))).toMatch(
      /^Du lundi au vendredi de 18:00 à 20:00, /,
    );
    expect(describeCampaign(makeRule({ frequency: "weekdays", weekdays: [1, 2, 3, 4, 5, 6, 7] }))).toMatch(/^Tous les jours /);
  });

  it("récurrente sur un seul jour : le jour seulement, sans « tous les jours »", () => {
    expect(describeCampaign(makeRule({ endDate: "2026-12-01" }))).toBe(
      "Le mardi 1er décembre 2026 seulement, de 18:00 à 20:00, à la place du contenu habituel.",
    );
    expect(
      describeCampaign(makeRule({ frequency: "weekdays", weekdays: [2], allDay: true, startTime: null, endTime: null, endDate: "2026-12-01" })),
    ).toBe("Le mardi 1er décembre 2026 seulement, toute la journée, à la place du contenu habituel.");
  });

  it("fin à 24:00 dite « minuit » dans « de … à … »", () => {
    expect(describeCampaign(makeRule({ startTime: "22:00", endTime: "24:00" }))).toMatch(/^Tous les jours de 22:00 à minuit, /);
    expect(
      describeCampaign(makeRule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-04", startTime: "22:00", endTime: "24:00" })),
    ).toBe("Une seule fois, le vendredi 4 décembre 2026 de 22:00 à minuit, à la place du contenu habituel.");
  });

  it("une seule fois, le même jour : forme simplifiée", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-04", startTime: "10:00", endTime: "12:00" });
    expect(describeCampaign(rule, { screenNames: ["Comptoir"] })).toBe(
      "Une seule fois, le vendredi 4 décembre 2026 de 10:00 à 12:00, sur Comptoir, à la place du contenu habituel.",
    );
  });

  it("une seule fois sur plusieurs jours", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-05", startTime: "22:00", endTime: "02:00" });
    expect(describeCampaign(rule)).toBe(
      "Une seule fois, du vendredi 4 décembre 2026 à 22:00 au samedi 5 décembre 2026 à 02:00, à la place du contenu habituel.",
    );
  });

  it("une seule fois, toute la journée, un ou plusieurs jours", () => {
    const base = { frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2026-12-04" } as const;
    expect(describeCampaign(makeRule({ ...base, endDate: null }))).toBe(
      "Une seule fois, le vendredi 4 décembre 2026, toute la journée, à la place du contenu habituel.",
    );
    expect(describeCampaign(makeRule({ ...base, endDate: "2026-12-06" }))).toBe(
      "Une seule fois, en continu du vendredi 4 décembre 2026 au dimanche 6 décembre 2026 inclus, à la place du contenu habituel.",
    );
  });

  it("écrans : par leur nom jusqu'à 3, sinon leur nombre ; designs comptés", () => {
    expect(describeCampaign(makeRule(), { screenNames: ["Comptoir", "Terrasse"] })).toContain(", sur Comptoir et Terrasse, ");
    expect(describeCampaign(makeRule(), { screenNames: ["A", "B", "C"] })).toContain(", sur A, B et C, ");
    expect(describeCampaign(makeRule(), { screenNames: ["A", "B", "C", "D"] })).toContain(", sur 4 écrans, ");
    expect(describeCampaign(makeRule(), { mediaCount: 1, screenNames: ["Comptoir"] })).toContain(", 1 design sur Comptoir, ");
    expect(describeCampaign(makeRule(), { mediaCount: 3 })).toContain(", 3 designs, ");
  });

  it("aucun mot technique", () => {
    const text = describeCampaign(makeRule(), { screenNames: ["A"], mediaCount: 2 });
    expect(text).not.toMatch(/layout|événement|xibo|priorit|playlist|récurrence/i);
  });

  it("une seule fois sur plusieurs jours finissant à 24:00 : « jusqu'à la fin du … » (T09d)", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-12-01", endDate: "2026-12-03", startTime: "22:00", endTime: "24:00" });
    expect(describeCampaign(rule)).toBe(
      "Une seule fois, du mardi 1er décembre 2026 à 22:00 jusqu'à la fin du jeudi 3 décembre 2026, à la place du contenu habituel.",
    );
    expect(describeCampaign(rule)).not.toMatch(/24:00|minuit/);
    // Une autre heure de fin reste écrite « au … à … ».
    expect(describeCampaign({ ...rule, endTime: "23:00" })).toBe(
      "Une seule fois, du mardi 1er décembre 2026 à 22:00 au jeudi 3 décembre 2026 à 23:00, à la place du contenu habituel.",
    );
  });
});
