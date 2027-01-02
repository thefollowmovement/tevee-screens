// T09d — tests QA (cas limites) de l'aperçu de la semaine.
//
// - bord de semaine (dimanche → lundi) et minuit ;
// - changements d'heure (29/03/2026, 28/03/2027, 25/10/2026) : heure sautée,
//   heure répétée, plage 02:00–02:59 refusée par la validation ;
// - « toute la journée » sur plusieurs jours, sans date de fin très loin ;
// - bornes de navigation 2000 / 2037 ;
// - « Prochaine : … » autour du 31 décembre (année affichée) ;
// - fuseau de la machine différent de Paris ;
// - propriété : sur un échantillon de règles validées, l'aperçu dit exactement
//   ce que `occurrences` calcule, jour de Paris par jour de Paris.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { toParisInputValue } from "@/server/publish/period";
import { addDays, daysBetween, isoWeekday, parisDayOf, parisInstant } from "./calendar";
import { describeCampaign } from "./describe";
import { campaignState, formatCampaignState, occurrences } from "./occurrences";
import type { CampaignRule, CampaignTiming } from "./rule";
import { MESSAGES, validateCampaignRule } from "./validate";
import { FIRST_PREVIEW_MONDAY, LAST_PREVIEW_MONDAY, weekPreview, type WeekPreview } from "./week-preview";

const NOW = new Date("2026-11-25T10:00:00Z"); // mercredi 25 novembre 2026, 11:00 à Paris
const HOUR = 3_600_000;

function preview(rule: CampaignTiming, now = NOW, offset = 0): WeekPreview {
  const p = weekPreview(rule, now, offset);
  if (p === null) throw new Error("aperçu attendu");
  return p;
}
const texts = (p: WeekPreview) => p.days.map((d) => d.text);

/**
 * Oracle indépendant : texte attendu d'un jour de Paris, à partir des
 * créneaux de `occurrences` (découpés à 00:00 / 24:00 réels de ce jour).
 */
function expectedSlots(rule: CampaignTiming, day: string): string[] {
  const dayStart = parisInstant(day, "00:00");
  const dayEnd = parisInstant(day, "24:00");
  const hm = (d: Date) => toParisInputValue(d).slice(11, 16);
  return occurrences(rule, dayStart, dayEnd).map((o) => {
    const startsBefore = o.start.getTime() <= dayStart.getTime();
    const endsAfter = o.end.getTime() >= dayEnd.getTime();
    if (startsBefore && endsAfter) return "toute la journée";
    // Commencé la veille : « jusqu'à » ; commencé pile à 00:00 : « 00:00 – … ».
    if (o.start.getTime() < dayStart.getTime()) return `jusqu'à ${hm(o.end)}`;
    if (endsAfter) return o.end.getTime() === dayEnd.getTime() ? `${hm(o.start)} – minuit` : `à partir de ${hm(o.start)}`;
    return `${hm(o.start)} – ${hm(o.end)}`;
  });
}

function expectMatchesOccurrences(rule: CampaignTiming, p: WeekPreview) {
  expect(p.days).toHaveLength(7);
  expect(isoWeekday(p.monday)).toBe(1);
  p.days.forEach((d, i) => {
    expect(d.day).toBe(addDays(p.monday, i));
    expect(d.slots).toEqual(expectedSlots(rule, d.day));
    for (const s of d.segments) {
      expect(s.from).toBeGreaterThanOrEqual(0);
      expect(s.to).toBeLessThanOrEqual(1440);
      expect(s.to).toBeGreaterThanOrEqual(s.from);
    }
  });
  // Aucun créneau de la semaine n'est oublié : chacun touche au moins un jour affiché avec un texte.
  const week = occurrences(rule, parisInstant(p.monday, "00:00"), parisInstant(addDays(p.monday, 6), "24:00"));
  for (const o of week) {
    const startDay = o.start < parisInstant(p.monday, "00:00") ? p.monday : parisDayOf(o.start);
    expect(p.days.find((d) => d.day === startDay)?.slots.length ?? 0).toBeGreaterThan(0);
  }
}

describe("QA T09d — bord de semaine et minuit", () => {
  it("une seule fois du dimanche 22:00 au lundi 06:00 : coupé entre deux semaines, la navigation montre la suite", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-11-29", endDate: "2026-11-30", startTime: "22:00", endTime: "06:00" });
    const first = preview(rule);
    expect(first.monday).toBe("2026-11-23");
    expect(first.current).toBe(true);
    expect(texts(first)[6]).toBe("dim. 29 nov.\u00a0: à partir de 22:00");
    expect(texts(first).slice(0, 6).every((t) => t.endsWith(": rien"))).toBe(true);
    expect(first.days[6]!.segments).toEqual([{ from: 1320, to: 1440 }]);
    const next = preview(rule, NOW, 1);
    expect(next.monday).toBe("2026-11-30");
    expect(next.current).toBe(false);
    expect(texts(next)[0]).toBe("lun. 30 nov.\u00a0: jusqu'à 06:00");
    expect(next.days[0]!.segments).toEqual([{ from: 0, to: 360 }]);
    expect(texts(next).slice(1).every((t) => t.endsWith(": rien"))).toBe(true);
    expectMatchesOccurrences(rule, first);
    expectMatchesOccurrences(rule, next);
  });

  it("une seule fois qui finit pile à 00:00 le lendemain : « minuit » le premier jour, rien le lendemain", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-11-29", endDate: "2026-11-30", startTime: "22:00", endTime: "00:00" });
    expect(validateCampaignRule(rule, NOW, { creating: true }).ok).toBe(true);
    expect(texts(preview(rule))[6]).toBe("dim. 29 nov.\u00a0: 22:00 – minuit");
    expect(texts(preview(rule, NOW, 1))[0]).toBe("lun. 30 nov.\u00a0: rien");
  });

  it("une seule fois de 00:00 à 24:00 sur deux jours (pas « toute la journée ») : deux journées pleines", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-12-06", endDate: "2026-12-07", startTime: "00:00", endTime: "24:00" });
    const p = preview(rule);
    expect(p.monday).toBe("2026-11-30");
    expect(texts(p)[6]).toBe("dim. 6 déc.\u00a0: toute la journée");
    expect(texts(preview(rule, NOW, 1))[0]).toBe("lun. 7 déc.\u00a0: toute la journée");
    // Reprise (c) : la phrase ne dit plus « à 24:00 » ni un « minuit » ambigu.
    expect(describeCampaign(rule)).toBe(
      "Une seule fois, du dimanche 6 décembre 2026 à 00:00 jusqu'à la fin du lundi 7 décembre 2026, à la place du contenu habituel.",
    );
  });

  it("tous les jours 23:00 – 24:00 : « 23:00 – minuit » chaque jour, rien ne déborde sur le lendemain", () => {
    const rule = makeRule({ startDate: "2026-11-01", endDate: null, startTime: "23:00", endTime: "24:00" });
    const p = preview(rule);
    expect(p.days.map((d) => d.slots)).toEqual(Array(7).fill(["23:00 – minuit"]));
    expect(p.days.every((d) => d.segments.length === 1 && d.segments[0]!.to === 1440)).toBe(true);
    expectMatchesOccurrences(rule, p);
  });

  it("maintenant = lundi 00:30 à Paris (dimanche 23:30 UTC) : la semaine qui commence ce lundi", () => {
    const rule = makeRule({ startDate: "2026-11-01", endDate: null, allDay: true, startTime: null, endTime: null });
    const p = preview(rule, new Date("2026-11-29T23:30:00Z"));
    expect(p.monday).toBe("2026-11-30");
    expect(p.current).toBe(true);
    // Et dimanche 23:59 à Paris : encore la semaine d'avant.
    const q = preview(rule, new Date("2026-11-29T22:59:00Z"));
    expect(q.monday).toBe("2026-11-23");
    expect(q.current).toBe(true);
  });

  it("créneau du jour en cours : la semaine de maintenant ; dimanche soir après le créneau : toujours cette semaine (T09e)", () => {
    const rule = makeRule({ startDate: "2026-11-01", endDate: null, frequency: "weekdays", weekdays: [7], startTime: "20:00", endTime: "22:00" });
    // Dimanche 29/11, 21:00 à Paris : en cours.
    const live = preview(rule, new Date("2026-11-29T20:00:00Z"));
    expect(live.monday).toBe("2026-11-23");
    expect(live.current).toBe(true);
    // Dimanche 29/11, 22:00 à Paris pile : le créneau ne passe plus (fin exclue), mais il
    // était dans la semaine en cours → on reste sur cette semaine (T09e, réponse 3 de Mehdi).
    const after = preview(rule, new Date("2026-11-29T21:00:00Z"));
    expect(after.monday).toBe("2026-11-23");
    expect(after.current).toBe(true);
    expect(texts(after)[6]).toBe("dim. 29 nov.\u00a0: 20:00 – 22:00");
  });
});

describe("QA T09d — changements d'heure", () => {
  it("nuit du 28 au 29 mars 2026 (heure sautée) : une seule fois 22:00 → 04:00, 5 h réelles, coupée à minuit", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-03-28", endDate: "2026-03-29", startTime: "22:00", endTime: "04:00" });
    const now = new Date("2026-03-23T10:00:00Z");
    expect(validateCampaignRule(rule, now, { creating: true }).ok).toBe(true);
    const p = preview(rule, now);
    expect(p.monday).toBe("2026-03-23");
    expect(texts(p).slice(5)).toEqual(["sam. 28 mars\u00a0: à partir de 22:00", "dim. 29 mars\u00a0: jusqu'à 04:00"]);
    const [o] = occurrences(rule, parisInstant("2026-03-28", "00:00"), parisInstant("2026-03-30", "00:00"));
    expect((o!.end.getTime() - o!.start.getTime()) / HOUR).toBe(5);
    expectMatchesOccurrences(rule, p);
  });

  it("toute la journée sur plusieurs jours, à cheval sur le 25 octobre 2026 (journée de 25 h) et sur deux semaines", () => {
    const rule = makeRule({ frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2026-10-24", endDate: "2026-10-27" });
    const now = new Date("2026-10-20T10:00:00Z");
    const p = preview(rule, now);
    expect(p.monday).toBe("2026-10-19");
    expect(texts(p).slice(4)).toEqual(["ven. 23 oct.\u00a0: rien", "sam. 24 oct.\u00a0: toute la journée", "dim. 25 oct.\u00a0: toute la journée"]);
    const q = preview(rule, now, 1);
    expect(texts(q).slice(0, 3)).toEqual(["lun. 26 oct.\u00a0: toute la journée", "mar. 27 oct.\u00a0: toute la journée", "mer. 28 oct.\u00a0: rien"]);
    expectMatchesOccurrences(rule, p);
    expectMatchesOccurrences(rule, q);
    expect(describeCampaign(rule)).toBe(
      "Une seule fois, en continu du samedi 24 octobre 2026 au mardi 27 octobre 2026 inclus, à la place du contenu habituel.",
    );
  });

  it("toute la journée certains jours autour du 28 mars 2027 : dimanche plein malgré ses 23 h", () => {
    const rule = makeRule({ frequency: "weekdays", weekdays: [6, 7], allDay: true, startTime: null, endTime: null, startDate: "2027-03-01", endDate: null });
    const p = preview(rule, new Date("2027-03-23T10:00:00Z"));
    expect(p.monday).toBe("2027-03-22");
    expect(texts(p).slice(5)).toEqual(["sam. 27 mars\u00a0: toute la journée", "dim. 28 mars\u00a0: toute la journée"]);
    expect(p.days[6]!.segments).toEqual([{ from: 0, to: 1440 }]);
    expectMatchesOccurrences(rule, p);
  });

  it("tous les jours 00:00 – 03:00 le 29 mars 2026 : affiché 00:00 – 03:00 (2 h réelles)", () => {
    const rule = makeRule({ startDate: "2026-03-01", endDate: "2026-03-31", startTime: "00:00", endTime: "03:00" });
    const p = preview(rule, new Date("2026-03-24T10:00:00Z"));
    expect(texts(p)[6]).toBe("dim. 29 mars\u00a0: 00:00 – 03:00");
    expectMatchesOccurrences(rule, p);
  });

  it("tous les jours 03:00 – 04:00 le 25 octobre 2026 (après l'heure répétée) : 03:00 – 04:00", () => {
    const rule = makeRule({ startDate: "2026-10-01", endDate: "2026-10-31", startTime: "03:00", endTime: "04:00" });
    const p = preview(rule, new Date("2026-10-20T10:00:00Z"));
    expect(texts(p)[6]).toBe("dim. 25 oct.\u00a0: 03:00 – 04:00");
    expectMatchesOccurrences(rule, p);
  });

  it.each([
    ["début 02:00", "02:00", "03:00", "startTime"],
    ["début 02:30", "02:30", "05:00", "startTime"],
    ["fin 02:00", "01:00", "02:00", "endTime"],
    ["fin 02:59", "01:00", "02:59", "endTime"],
  ] as const)("campagne répétée, plage %s : refusée par la validation (heure qui n'existe pas ou existe deux fois)", (_l, start, end, field) => {
    const check = validateCampaignRule(makeRule({ startDate: "2027-03-01", endDate: null, startTime: start, endTime: end }), NOW, { creating: true });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.errors[field]).toBe(MESSAGES.ambiguousHour);
  });

  it("une seule fois à 02:30 le 29 mars 2026 / 28 mars 2027 (heure sautée) : refusée, avec un message en français sans jargon", () => {
    for (const day of ["2026-03-29", "2027-03-28"]) {
      const check = validateCampaignRule(
        makeRule({ frequency: "once", startDate: day, endDate: day, startTime: "02:30", endTime: "05:00" }),
        new Date("2026-01-01T00:00:00Z"),
        { creating: true },
      );
      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.errors.startTime).toMatch(/n'existe pas à Paris/);
        expect(check.errors.startTime).not.toMatch(/xibo|UTC|API|\b\d{3}\b/i);
      }
    }
  });

  it("une seule fois 01:30 → 02:30 le 25 octobre 2026 (heure répétée) : la première 02:30, 1 h réelle, texte « 01:30 – 02:30 »", () => {
    const rule = makeRule({ frequency: "once", startDate: "2026-10-25", endDate: "2026-10-25", startTime: "01:30", endTime: "02:30" });
    const now = new Date("2026-10-20T10:00:00Z");
    expect(validateCampaignRule(rule, now, { creating: true }).ok).toBe(true);
    const p = preview(rule, now);
    expect(texts(p)[6]).toBe("dim. 25 oct.\u00a0: 01:30 – 02:30");
    const [o] = occurrences(rule, parisInstant("2026-10-25", "00:00"), parisInstant("2026-10-25", "24:00"));
    expect((o!.end.getTime() - o!.start.getTime()) / HOUR).toBe(1);
    expectMatchesOccurrences(rule, p);
  });
});

describe("QA T09d — sans date de fin, bornes de navigation", () => {
  const rule = makeRule({ startDate: "2026-12-01", endDate: null });
  const anchorMonday = "2026-11-30";
  const weeksToLast = daysBetween(anchorMonday, LAST_PREVIEW_MONDAY) / 7;
  const weeksToFirst = daysBetween(anchorMonday, FIRST_PREVIEW_MONDAY) / 7;

  it("on atteint exactement la dernière semaine (28/12/2037) : bouton suivant actif juste avant, inactif dessus, pas au-delà", () => {
    expect(Number.isInteger(weeksToLast)).toBe(true);
    const before = preview(rule, NOW, weeksToLast - 1);
    expect(before.monday).toBe("2037-12-21");
    expect(before.canGoForward).toBe(true);
    const last = preview(rule, NOW, weeksToLast);
    expect(last.monday).toBe(LAST_PREVIEW_MONDAY);
    expect(last.title).toBe("Semaine du 28 décembre 2037");
    expect(last.canGoForward).toBe(false);
    expect(last.canGoBack).toBe(true);
    expect(preview(rule, NOW, weeksToLast + 1).monday).toBe(LAST_PREVIEW_MONDAY);
    // Sans date de fin : chaque jour de la dernière semaine affichée, y compris ceux de janvier 2038.
    expect(texts(last)).toEqual([
      "lun. 28 déc.\u00a0: 18:00 – 20:00",
      "mar. 29 déc.\u00a0: 18:00 – 20:00",
      "mer. 30 déc.\u00a0: 18:00 – 20:00",
      "jeu. 31 déc.\u00a0: 18:00 – 20:00",
      "ven. 1er janv.\u00a0: 18:00 – 20:00",
      "sam. 2 janv.\u00a0: 18:00 – 20:00",
      "dim. 3 janv.\u00a0: 18:00 – 20:00",
    ]);
    expectMatchesOccurrences(rule, last);
  });

  it("on atteint exactement la première semaine (03/01/2000) : bouton précédent inactif, aucune erreur", () => {
    expect(Number.isInteger(weeksToFirst)).toBe(true);
    const first = preview(rule, NOW, weeksToFirst);
    expect(first.monday).toBe(FIRST_PREVIEW_MONDAY);
    expect(first.title).toBe("Semaine du 3 janvier 2000");
    expect(first.canGoBack).toBe(false);
    expect(first.canGoForward).toBe(true);
    expect(texts(first).every((t) => t.endsWith(": rien"))).toBe(true);
    expect(preview(rule, NOW, weeksToFirst + 1).canGoBack).toBe(true);
  });

  it("campagne une seule fois le 31/12/2037 jusqu'à 24:00 (dernier instant permis) : visible, terminée la nuit même", () => {
    const once = makeRule({ frequency: "once", startDate: "2037-12-31", endDate: "2037-12-31", startTime: "20:00", endTime: "24:00" });
    expect(validateCampaignRule(once, NOW, { creating: true }).ok).toBe(true);
    const p = preview(once);
    expect(p.monday).toBe(LAST_PREVIEW_MONDAY);
    expect(texts(p)[3]).toBe("jeu. 31 déc.\u00a0: 20:00 – minuit");
    expect(texts(p)[4]).toBe("ven. 1er janv.\u00a0: rien");
  });

  it("décalage non entier ou infini : jamais d'erreur", () => {
    expect(preview(rule, NOW, 1.9).monday).toBe("2026-12-07");
    expect(preview(rule, NOW, -0.5).monday).toBe(anchorMonday);
    expect(weekPreview(rule, NOW, Number.POSITIVE_INFINITY)).not.toBeNull();
    expect(weekPreview(rule, NOW, Number.NEGATIVE_INFINITY)).not.toBeNull();
  });

  it("une campagne sans fin, 100 semaines plus loin : le calcul reste rapide (une semaine seulement)", () => {
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) weekPreview(rule, NOW, i * 5);
    expect(performance.now() - t0).toBeLessThan(2000);
  });

  // Limite connue (non bloquante, pour le backlog) : une campagne dont la
  // dernière semaine commence avant le lundi 3 janvier 2000 (ex. 1er–2 janvier
  // 2000, saisissable seulement en modification) est ramenée à la semaine du
  // 3 janvier : les jours diffusés n'y figurent pas alors que le panneau dit
  // « voici sa dernière semaine de diffusion ». On vérifie ici seulement
  // l'absence d'erreur.
  it("campagne terminée les 1er–2 janvier 2000 : pas d'erreur (semaine ramenée au 3 janvier 2000)", () => {
    const old = makeRule({ frequency: "once", startDate: "2000-01-01", endDate: "2000-01-02", startTime: "10:00", endTime: "11:00" });
    expect(validateCampaignRule(old, NOW).ok).toBe(true);
    const p = preview(old);
    expect(p.ended).toBe(true);
    expect(p.monday).toBe(FIRST_PREVIEW_MONDAY);
    expect(p.canGoBack).toBe(false);
  });
});

describe("QA T09d — « Prochaine : … » autour du 31 décembre", () => {
  const rule = makeRule({ frequency: "once", startDate: "2027-01-01", endDate: "2027-01-01", startTime: "10:00", endTime: "11:00" });
  const label = (now: Date) => formatCampaignState(campaignState(rule, "active", now), now);

  it("31/12/2026 à 23:00 à Paris : l'année 2027 est affichée", () => {
    expect(label(new Date("2026-12-31T22:00:00Z"))).toBe("Prochaine\u00a0: ven. 1 janv. 2027 10:00");
  });
  it("1er/01/2027 à 00:30 à Paris (encore le 31 en UTC) : même année, pas d'année", () => {
    expect(label(new Date("2026-12-31T23:30:00Z"))).toBe("Prochaine\u00a0: ven. 1 janv. 10:00");
  });
  it("sans `now` (ancien appel) : jamais d'année ; `now` invalide : pas d'erreur", () => {
    const state = campaignState(rule, "active", new Date("2026-06-01T00:00:00Z"));
    expect(formatCampaignState(state)).toBe("Prochaine\u00a0: ven. 1 janv. 10:00");
    expect(formatCampaignState(state, new Date(Number.NaN))).toBe("Prochaine\u00a0: ven. 1 janv. 10:00");
  });
  it("prochain passage le 31/12 à 23:30 vu le 31/12 : pas d'année", () => {
    const late = makeRule({ frequency: "once", startDate: "2026-12-31", endDate: "2026-12-31", startTime: "23:30", endTime: "24:00" });
    const now = new Date("2026-12-31T10:00:00Z");
    expect(formatCampaignState(campaignState(late, "active", now), now)).toBe("Prochaine\u00a0: jeu. 31 déc. 23:30");
  });
  it("aperçu : la semaine du 28 décembre 2026 se lit sur deux années sans erreur", () => {
    const p = preview(rule, new Date("2026-12-31T22:00:00Z"));
    expect(p.title).toBe("Semaine du 28 décembre 2026");
    expect(p.current).toBe(true);
    expect(texts(p)[4]).toBe("ven. 1er janv.\u00a0: 10:00 – 11:00");
  });
});

// Fuseau de la machine différent de Paris (même mécanisme que fuseau-machine.test.ts).
const ZONES = [
  { zone: "Pacific/Kiritimati", julyOffset: -14 * 60 },
  { zone: "America/New_York", julyOffset: 4 * 60 },
  { zone: "Asia/Kolkata", julyOffset: -330 },
] as const;

for (const { zone, julyOffset } of ZONES) {
  describe(`QA T09d — fuseau de la machine : ${zone}`, () => {
    const previous = process.env.TZ;
    beforeAll(() => {
      process.env.TZ = zone;
    });
    afterAll(() => {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    });

    it("le fuseau du processus a réellement changé", () => {
      expect(new Date("2026-07-01T12:00:00Z").getTimezoneOffset()).toBe(julyOffset);
    });

    it("semaine, textes et barres identiques à Paris (bord de semaine, minuit, changement d'heure)", () => {
      const night = makeRule({ frequency: "once", startDate: "2026-11-29", endDate: "2026-11-30", startTime: "22:00", endTime: "06:00" });
      // Lundi 00:30 à Paris : ailleurs encore dimanche (New York) ou déjà lundi midi (Kiritimati).
      const p = preview(night, new Date("2026-11-29T23:30:00Z"));
      expect(p.monday).toBe("2026-11-30");
      expect(p.current).toBe(true);
      expect(texts(p)[0]).toBe("lun. 30 nov.\u00a0: jusqu'à 06:00");
      expect(p.days[0]!.segments).toEqual([{ from: 0, to: 360 }]);
      const before = preview(night, new Date("2026-11-29T23:30:00Z"), -1);
      expect(texts(before)[6]).toBe("dim. 29 nov.\u00a0: à partir de 22:00");

      const dst = makeRule({ startDate: "2026-10-01", endDate: "2026-10-31", startTime: "01:00", endTime: "04:00" });
      const q = preview(dst, new Date("2026-10-20T12:00:00Z"));
      expect(q.title).toBe("Semaine du 19 octobre 2026");
      expect(q.days.map((d) => d.slots.join())).toEqual(Array(7).fill("01:00 – 04:00"));
      expectMatchesOccurrences(dst, q);
    });

    it("« Prochaine : … » le 31/12 : année selon Paris, pas selon la machine", () => {
      const rule = makeRule({ frequency: "once", startDate: "2027-01-01", endDate: "2027-01-01", startTime: "10:00", endTime: "11:00" });
      // 31/12/2026 13:00 à Paris (déjà 2027 à Kiritimati).
      const noon = new Date("2026-12-31T12:00:00Z");
      expect(formatCampaignState(campaignState(rule, "active", noon), noon)).toBe("Prochaine\u00a0: ven. 1 janv. 2027 10:00");
      // 01/01/2027 00:30 à Paris (encore 2026 à New York).
      const after = new Date("2026-12-31T23:30:00Z");
      expect(formatCampaignState(campaignState(rule, "active", after), after)).toBe("Prochaine\u00a0: ven. 1 janv. 10:00");
    });
  });
}

describe("QA T09d — propriété : l'aperçu dit exactement ce que calcule `occurrences`", () => {
  /** Générateur pseudo-aléatoire déterministe (mulberry32). */
  function rng(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const TIMES = ["00:00", "00:30", "01:00", "01:59", "03:00", "06:15", "11:59", "12:00", "18:00", "22:00", "23:00", "23:59", "24:00"];
  // Débuts autour des changements d'heure et des bords d'année.
  const STARTS = ["2026-03-22", "2026-03-28", "2026-03-29", "2026-10-24", "2026-10-25", "2026-12-28", "2026-12-31", "2027-03-27", "2027-03-28", "2027-10-31", "2037-12-27"];

  it("400 règles validées × semaines −2 → +3 : même texte que `occurrences`, semaine de départ correcte", () => {
    const rand = rng(20261125);
    const pick = <T,>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;
    let checked = 0;
    for (let tries = 0; checked < 400 && tries < 20_000; tries++) {
      const frequency = pick(["once", "daily", "weekdays"] as const);
      const allDay = rand() < 0.25;
      const startDate = pick(STARTS);
      const endChoice = rand();
      const endDate = endChoice < 0.3 ? null : addDays(startDate, Math.floor(rand() * 20));
      const weekdays = [1, 2, 3, 4, 5, 6, 7].filter(() => rand() < 0.4);
      const input: CampaignRule = {
        name: "Propriété",
        frequency,
        weekdays,
        allDay,
        startTime: allDay ? null : pick(TIMES.filter((t) => t !== "24:00")),
        endTime: allDay ? null : pick(TIMES),
        startDate,
        endDate,
        mode: "replace",
      };
      const check = validateCampaignRule(input, NOW);
      if (!check.ok) continue;
      const rule = check.rule;
      const now = new Date(Date.UTC(2026, 0, 1) + Math.floor(rand() * 3 * 365) * 86_400_000 + Math.floor(rand() * 86_400_000));
      const base = preview(rule, now);
      // Semaine de départ.
      const state = campaignState(rule, "active", now);
      const sunday = addDays(base.monday, 6);
      if (state.kind === "live") {
        expect(base.current).toBe(true);
        expect(base.ended).toBe(false);
      } else if (state.kind === "next") {
        // T09e : semaine en cours si elle a au moins un créneau, sinon celle du prochain.
        const today = parisDayOf(now);
        const todayMonday = addDays(today, 1 - isoWeekday(today));
        const thisWeek = occurrences(rule, parisInstant(todayMonday, "00:00"), parisInstant(addDays(todayMonday, 6), "24:00"));
        const d = thisWeek.length > 0 ? today : parisDayOf(state.at);
        expect(d >= base.monday && d <= sunday).toBe(true);
        expect(base.current).toBe(thisWeek.length > 0);
        expect(base.ended).toBe(false);
      } else {
        expect(base.ended).toBe(true);
        // La dernière semaine contient au moins un créneau.
        expect(base.days.some((day) => day.slots.length > 0)).toBe(true);
      }
      for (const offset of [-2, -1, 0, 1, 2, 3]) {
        const p = offset === 0 ? base : preview(rule, now, offset);
        expect(daysBetween(base.monday, p.monday)).toBe(
          // Bornée à 2037 : la semaine ne peut pas dépasser la dernière.
          Math.min(7 * offset, daysBetween(base.monday, LAST_PREVIEW_MONDAY)),
        );
        expectMatchesOccurrences(rule, p);
      }
      checked++;
    }
    expect(checked).toBe(400);
  });
});
