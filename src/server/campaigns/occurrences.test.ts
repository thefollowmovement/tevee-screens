import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { campaignState, formatCampaignState, occurrences } from "./occurrences";
import { MAX_OCCURRENCES } from "./rule";

const iso = (list: { start: Date; end: Date }[]) => list.map((o) => [o.start.toISOString(), o.end.toISOString()]);
const HOUR = 3_600_000;

describe("occurrences — changements d'heure", () => {
  const evening = makeRule({ startDate: "2026-01-01", endDate: null });

  it("passage à l'heure d'été (28/03/2027) : 18:00 reste 18:00 à Paris la veille, le jour et le lendemain", () => {
    expect(iso(occurrences(evening, new Date("2027-03-27T00:00:00Z"), new Date("2027-03-30T00:00:00Z")))).toEqual([
      ["2027-03-27T17:00:00.000Z", "2027-03-27T19:00:00.000Z"],
      ["2027-03-28T16:00:00.000Z", "2027-03-28T18:00:00.000Z"],
      ["2027-03-29T16:00:00.000Z", "2027-03-29T18:00:00.000Z"],
    ]);
  });

  it("retour à l'heure d'hiver (25/10/2026) : 18:00 reste 18:00 à Paris la veille, le jour et le lendemain", () => {
    expect(iso(occurrences(evening, new Date("2026-10-24T00:00:00Z"), new Date("2026-10-27T00:00:00Z")))).toEqual([
      ["2026-10-24T16:00:00.000Z", "2026-10-24T18:00:00.000Z"],
      ["2026-10-25T17:00:00.000Z", "2026-10-25T19:00:00.000Z"],
      ["2026-10-26T17:00:00.000Z", "2026-10-26T19:00:00.000Z"],
    ]);
  });

  it("toute la journée : 23 h le 28/03/2027, 25 h le 25/10/2026, 24 h les autres jours", () => {
    const allDay = makeRule({ allDay: true, startTime: null, endTime: null, startDate: "2026-01-01", endDate: null });
    const march = occurrences(allDay, new Date("2027-03-27T12:00:00Z"), new Date("2027-03-29T12:00:00Z"));
    expect(march.map((o) => (o.end.getTime() - o.start.getTime()) / HOUR)).toEqual([24, 23, 24]);
    expect(march[1]!.start.toISOString()).toBe("2027-03-27T23:00:00.000Z");
    expect(march[1]!.end.toISOString()).toBe("2027-03-28T22:00:00.000Z");
    const october = occurrences(allDay, new Date("2026-10-24T12:00:00Z"), new Date("2026-10-26T12:00:00Z"));
    expect(october.map((o) => (o.end.getTime() - o.start.getTime()) / HOUR)).toEqual([24, 25, 24]);
    expect(october[1]!.start.toISOString()).toBe("2026-10-24T22:00:00.000Z");
    expect(october[1]!.end.toISOString()).toBe("2026-10-25T23:00:00.000Z");
  });

  it("une seule fois à 02:30 le 25/10/2026 : la première 02:30 (heure d'été)", () => {
    const once = makeRule({ frequency: "once", startDate: "2026-10-25", endDate: "2026-10-25", startTime: "02:30", endTime: "04:00" });
    expect(iso(occurrences(once, new Date("2026-10-24T00:00:00Z"), new Date("2026-10-26T00:00:00Z")))).toEqual([
      ["2026-10-25T00:30:00.000Z", "2026-10-25T03:00:00.000Z"],
    ]);
  });

  it("une seule fois toute la journée le 28/03/2027 : 23 h", () => {
    const once = makeRule({ frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2027-03-28", endDate: "2027-03-28" });
    const [o] = occurrences(once, new Date("2027-03-01T00:00:00Z"), new Date("2027-04-01T00:00:00Z"));
    expect((o!.end.getTime() - o!.start.getTime()) / HOUR).toBe(23);
  });
});

describe("occurrences — fenêtre, jours, bornes", () => {
  it("seulement les créneaux qui chevauchent [from, to), dans la période de la campagne", () => {
    const rule = makeRule({ startDate: "2026-12-01", endDate: "2026-12-03" });
    expect(iso(occurrences(rule, new Date("2026-11-01T00:00:00Z"), new Date("2027-01-01T00:00:00Z")))).toEqual([
      ["2026-12-01T17:00:00.000Z", "2026-12-01T19:00:00.000Z"],
      ["2026-12-02T17:00:00.000Z", "2026-12-02T19:00:00.000Z"],
      ["2026-12-03T17:00:00.000Z", "2026-12-03T19:00:00.000Z"],
    ]);
    // Fin exclue : un créneau qui finit à `from` ou commence à `to` n'est pas compté.
    expect(occurrences(rule, new Date("2026-12-01T19:00:00Z"), new Date("2026-12-02T17:00:00Z"))).toEqual([]);
    // Créneau en cours à `from` : compté.
    expect(occurrences(rule, new Date("2026-12-02T18:00:00Z"), new Date("2026-12-02T18:30:00Z"))).toHaveLength(1);
    expect(occurrences(rule, new Date("2026-12-05T00:00:00Z"), new Date("2026-12-01T00:00:00Z"))).toEqual([]);
  });

  it("certains jours : seulement les jours cochés", () => {
    const rule = makeRule({ frequency: "weekdays", weekdays: [6, 7], endDate: null });
    const list = occurrences(rule, new Date("2026-11-30T00:00:00Z"), new Date("2026-12-14T00:00:00Z"));
    expect(list.map((o) => o.start.toISOString().slice(0, 10))).toEqual(["2026-12-05", "2026-12-06", "2026-12-12", "2026-12-13"]);
  });

  it("borne de sécurité : au plus MAX_OCCURRENCES intervalles", () => {
    const rule = makeRule({ startDate: "2000-01-01", endDate: null });
    const list = occurrences(rule, new Date("2000-01-01T00:00:00Z"), new Date("2037-12-31T00:00:00Z"));
    expect(list).toHaveLength(MAX_OCCURRENCES);
    const weekly = makeRule({ frequency: "weekdays", weekdays: [3], startDate: "2000-01-01", endDate: null });
    expect(occurrences(weekly, new Date("2000-01-01T00:00:00Z"), new Date("2037-12-31T00:00:00Z")).length).toBeLessThanOrEqual(MAX_OCCURRENCES);
  });
});

describe("campaignState et formatCampaignState", () => {
  const once = makeRule({ frequency: "once", startDate: "2026-11-22", endDate: "2026-11-22", startTime: "10:00", endTime: "12:00" });

  it("prochaine : jour et heure de Paris, format court", () => {
    const state = campaignState(once, "active", new Date("2026-11-20T12:00:00+01:00"));
    expect(state).toEqual({ kind: "next", at: new Date("2026-11-22T10:00:00+01:00") });
    expect(formatCampaignState(state)).toBe("Prochaine\u00a0: dim. 22 nov. 10:00");
  });

  it("en diffusion : début inclus, fin exclue", () => {
    expect(campaignState(once, "active", new Date("2026-11-22T10:00:00+01:00"))).toEqual({
      kind: "live",
      until: new Date("2026-11-22T12:00:00+01:00"),
    });
    const live = campaignState(once, "active", new Date("2026-11-22T11:59:59.999+01:00"));
    expect(formatCampaignState(live)).toBe("En diffusion maintenant");
    expect(campaignState(once, "active", new Date("2026-11-22T12:00:00+01:00"))).toEqual({ kind: "ended" });
    expect(formatCampaignState({ kind: "ended" })).toBe("Terminée");
  });

  it("en pause, quel que soit le moment", () => {
    expect(campaignState(once, "paused", new Date("2026-11-22T11:00:00+01:00"))).toEqual({ kind: "paused" });
    expect(formatCampaignState({ kind: "paused" })).toBe("En pause");
  });

  it("récurrente : entre deux créneaux → prochain ; après le dernier jour → terminée", () => {
    const rule = makeRule({ startDate: "2026-12-01", endDate: "2026-12-31" });
    expect(campaignState(rule, "active", new Date("2026-12-10T21:00:00+01:00"))).toEqual({
      kind: "next",
      at: new Date("2026-12-11T18:00:00+01:00"),
    });
    expect(campaignState(rule, "active", new Date("2026-12-31T19:59:00+01:00")).kind).toBe("live");
    expect(campaignState(rule, "active", new Date("2026-12-31T20:00:00+01:00"))).toEqual({ kind: "ended" });
    // Avant le début : le premier créneau.
    expect(campaignState(rule, "active", new Date("2026-11-01T00:00:00+01:00"))).toEqual({
      kind: "next",
      at: new Date("2026-12-01T18:00:00+01:00"),
    });
  });

  it("certains jours : prochain jour coché, même plusieurs jours après", () => {
    const rule = makeRule({ frequency: "weekdays", weekdays: [1], endDate: null });
    // Mardi 8 décembre 2026 → lundi 14 décembre.
    const state = campaignState(rule, "active", new Date("2026-12-08T12:00:00+01:00"));
    expect(state).toEqual({ kind: "next", at: new Date("2026-12-14T18:00:00+01:00") });
    expect(formatCampaignState(state)).toBe("Prochaine\u00a0: lun. 14 déc. 18:00");
  });

  it("sans date de fin : jamais terminée", () => {
    const rule = makeRule({ startDate: "2026-01-01", endDate: null });
    expect(campaignState(rule, "active", new Date("2037-12-31T21:00:00+01:00")).kind).toBe("next");
    expect(campaignState(rule, "active", new Date("2037-12-31T19:00:00+01:00")).kind).toBe("live");
  });

  it("prochaine en heure de Paris après le changement d'heure d'octobre", () => {
    const rule = makeRule({ startDate: "2026-01-01", endDate: null });
    const state = campaignState(rule, "active", new Date("2026-10-25T12:00:00Z"));
    expect(state).toEqual({ kind: "next", at: new Date("2026-10-25T17:00:00Z") });
    expect(formatCampaignState(state)).toBe("Prochaine\u00a0: dim. 25 oct. 18:00");
  });
});

describe("formatCampaignState — année (T09d)", () => {
  const now = new Date("2026-11-25T10:00:00Z");
  it("année affichée quand le prochain passage n'est pas dans l'année en cours (Paris)", () => {
    expect(formatCampaignState({ kind: "next", at: new Date("2027-01-07T09:00:00Z") }, now)).toBe("Prochaine\u00a0: jeu. 7 janv. 2027 10:00");
  });
  it("même année : inchangé", () => {
    expect(formatCampaignState({ kind: "next", at: new Date("2026-12-07T09:00:00Z") }, now)).toBe("Prochaine\u00a0: lun. 7 déc. 10:00");
  });
  it("réveillon : l'année se lit à Paris, pas en UTC", () => {
    // 31/12/2026 23:30 UTC = 1er janvier 2027 00:30 à Paris : année suivante.
    expect(formatCampaignState({ kind: "next", at: new Date("2026-12-31T23:30:00Z") }, now)).toBe("Prochaine\u00a0: ven. 1 janv. 2027 00:30");
    // Maintenant = 31/12/2026 23:30 UTC (déjà 2027 à Paris) : passage du 2 janvier 2027 sans année.
    expect(formatCampaignState({ kind: "next", at: new Date("2027-01-02T09:00:00Z") }, new Date("2026-12-31T23:30:00Z"))).toBe(
      "Prochaine\u00a0: sam. 2 janv. 10:00",
    );
  });
  it("sans « maintenant » : jamais d'année (comportement d'origine)", () => {
    expect(formatCampaignState({ kind: "next", at: new Date("2027-01-07T09:00:00Z") })).toBe("Prochaine\u00a0: jeu. 7 janv. 10:00");
  });
});
