// T09d : aperçu de la semaine (panneau « En clair »). Les créneaux viennent de
// `occurrences` : on vérifie le texte de chaque jour, le choix de la semaine,
// la navigation et la cohérence avec `occurrences` aux changements d'heure.
import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { toParisInputValue } from "@/server/publish/period";
import { parisInstant } from "./calendar";
import { occurrences } from "./occurrences";
import type { CampaignTiming } from "./rule";
import { FIRST_PREVIEW_MONDAY, LAST_PREVIEW_MONDAY, weekPreview, type WeekPreview } from "./week-preview";

const NOW = new Date("2026-11-25T10:00:00Z"); // mercredi 25 novembre 2026, 11:00 à Paris

function preview(rule: CampaignTiming, now = NOW, offset = 0): WeekPreview {
  const p = weekPreview(rule, now, offset);
  if (p === null) throw new Error("aperçu attendu");
  return p;
}
const texts = (p: WeekPreview) => p.days.map((d) => d.text);

describe("weekPreview — textes des jours", () => {
  it("une seule fois sur plusieurs jours : début, journées pleines, fin", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-12-01", endDate: "2026-12-03", startTime: "22:00", endTime: "06:00" });
    const p = preview(rule);
    expect(p.monday).toBe("2026-11-30");
    expect(p.title).toBe("Semaine du 30 novembre 2026");
    expect(p.current).toBe(false);
    expect(p.ended).toBe(false);
    expect(texts(p)).toEqual([
      "lun. 30 nov.\u00a0: rien",
      "mar. 1er déc.\u00a0: à partir de 22:00",
      "mer. 2 déc.\u00a0: toute la journée",
      "jeu. 3 déc.\u00a0: jusqu'à 06:00",
      "ven. 4 déc.\u00a0: rien",
      "sam. 5 déc.\u00a0: rien",
      "dim. 6 déc.\u00a0: rien",
    ]);
    expect(p.days.slice(1, 4).map((d) => d.segments)).toEqual([[{ from: 1320, to: 1440 }], [{ from: 0, to: 1440 }], [{ from: 0, to: 360 }]]);
  });

  it("une seule fois sur plusieurs jours jusqu'à 24:00 : le dernier jour est plein", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-12-01", endDate: "2026-12-03", startTime: "10:00", endTime: "24:00" });
    expect(texts(preview(rule)).slice(1, 5)).toEqual([
      "mar. 1er déc.\u00a0: à partir de 10:00",
      "mer. 2 déc.\u00a0: toute la journée",
      "jeu. 3 déc.\u00a0: toute la journée",
      "ven. 4 déc.\u00a0: rien",
    ]);
  });

  it("une seule fois le même jour, et toute la journée", () => {
    expect(texts(preview(makeRule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-04", startTime: "10:00", endTime: "12:00" })))[4]).toBe(
      "ven. 4 déc.\u00a0: 10:00 – 12:00",
    );
    const allDay = makeRule({ frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2026-12-04", endDate: "2026-12-05" });
    expect(texts(preview(allDay)).slice(3, 7)).toEqual([
      "jeu. 3 déc.\u00a0: rien",
      "ven. 4 déc.\u00a0: toute la journée",
      "sam. 5 déc.\u00a0: toute la journée",
      "dim. 6 déc.\u00a0: rien",
    ]);
  });

  it("tous les jours : rien avant la date de début, puis le créneau chaque jour ; fin à 24:00 dite « minuit »", () => {
    expect(texts(preview(makeRule()))).toEqual([
      "lun. 30 nov.\u00a0: rien",
      "mar. 1er déc.\u00a0: 18:00 – 20:00",
      "mer. 2 déc.\u00a0: 18:00 – 20:00",
      "jeu. 3 déc.\u00a0: 18:00 – 20:00",
      "ven. 4 déc.\u00a0: 18:00 – 20:00",
      "sam. 5 déc.\u00a0: 18:00 – 20:00",
      "dim. 6 déc.\u00a0: 18:00 – 20:00",
    ]);
    expect(texts(preview(makeRule({ startTime: "22:00", endTime: "24:00" })))[1]).toBe("mar. 1er déc.\u00a0: 22:00 – minuit");
  });

  it("certains jours : seulement les jours cochés", () => {
    const rule = makeRule({ frequency: "weekdays", weekdays: [5, 6], startTime: "18:00", endTime: "20:00" });
    expect(texts(preview(rule))).toEqual([
      "lun. 30 nov.\u00a0: rien",
      "mar. 1er déc.\u00a0: rien",
      "mer. 2 déc.\u00a0: rien",
      "jeu. 3 déc.\u00a0: rien",
      "ven. 4 déc.\u00a0: 18:00 – 20:00",
      "sam. 5 déc.\u00a0: 18:00 – 20:00",
      "dim. 6 déc.\u00a0: rien",
    ]);
  });

  it("certains jours, toute la journée", () => {
    const rule = makeRule({ frequency: "weekdays", weekdays: [6, 7], allDay: true, startTime: null, endTime: null });
    expect(texts(preview(rule)).slice(4)).toEqual(["ven. 4 déc.\u00a0: rien", "sam. 5 déc.\u00a0: toute la journée", "dim. 6 déc.\u00a0: toute la journée"]);
  });
});

describe("weekPreview — semaine affichée", () => {
  it("campagne en cours : la semaine de maintenant (même si elle a commencé bien avant)", () => {
    const rule = makeRule({ startDate: "2026-01-01", endDate: null, allDay: true, startTime: null, endTime: null });
    const p = preview(rule);
    expect(p.monday).toBe("2026-11-23");
    expect(p.title).toBe("Semaine du 23 novembre 2026");
    expect(p.current).toBe(true);
    expect(p.days.every((d) => d.slots.join() === "toute la journée")).toBe(true);
  });

  it("créneau de la semaine déjà passé : on reste sur la semaine en cours (T09e, réponse 3 de Mehdi)", () => {
    const rule = makeRule({ startDate: "2026-11-01", endDate: null, frequency: "weekdays", weekdays: [7], startTime: "09:00", endTime: "10:00" });
    // Dimanche 29 novembre 2026 à 10:30 : le créneau du jour est fini (le prochain est le
    // 6 décembre), mais la semaine en cours en a eu un → semaine en cours.
    const p = preview(rule, new Date("2026-11-29T09:30:00Z"));
    expect(p.monday).toBe("2026-11-23");
    expect(p.current).toBe(true);
    expect(p.days[6]!.text).toBe("dim. 29 nov.\u00a0: 09:00 – 10:00");
    // La semaine suivante reste à un clic.
    expect(preview(rule, new Date("2026-11-29T09:30:00Z"), 1).days[6]!.text).toBe("dim. 6 déc.\u00a0: 09:00 – 10:00");
  });

  it("sans date de fin, loin dans le futur : on navigue de semaine en semaine", () => {
    const rule = makeRule({ startDate: "2026-12-01", endDate: null });
    expect(preview(rule, NOW, 1).monday).toBe("2026-12-07");
    expect(preview(rule, NOW, 1).title).toBe("Semaine du 7 décembre 2026");
    expect(preview(rule, NOW, 5).title).toBe("Semaine du 4 janvier 2027");
    expect(texts(preview(rule, NOW, 5))[0]).toBe("lun. 4 janv.\u00a0: 18:00 – 20:00");
    // Avant le début : rien.
    expect(texts(preview(rule, NOW, -1)).every((t) => t.endsWith(": rien"))).toBe(true);
  });

  it("campagne terminée : sa dernière semaine, signalée", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-11-10", endDate: "2026-11-10", startTime: "10:00", endTime: "12:00" });
    const p = preview(rule);
    expect(p.ended).toBe(true);
    expect(p.monday).toBe("2026-11-09");
    expect(p.days[1]!.text).toBe("mar. 10 nov.\u00a0: 10:00 – 12:00");
    // Fin à 24:00 : le dernier jour est celui d'avant minuit.
    const recurring = makeRule({ startDate: "2026-11-01", endDate: "2026-11-15", startTime: "22:00", endTime: "24:00" });
    const q = preview(recurring);
    expect(q.ended).toBe(true);
    expect(q.monday).toBe("2026-11-09");
    expect(q.days[6]!.text).toBe("dim. 15 nov.\u00a0: 22:00 – minuit");
  });

  it("bornes : jamais avant 2000 ni après 2037, boutons désactivés au bord", () => {
    const rule = makeRule({ startDate: "2026-12-01", endDate: null });
    const first = preview(rule, NOW, -10_000);
    expect(first.monday).toBe(FIRST_PREVIEW_MONDAY);
    expect(first.canGoBack).toBe(false);
    expect(first.canGoForward).toBe(true);
    const last = preview(rule, NOW, 10_000);
    expect(last.monday).toBe(LAST_PREVIEW_MONDAY);
    expect(last.canGoForward).toBe(false);
    expect(last.days[3]!.text).toBe("jeu. 31 déc.\u00a0: 18:00 – 20:00");
    expect(preview(rule, NOW, Number.NaN).monday).toBe("2026-11-30");
  });

  it("le texte ne dépend pas du fuseau du navigateur : il est écrit depuis le calendrier et l'heure de Paris", () => {
    // 23:30 le 30/11 à Paris = 22:30 UTC : le jour reste le lundi 30.
    const rule = makeRule({ frequency: "once", startDate: "2026-11-30", endDate: "2026-11-30", startTime: "23:30", endTime: "24:00" });
    expect(texts(preview(rule))[0]).toBe("lun. 30 nov.\u00a0: 23:30 – minuit");
  });
});

describe("weekPreview — règle invalide ou incomplète : null, jamais d'erreur", () => {
  it.each([
    ["date avant 2000", makeRule({ startDate: "1999-12-31" })],
    ["date impossible", makeRule({ startDate: "2026-02-30" })],
    ["heure impossible", makeRule({ startTime: "25:00" })],
    ["date vide", makeRule({ startDate: "" })],
  ])("%s", (_label, rule) => {
    expect(weekPreview(rule, NOW)).toBeNull();
  });
  it("maintenant invalide", () => {
    expect(weekPreview(makeRule(), new Date(Number.NaN))).toBeNull();
  });
});

describe("weekPreview — semaines de changement d'heure, cohérentes avec occurrences", () => {
  /** Chaque jour affiché correspond aux créneaux de `occurrences` sur ce jour de Paris. */
  function expectConsistent(rule: CampaignTiming, p: WeekPreview) {
    for (const day of p.days) {
      const list = occurrences(rule, parisInstant(day.day, "00:00"), parisInstant(day.day, "24:00"));
      expect(day.slots).toHaveLength(list.length);
      const dayStart = parisInstant(day.day, "00:00").getTime();
      const dayEnd = parisInstant(day.day, "24:00").getTime();
      for (const [i, o] of list.entries()) {
        if (day.slots[i] === "toute la journée") {
          expect(o.start.getTime() <= dayStart && o.end.getTime() >= dayEnd).toBe(true);
          continue;
        }
        const start = toParisInputValue(o.start);
        const end = toParisInputValue(o.end);
        if (start.slice(0, 10) === day.day) expect(day.slots[i]).toContain(start.slice(11, 16));
        if (end.slice(0, 10) === day.day) expect(day.slots[i]).toContain(end.slice(11, 16));
      }
    }
  }
  const HOUR = 3_600_000;

  it("semaine du 23 au 29 mars 2026 (heure d'été le 29) : 01:00 – 04:00 chaque jour, 2 h réelles le dimanche", () => {
    const rule = makeRule({ startDate: "2026-03-01", endDate: null, startTime: "01:00", endTime: "04:00" });
    const p = preview(rule, new Date("2026-03-24T12:00:00Z"));
    expect(p.title).toBe("Semaine du 23 mars 2026");
    expect(p.current).toBe(true);
    expect(p.days.map((d) => d.slots.join())).toEqual(Array(7).fill("01:00 – 04:00"));
    expect(p.days[6]!.text).toBe("dim. 29 mars\u00a0: 01:00 – 04:00");
    const [sunday] = occurrences(rule, parisInstant("2026-03-29", "00:00"), parisInstant("2026-03-29", "24:00"));
    expect((sunday!.end.getTime() - sunday!.start.getTime()) / HOUR).toBe(2);
    expectConsistent(rule, p);
  });

  it("semaine du 22 au 28 mars 2027 (heure d'été le 28) : toute la journée et une fois à 03:00", () => {
    const allDay = makeRule({ startDate: "2027-03-01", endDate: null, allDay: true, startTime: null, endTime: null });
    const p = preview(allDay, new Date("2027-03-22T08:00:00Z"));
    expect(p.title).toBe("Semaine du 22 mars 2027");
    expect(p.days.map((d) => d.slots.join())).toEqual(Array(7).fill("toute la journée"));
    expectConsistent(allDay, p);

    const once = makeRule({ frequency: "once", startDate: "2027-03-28", endDate: "2027-03-28", startTime: "01:30", endTime: "03:30" });
    const q = preview(once, new Date("2027-03-22T08:00:00Z"));
    expect(q.days[6]!.text).toBe("dim. 28 mars\u00a0: 01:30 – 03:30");
    expect(q.days[6]!.segments).toEqual([{ from: 90, to: 210 }]);
    expectConsistent(once, q);
  });

  it("semaine du 19 au 25 octobre 2026 (heure d'hiver le 25) : 01:00 – 04:00 (4 h réelles) et 02:30 une seule fois", () => {
    const rule = makeRule({ startDate: "2026-10-01", endDate: "2026-10-31", startTime: "01:00", endTime: "04:00" });
    const p = preview(rule, new Date("2026-10-20T12:00:00Z"));
    expect(p.title).toBe("Semaine du 19 octobre 2026");
    expect(p.days[6]!.text).toBe("dim. 25 oct.\u00a0: 01:00 – 04:00");
    const [sunday] = occurrences(rule, parisInstant("2026-10-25", "00:00"), parisInstant("2026-10-25", "24:00"));
    expect((sunday!.end.getTime() - sunday!.start.getTime()) / HOUR).toBe(4);
    expectConsistent(rule, p);

    // 02:30 existe deux fois : la première (heure d'été), comme `occurrences` et Xibo.
    const once = makeRule({ frequency: "once", startDate: "2026-10-25", endDate: "2026-10-25", startTime: "02:30", endTime: "04:00" });
    const q = preview(once, new Date("2026-10-20T12:00:00Z"));
    expect(q.days[6]!.text).toBe("dim. 25 oct.\u00a0: 02:30 – 04:00");
    expectConsistent(once, q);

    // Une seule fois du samedi 22:00 au dimanche 06:00 : la nuit de 25 h est bien coupée à minuit.
    const night = makeRule({ frequency: "once", startDate: "2026-10-24", endDate: "2026-10-25", startTime: "22:00", endTime: "06:00" });
    const n = preview(night, new Date("2026-10-20T12:00:00Z"));
    expect(texts(n).slice(5)).toEqual(["sam. 24 oct.\u00a0: à partir de 22:00", "dim. 25 oct.\u00a0: jusqu'à 06:00"]);
  });
});
