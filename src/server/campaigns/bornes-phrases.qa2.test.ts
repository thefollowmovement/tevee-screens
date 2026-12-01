// T09a QA tour 2 : bornes de dates et de fenêtres, changements d'heure,
// phrase « minuit », erreurs explicites sur une règle non validée.
import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { parisInstant, parisInstants } from "./calendar";
import { describeCampaign } from "./describe";
import {
  campaignState,
  lastOccurrenceEnd,
  occurrences,
  onceInterval,
} from "./occurrences";
import { validateCampaignRule, type CampaignRuleInput } from "./validate";
import { toXiboSchedule } from "./xibo-schedule";
import { CAMPAIGN_MESSAGES as M, MAX_OCCURRENCES } from "./index";

const NOW = new Date("2026-11-25T10:00:00+01:00");
const HOUR = 3_600_000;
const base: CampaignRuleInput = {
  name: "Happy hour",
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
};
const validate = (over: Partial<CampaignRuleInput>, creating = false) =>
  validateCampaignRule({ ...base, ...over }, NOW, { creating });
const errorsOf = (over: Partial<CampaignRuleInput>, creating = false) => {
  const r = validate(over, creating);
  return r.ok ? {} : r.errors;
};

describe("fenêtres extrêmes de `occurrences`", () => {
  it("de la plus petite à la plus grande date JavaScript : MAX_OCCURRENCES créneaux, le premier le 1er décembre 2026", () => {
    const list = occurrences(makeRule({ endDate: null }), new Date(-8.64e15), new Date(8.64e15));
    expect(list).toHaveLength(MAX_OCCURRENCES);
    expect(list[0]!.start).toEqual(new Date("2026-12-01T18:00:00+01:00"));
  });
  it("campagne commençant le 1er janvier 2000 (première date permise), fenêtre ouverte vers le passé", () => {
    const list = occurrences(
      makeRule({ startDate: "2000-01-01", endDate: null }),
      new Date(-8.64e15),
      new Date("2000-01-03T00:00:00+01:00"),
    );
    expect(list.map((o) => o.start)).toEqual([
      new Date("2000-01-01T18:00:00+01:00"),
      new Date("2000-01-02T18:00:00+01:00"),
    ]);
  });
  it("toute la journée le 1er janvier 2000 : le créneau commence à 00:00 de Paris (31/12/1999 23:00 UTC)", () => {
    const [first] = occurrences(
      makeRule({ startDate: "2000-01-01", endDate: "2000-01-01", allDay: true, startTime: null, endTime: null }),
      new Date(-8.64e15),
      new Date(8.64e15),
    );
    expect(first).toEqual({ start: new Date("1999-12-31T23:00:00Z"), end: new Date("2000-01-01T23:00:00Z") });
  });
  it.each([
    ["dates invalides", new Date(NaN), new Date(NaN)],
    ["début invalide", new Date(NaN), new Date("2026-12-31T00:00:00Z")],
    ["fin invalide", new Date("2026-12-01T00:00:00Z"), new Date(NaN)],
    ["fenêtre vide", new Date("2026-12-05T00:00:00Z"), new Date("2026-12-05T00:00:00Z")],
    ["fenêtre à l'envers", new Date("2026-12-10T00:00:00Z"), new Date("2026-12-05T00:00:00Z")],
  ])("%s : aucun créneau, pas d'erreur", (_, from, to) => {
    expect(occurrences(makeRule(), from, to)).toEqual([]);
  });
  it("créneau [début, fin) : une fenêtre qui finit à son début ou commence à sa fin ne le contient pas", () => {
    const rule = makeRule({ endDate: "2026-12-01" });
    const start = new Date("2026-12-01T18:00:00+01:00");
    const end = new Date("2026-12-01T20:00:00+01:00");
    expect(occurrences(rule, new Date(start.getTime() - HOUR), start)).toEqual([]);
    expect(occurrences(rule, end, new Date(end.getTime() + HOUR))).toEqual([]);
    expect(occurrences(rule, new Date(end.getTime() - 1), end)).toHaveLength(1);
  });
  it("« une seule fois » dans une fenêtre extrême : son unique créneau", () => {
    const rule = makeRule({ frequency: "once", endDate: null });
    expect(occurrences(rule, new Date(-8.64e15), new Date(8.64e15))).toHaveLength(1);
  });
});

describe("dernière date permise : 31 décembre 2037", () => {
  it("une seule fois 22:00–24:00 le 31/12/2037 : acceptée, fin le 1er janvier 2038 à 00:00 (avant la limite 32 bits de Xibo)", () => {
    const r = validate({ frequency: "once", startDate: "2037-12-31", endDate: "", startTime: "22:00", endTime: "24:00" }, true);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(onceInterval(r.rule).end).toEqual(new Date("2038-01-01T00:00:00+01:00"));
    expect(toXiboSchedule(r.rule)).toMatchObject({ fromDt: "2037-12-31 22:00:00", toDt: "2038-01-01 00:00:00" });
    expect(new Date("2038-01-01T00:00:00+01:00").getTime() / 1000).toBeLessThan(2 ** 31 - 1);
  });
  it("tous les jours jusqu'au 31/12/2037 jusqu'à 24:00 : dernier créneau fini le 01/01/2038 00:00, fin de répétition 2037-12-31 23:59:59", () => {
    const rule = makeRule({ startDate: "2037-12-01", endDate: "2037-12-31", endTime: "24:00" });
    expect(lastOccurrenceEnd(rule)).toEqual(new Date("2038-01-01T00:00:00+01:00"));
    expect(toXiboSchedule(rule).recurrenceRange).toBe("2037-12-31 23:59:59");
  });
  it("certains jours sans date de fin commençant le jeudi 31/12/2037, lundi coché : premier créneau le lundi 04/01/2038", () => {
    const rule = makeRule({ frequency: "weekdays", weekdays: [1], startDate: "2037-12-31", endDate: null });
    expect(toXiboSchedule(rule).fromDt).toBe("2038-01-04 18:00:00");
  });
  it.each([
    ["date de fin le 01/01/2038", { endDate: "2038-01-01" }, "endDate", M.dateOutOfRange],
    ["date de début le 31/12/1999", { startDate: "1999-12-31" }, "startDate", M.dateOutOfRange],
    ["année sur 2 chiffres tapée « 0026 »", { startDate: "0026-12-01" }, "startDate", M.dateOutOfRange],
    ["année à 5 chiffres", { startDate: "10000-01-01" }, "startDate", M.startDateInvalid],
    ["29 février d'une année non bissextile", { endDate: "2027-02-29" }, "endDate", M.endDateInvalid],
    ["date avec heure", { startDate: "2026-12-01T00:00" }, "startDate", M.startDateInvalid],
    ["chiffres pleine chasse", { startDate: "２０２６-12-01" }, "startDate", M.startDateInvalid],
  ] as const)("%s : refusée", (_, over, field, message) => {
    expect(errorsOf(over as Partial<CampaignRuleInput>)[field]).toBe(message);
  });
  it("29 février 2028 (bissextile) : accepté", () => {
    expect(validate({ startDate: "2028-02-29", endDate: "2028-02-29" }).ok).toBe(true);
  });
});

describe("heures saisies : formats limites", () => {
  it.each([
    ["24:00 en début", { startTime: "24:00" }, "startTime", M.startTimeInvalid],
    ["24:01 en fin", { endTime: "24:01" }, "endTime", M.endTimeInvalid],
    ["secondes non nulles", { startTime: "18:00:30" }, "startTime", M.startTimeInvalid],
    ["« 18h00 »", { startTime: "18h00" }, "startTime", M.startTimeInvalid],
    ["une heure à un chiffre", { startTime: "8:00" }, "startTime", M.startTimeInvalid],
    ["vide en fin", { endTime: "   " }, "endTime", M.endTimeMissing],
  ] as const)("%s : refusé", (_, over, field, message) => {
    expect(errorsOf(over)[field]).toBe(message);
  });
  it("« 24:00:00 » envoyé par un navigateur : lu comme 24:00", () => {
    const r = validate({ startTime: "22:00:00", endTime: "24:00:00" });
    expect(r.ok && [r.rule.startTime, r.rule.endTime]).toEqual(["22:00", "24:00"]);
  });
});

describe("changements d'heure", () => {
  it.each([
    ["début 02:00", { startTime: "02:00", endTime: "04:00" }, "startTime"],
    ["fin 02:59", { startTime: "01:00", endTime: "02:59" }, "endTime"],
  ] as const)("récurrent, %s : refusé (heure absente ou double selon le jour)", (_, over, field) => {
    expect(errorsOf(over)[field]).toBe(M.ambiguousHour);
    expect(errorsOf({ ...over, frequency: "weekdays", weekdays: [7] })[field]).toBe(M.ambiguousHour);
  });
  it("récurrent 01:59–03:00 : accepté", () => {
    expect(validate({ startTime: "01:59", endTime: "03:00" }).ok).toBe(true);
  });
  it("tous les jours 01:00–03:00 : 1 h réelle le 29/03/2026, 3 h le 25/10/2026, 2 h les autres jours", () => {
    const len = (day: string) => {
      const [o] = occurrences(
        makeRule({ startTime: "01:00", endTime: "03:00", startDate: day, endDate: day }),
        new Date(-8.64e15),
        new Date(8.64e15),
      );
      return (o!.end.getTime() - o!.start.getTime()) / HOUR;
    };
    expect([len("2026-03-29"), len("2026-10-25"), len("2026-10-24")]).toEqual([1, 3, 2]);
  });
  it("une seule fois le 29/03/2026 de 02:30 : heure sautée refusée avec la date dans le message", () => {
    expect(errorsOf({ frequency: "once", startDate: "2026-03-29", endDate: "", startTime: "02:30", endTime: "04:00" }).startTime).toMatch(
      /29\/03\/2026 à 02:30 n'existe pas/,
    );
  });
  it("une seule fois le 29/03/2026, fin 02:00 : heure sautée refusée sur l'heure de fin", () => {
    expect(errorsOf({ frequency: "once", startDate: "2026-03-29", endDate: "", startTime: "01:00", endTime: "02:00" }).endTime).toMatch(
      /29\/03\/2026 à 02:00 n'existe pas/,
    );
  });
  it("une seule fois le 25/10/2026 02:30 → 02:15 : refusé (heure répétée = la première, donc fin avant début)", () => {
    expect(errorsOf({ frequency: "once", startDate: "2026-10-25", endDate: "", startTime: "02:30", endTime: "02:15" }).endTime).toBe(
      M.endTimeNotAfterStart,
    );
  });
  it("une seule fois le 25/10/2026 02:30 → 03:00 : accepté, 1 h 30 réelle (02:30 heure d'été → 03:00 heure d'hiver)", () => {
    const r = validate({ frequency: "once", startDate: "2026-10-25", endDate: "", startTime: "02:30", endTime: "03:00" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const o = onceInterval(r.rule);
    expect(o.start).toEqual(new Date("2026-10-25T00:30:00Z"));
    expect((o.end.getTime() - o.start.getTime()) / HOUR).toBe(1.5);
  });
  it("une seule fois sur la nuit du changement d'heure d'octobre, 23:00 → 05:00 : 7 h réelles", () => {
    const r = validate({ frequency: "once", startDate: "2026-10-24", endDate: "2026-10-25", startTime: "23:00", endTime: "05:00" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const o = onceInterval(r.rule);
    expect((o.end.getTime() - o.start.getTime()) / HOUR).toBe(7);
  });
});

describe("création d'une campagne déjà terminée", () => {
  it("une seule fois finissant exactement maintenant : refusée", () => {
    expect(errorsOf({ frequency: "once", startDate: "2026-11-25", endDate: "", startTime: "08:00", endTime: "10:00" }, true).endDate).toBe(
      M.alreadyEnded,
    );
  });
  it("une seule fois finissant une minute après maintenant : acceptée", () => {
    expect(validate({ frequency: "once", startDate: "2026-11-25", endDate: "", startTime: "08:00", endTime: "10:01" }, true).ok).toBe(true);
  });
  it("tous les jours, début dans le passé, sans date de fin : acceptée", () => {
    expect(validate({ startDate: "2020-01-01", endDate: "" }, true).ok).toBe(true);
  });
  it("tous les jours finissant aujourd'hui, créneau de ce soir pas encore passé : acceptée", () => {
    expect(validate({ startDate: "2026-11-01", endDate: "2026-11-25" }, true).ok).toBe(true);
  });
  it("certains jours finissant aujourd'hui (mercredi) avec seulement le mardi coché : refusée (dernier créneau hier)", () => {
    expect(
      errorsOf({ frequency: "weekdays", weekdays: [2], startDate: "2026-11-01", endDate: "2026-11-25" }, true).endDate,
    ).toBe(M.alreadyEnded);
  });
  it("modification (pas création) d'une campagne terminée : acceptée", () => {
    expect(validate({ startDate: "2026-11-01", endDate: "2026-11-10" }, false).ok).toBe(true);
  });
});

describe("phrase « En clair » : minuit", () => {
  it("tous les jours 22:00–24:00", () => {
    expect(describeCampaign(makeRule({ startTime: "22:00", endTime: "24:00" }))).toBe(
      "Tous les jours de 22:00 à minuit, du mardi 1er décembre 2026 au jeudi 31 décembre 2026, à la place du contenu habituel.",
    );
  });
  it("certains jours 22:00–24:00 sans date de fin", () => {
    expect(
      describeCampaign(makeRule({ frequency: "weekdays", weekdays: [5, 6], startDate: "2026-12-04", endDate: null, startTime: "22:00", endTime: "24:00", mode: "rotation" })),
    ).toBe("Le vendredi et le samedi de 22:00 à minuit, à partir du vendredi 4 décembre 2026, sans date de fin, avec le reste du contenu.");
  });
  it("récurrent sur un seul jour 22:00–24:00", () => {
    expect(describeCampaign(makeRule({ endDate: "2026-12-01", startTime: "22:00", endTime: "24:00" }))).toBe(
      "Le mardi 1er décembre 2026 seulement, de 22:00 à minuit, à la place du contenu habituel.",
    );
  });
  it("une seule fois, le même jour 22:00–24:00", () => {
    expect(describeCampaign(makeRule({ frequency: "once", endDate: null, startTime: "22:00", endTime: "24:00" }))).toBe(
      "Une seule fois, le mardi 1er décembre 2026 de 22:00 à minuit, à la place du contenu habituel.",
    );
  });
  it("la phrase ne dit jamais « 24:00 » pour une plage d'un seul jour", () => {
    for (const rule of [
      makeRule({ startTime: "00:00", endTime: "24:00" }),
      makeRule({ frequency: "weekdays", weekdays: [1, 2, 3, 4, 5], startTime: "12:00", endTime: "24:00" }),
      makeRule({ frequency: "once", endDate: "2026-12-01", startTime: "00:00", endTime: "24:00" }),
    ]) {
      expect(describeCampaign(rule)).not.toContain("24:00");
    }
  });
  it("toute la journée : ni « minuit » ni heure", () => {
    expect(describeCampaign(makeRule({ allDay: true, startTime: null, endTime: null }))).toBe(
      "Tous les jours, toute la journée, du mardi 1er décembre 2026 au jeudi 31 décembre 2026, à la place du contenu habituel.",
    );
  });
});

describe("règle non validée : erreur explicite, jamais un résultat faux en silence", () => {
  const explicit = /Règle de campagne invalide/;
  it("jour avant l'an 2000", () => {
    expect(() => parisInstant("1999-12-31", "10:00")).toThrow(explicit);
  });
  it("24:00 sur un jour qui n'existe pas", () => {
    expect(() => parisInstants("2026-02-30", "24:00")).toThrow(explicit);
  });
  it("heure 25:00 dans une campagne répétée", () => {
    expect(() => occurrences(makeRule({ startTime: "25:00" }), new Date("2026-12-01T00:00:00Z"), new Date("2026-12-03T00:00:00Z"))).toThrow(explicit);
  });
  it("mois 13 dans une campagne « une seule fois »", () => {
    expect(() => onceInterval(makeRule({ frequency: "once", startDate: "2026-13-01" }))).toThrow(explicit);
  });
  it("état d'une campagne commençant avant 2000", () => {
    expect(() => campaignState(makeRule({ startDate: "1999-12-30", endDate: null }), "active", NOW)).toThrow(explicit);
  });
  it("certains jours sans jour coché vers Xibo", () => {
    expect(() => toXiboSchedule(makeRule({ frequency: "weekdays", weekdays: [] }))).toThrow(/sans jour coché/);
  });
  it("heure sautée dans une donnée ancienne : 03:00 (premier instant qui existe), pas d'erreur", () => {
    expect(parisInstant("2026-03-29", "02:30")).toEqual(new Date("2026-03-29T01:00:00Z"));
  });
});
