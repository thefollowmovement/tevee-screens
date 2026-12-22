// T09a QA : cas limites des créneaux réels et de l'état d'une campagne.
import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { campaignState, formatCampaignState, lastOccurrenceEnd, occurrences } from "./occurrences";
import { MAX_OCCURRENCES } from "./rule";

const iso = (list: { start: Date; end: Date }[]) => list.map((o) => [o.start.toISOString(), o.end.toISOString()]);
const HOUR = 3_600_000;
const at = (s: string) => new Date(s);

describe("QA occurrences — fenêtre", () => {
  const rule = makeRule(); // tous les jours 18:00–20:00, décembre 2026 (heure d'hiver, UTC+1)

  it("from > to, from == to, dates invalides : aucun créneau, sans exception", () => {
    const a = at("2026-12-05T00:00:00Z");
    const b = at("2026-12-10T00:00:00Z");
    expect(occurrences(rule, b, a)).toEqual([]);
    expect(occurrences(rule, a, a)).toEqual([]);
    expect(occurrences(rule, new Date(NaN), b)).toEqual([]);
    expect(occurrences(rule, a, new Date(NaN))).toEqual([]);
  });

  it("un créneau déjà commencé à `from` est renvoyé en entier (début réel, pas `from`)", () => {
    expect(iso(occurrences(rule, at("2026-12-05T18:30:00Z"), at("2026-12-05T18:31:00Z")))).toEqual([
      ["2026-12-05T17:00:00.000Z", "2026-12-05T19:00:00.000Z"],
    ]);
  });

  it("fenêtre qui finit exactement au début d'un créneau : exclu ; qui commence exactement à sa fin : exclu", () => {
    expect(occurrences(rule, at("2026-12-05T10:00:00Z"), at("2026-12-05T17:00:00Z"))).toEqual([]);
    expect(occurrences(rule, at("2026-12-05T19:00:00Z"), at("2026-12-06T17:00:00Z"))).toEqual([]);
    expect(occurrences(rule, at("2026-12-05T18:59:59.999Z"), at("2026-12-05T19:00:00Z"))).toHaveLength(1);
  });

  it("fenêtre bien avant le début ou bien après la fin de la campagne : vide", () => {
    expect(occurrences(rule, at("2020-01-01T00:00:00Z"), at("2026-12-01T17:00:00Z"))).toEqual([]);
    expect(occurrences(rule, at("2027-01-01T00:00:00Z"), at("2030-01-01T00:00:00Z"))).toEqual([]);
  });

  it("fenêtre qui couvre toute la campagne : exactement 31 créneaux, triés, sans chevauchement", () => {
    const list = occurrences(rule, at("2000-01-01T00:00:00Z"), at("2037-12-31T00:00:00Z"));
    expect(list).toHaveLength(31);
    for (let i = 1; i < list.length; i++) expect(list[i]!.start.getTime()).toBeGreaterThanOrEqual(list[i - 1]!.end.getTime());
  });

  it("borne 2000 atteinte avec un seul jour coché par semaine (≈ 38 ans), sans boucle infinie", () => {
    const sundays = makeRule({ frequency: "weekdays", weekdays: [7], startDate: "2026-01-01", endDate: null });
    const t0 = Date.now();
    const list = occurrences(sundays, at("2026-01-01T00:00:00Z"), at("9999-12-31T00:00:00Z"));
    expect(list).toHaveLength(MAX_OCCURRENCES);
    expect(Date.now() - t0).toBeLessThan(5_000);
    // Le dernier est bien le 2000e dimanche : 4 janvier 2026 + 1999 semaines.
    expect(list.at(-1)!.start.toISOString().slice(0, 10)).toBe(
      new Date(Date.UTC(2026, 0, 4) + 1999 * 7 * 86_400_000).toISOString().slice(0, 10),
    );
  });

  it("une seule fois : chevauche la fenêtre par un bout ou l'englobe", () => {
    const onceRule = makeRule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-06", startTime: "22:00", endTime: "06:00" });
    const expected = [["2026-12-04T21:00:00.000Z", "2026-12-06T05:00:00.000Z"]];
    expect(iso(occurrences(onceRule, at("2026-12-05T00:00:00Z"), at("2026-12-05T01:00:00Z")))).toEqual(expected);
    expect(iso(occurrences(onceRule, at("2026-12-06T04:59:00Z"), at("2027-01-01T00:00:00Z")))).toEqual(expected);
    expect(occurrences(onceRule, at("2026-12-06T05:00:00Z"), at("2027-01-01T00:00:00Z"))).toEqual([]);
  });
});

describe("QA occurrences — calendrier", () => {
  it("année bissextile : 28/02 → 01/03/2028 = 3 créneaux, dont le 29/02", () => {
    const rule = makeRule({ startDate: "2028-02-28", endDate: "2028-03-01" });
    const days = occurrences(rule, at("2028-01-01T00:00:00Z"), at("2028-04-01T00:00:00Z")).map((o) =>
      o.start.toISOString().slice(0, 10),
    );
    expect(days).toEqual(["2028-02-28", "2028-02-29", "2028-03-01"]);
  });

  it("toute la journée le 01/01/2000 et le 31/12/2037 (bornes du formulaire)", () => {
    const first = makeRule({ frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2000-01-01", endDate: "2000-01-01" });
    expect(iso(occurrences(first, at("1999-12-01T00:00:00Z"), at("2000-02-01T00:00:00Z")))).toEqual([
      ["1999-12-31T23:00:00.000Z", "2000-01-01T23:00:00.000Z"],
    ]);
    const last = makeRule({ frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2037-12-31", endDate: "2037-12-31" });
    expect(iso(occurrences(last, at("2037-12-01T00:00:00Z"), at("2038-01-02T00:00:00Z")))).toEqual([
      ["2037-12-30T23:00:00.000Z", "2037-12-31T23:00:00.000Z"],
    ]);
  });

  it("passage à la nouvelle année : 31/12 et 01/01 tous deux présents, 24:00 du 31 = 00:00 du 1er", () => {
    const rule = makeRule({ startDate: "2026-12-30", endDate: "2027-01-02", startTime: "22:00", endTime: "24:00" });
    expect(iso(occurrences(rule, at("2026-12-31T00:00:00Z"), at("2027-01-02T00:00:00Z")))).toEqual([
      ["2026-12-31T21:00:00.000Z", "2026-12-31T23:00:00.000Z"],
      ["2027-01-01T21:00:00.000Z", "2027-01-01T23:00:00.000Z"],
    ]);
  });

  it("certains jours : début un jour non coché → premier créneau au premier jour coché suivant", () => {
    // 2026-12-01 = mardi ; samedi coché → 05/12.
    const rule = makeRule({ frequency: "weekdays", weekdays: [6], startDate: "2026-12-01", endDate: null });
    const [first] = occurrences(rule, at("2026-11-01T00:00:00Z"), at("2026-12-31T00:00:00Z"));
    expect(first!.start.toISOString()).toBe("2026-12-05T17:00:00.000Z");
  });

  it("certains jours : chaque créneau tombe un jour coché (heure de Paris), sur une année entière", () => {
    const rule = makeRule({ frequency: "weekdays", weekdays: [1, 3, 7], startDate: "2026-01-01", endDate: "2026-12-31", startTime: "00:00", endTime: "01:00" });
    const fmt = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Paris", weekday: "short", hour: "2-digit", hourCycle: "h23" });
    const list = occurrences(rule, at("2025-12-01T00:00:00Z"), at("2027-02-01T00:00:00Z"));
    expect(list).toHaveLength(52 * 3); // 2026 : 52 lundis, 52 mercredis, 52 dimanches (53 jeudis, non cochés)
    for (const o of list) {
      const p = Object.fromEntries(fmt.formatToParts(o.start).map((x) => [x.type, x.value]));
      expect(["Mon", "Wed", "Sun"]).toContain(p.weekday);
      expect(p.hour).toBe("00");
    }
  });
});

describe("QA occurrences — changements d'heure", () => {
  it("tous les jours 01:00 → 04:00 : 2 h réelles le 28/03/2027, 4 h le 31/10/2027, 3 h sinon", () => {
    const rule = makeRule({ startDate: "2027-01-01", endDate: "2027-12-31", startTime: "01:00", endTime: "04:00" });
    const len = (day: string) => {
      const list = occurrences(rule, new Date(at(`${day}T00:00:00Z`).getTime() - 3 * HOUR), at(`${day}T06:00:00Z`));
      expect(list).toHaveLength(1);
      const o = list[0];
      return (o!.end.getTime() - o!.start.getTime()) / HOUR;
    };
    expect(len("2027-03-27")).toBe(3);
    expect(len("2027-03-28")).toBe(2);
    expect(len("2027-10-31")).toBe(4);
    expect(len("2027-11-01")).toBe(3);
  });

  it("une seule fois à travers la nuit de mars (sam. 22:00 → dim. 06:00) : 7 h réelles ; en octobre : 9 h", () => {
    const march = makeRule({ frequency: "once", startDate: "2027-03-27", endDate: "2027-03-28", startTime: "22:00", endTime: "06:00" });
    const [m] = occurrences(march, at("2027-03-01T00:00:00Z"), at("2027-04-01T00:00:00Z"));
    expect((m!.end.getTime() - m!.start.getTime()) / HOUR).toBe(7);
    const october = makeRule({ frequency: "once", startDate: "2027-10-30", endDate: "2027-10-31", startTime: "22:00", endTime: "06:00" });
    const [o] = occurrences(october, at("2027-10-01T00:00:00Z"), at("2027-11-01T00:00:00Z"));
    expect((o!.end.getTime() - o!.start.getTime()) / HOUR).toBe(9);
  });

  it("toute la journée sur la semaine du changement de mars : créneaux contigus, sans trou ni chevauchement", () => {
    const rule = makeRule({ allDay: true, startTime: null, endTime: null, startDate: "2027-03-25", endDate: "2027-03-31" });
    const list = occurrences(rule, at("2027-03-01T00:00:00Z"), at("2027-04-30T00:00:00Z"));
    expect(list).toHaveLength(7);
    for (let i = 1; i < list.length; i++) expect(list[i]!.start.getTime()).toBe(list[i - 1]!.end.getTime());
    const total = (list.at(-1)!.end.getTime() - list[0]!.start.getTime()) / HOUR;
    expect(total).toBe(7 * 24 - 1);
  });

  it("fenêtre [from, to) qui commence pendant l'heure répétée d'octobre (2e 02:30) : créneau du jour trouvé", () => {
    const rule = makeRule({ allDay: true, startTime: null, endTime: null, startDate: "2027-10-31", endDate: "2027-10-31" });
    // 2e 02:30 = 01:30Z
    expect(iso(occurrences(rule, at("2027-10-31T01:30:00Z"), at("2027-10-31T01:31:00Z")))).toEqual([
      ["2027-10-30T22:00:00.000Z", "2027-10-31T23:00:00.000Z"],
    ]);
  });
});

describe("QA campaignState — instants exacts", () => {
  const rule = makeRule(); // 18:00–20:00 Paris = 17:00–19:00Z en décembre

  it("une milliseconde avant le début : prochaine ; au début : en diffusion ; à la fin : prochaine (lendemain)", () => {
    expect(campaignState(rule, "active", at("2026-12-05T16:59:59.999Z"))).toEqual({ kind: "next", at: at("2026-12-05T17:00:00Z") });
    expect(campaignState(rule, "active", at("2026-12-05T17:00:00Z"))).toEqual({ kind: "live", until: at("2026-12-05T19:00:00Z") });
    expect(campaignState(rule, "active", at("2026-12-05T19:00:00Z"))).toEqual({ kind: "next", at: at("2026-12-06T17:00:00Z") });
  });

  it("à la fin du tout dernier créneau : terminée ; une milliseconde avant : en diffusion", () => {
    expect(campaignState(rule, "active", at("2026-12-31T18:59:59.999Z")).kind).toBe("live");
    expect(campaignState(rule, "active", at("2026-12-31T19:00:00Z"))).toEqual({ kind: "ended" });
    expect(lastOccurrenceEnd(rule)).toEqual(at("2026-12-31T19:00:00Z"));
  });

  it("des années avant le début : prochaine = premier créneau, pas « terminée »", () => {
    const far = makeRule({ startDate: "2037-06-01", endDate: "2037-06-30" });
    expect(campaignState(far, "active", at("2026-11-25T10:00:00Z"))).toEqual({ kind: "next", at: at("2037-06-01T16:00:00Z") });
  });

  it("certains jours, début un jour non coché et sans fin : prochaine au premier jour coché", () => {
    const sat = makeRule({ frequency: "weekdays", weekdays: [6], startDate: "2026-12-01", endDate: null });
    expect(formatCampaignState(campaignState(sat, "active", at("2026-11-25T10:00:00Z")))).toBe("Prochaine\u00a0: sam. 5 déc. 18:00");
  });

  it("toute la journée deux jours de suite (une seule fois) : en diffusion jusqu'à la fin du 2e jour", () => {
    const twoDays = makeRule({ frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2026-12-05", endDate: "2026-12-06" });
    expect(campaignState(twoDays, "active", at("2026-12-05T23:30:00Z"))).toEqual({ kind: "live", until: at("2026-12-06T23:00:00Z") });
  });

  it("le jour du passage à l'heure d'été, prochaine à 18:00 de Paris (16:00Z)", () => {
    const daily = makeRule({ startDate: "2027-03-01", endDate: null });
    const state = campaignState(daily, "active", at("2027-03-28T10:00:00Z"));
    expect(state).toEqual({ kind: "next", at: at("2027-03-28T16:00:00Z") });
    expect(formatCampaignState(state)).toBe("Prochaine\u00a0: dim. 28 mars 18:00");
  });

  it("en pause même terminée ou jamais commencée", () => {
    expect(campaignState(rule, "paused", at("2030-01-01T00:00:00Z"))).toEqual({ kind: "paused" });
    expect(campaignState(rule, "paused", at("2020-01-01T00:00:00Z"))).toEqual({ kind: "paused" });
  });

  it("formatCampaignState : minuit écrit 00:00 (pas 24:00), mois de mai sans point", () => {
    expect(formatCampaignState({ kind: "next", at: at("2027-05-02T22:00:00Z") })).toBe("Prochaine\u00a0: lun. 3 mai 00:00");
  });
});

describe("QA indépendance du fuseau de la machine", () => {
  // Décalage local attendu le 01/01/2026 (minutes, convention getTimezoneOffset) : prouve que le fuseau a bien changé.
  const zones: [string, number][] = [
    ["America/New_York", 300],
    ["Pacific/Kiritimati", -840],
    ["Pacific/Pago_Pago", 660],
    ["UTC", 0],
    ["Asia/Kolkata", -330],
  ];

  function inZone<T>(tz: string, fn: () => T): T {
    const before = process.env.TZ;
    process.env.TZ = tz;
    try {
      return fn();
    } finally {
      process.env.TZ = before;
    }
  }

  it.each(zones)("TZ=%s : mêmes créneaux, même état, même texte qu'en heure de Paris", (tz, offset) => {
    const rules = [
      makeRule({ startDate: "2027-03-26", endDate: "2027-04-02" }),
      makeRule({ frequency: "weekdays", weekdays: [7], startDate: "2026-10-01", endDate: null, allDay: true, startTime: null, endTime: null }),
      makeRule({ frequency: "once", startDate: "2026-10-24", endDate: "2026-10-25", startTime: "23:00", endTime: "02:30" }),
    ];
    const from = at("2026-10-01T00:00:00Z");
    const to = at("2027-04-30T00:00:00Z");
    const now = at("2026-10-25T00:30:00Z");
    const compute = () =>
      rules.map((r) => ({
        occ: iso(occurrences(r, from, to)),
        state: formatCampaignState(campaignState(r, "active", now)),
        last: lastOccurrenceEnd(r)?.toISOString() ?? null,
      }));
    const paris = compute();
    expect(new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset()).toBe(-60);
    expect(inZone(tz, () => new Date(Date.UTC(2026, 0, 1)).getTimezoneOffset())).toBe(offset);
    expect(inZone(tz, compute)).toEqual(paris);
  });
});
