import { describe, expect, it } from "vitest";
import { validateCampaignRule, type CampaignRuleInput } from "./validate";
import { CAMPAIGN_MESSAGES as M } from "./index";

const NOW = new Date("2026-11-25T10:00:00+01:00");

function input(overrides: Partial<CampaignRuleInput> = {}): CampaignRuleInput {
  return {
    name: "Happy hour",
    frequency: "daily",
    weekdays: [],
    allDay: false,
    startTime: "18:00",
    endTime: "20:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    ...overrides,
  };
}

function errorsOf(i: Partial<CampaignRuleInput>, options: { creating?: boolean } = {}, now = NOW) {
  const r = validateCampaignRule(input(i), now, options);
  if (r.ok) throw new Error("validation inattendue");
  return r.errors;
}

function ruleOf(i: Partial<CampaignRuleInput>, options: { creating?: boolean } = {}, now = NOW) {
  const r = validateCampaignRule(input(i), now, options);
  if (!r.ok) throw new Error(`refus inattendu : ${JSON.stringify(r.errors)}`);
  return r.rule;
}

describe("validateCampaignRule — nom, mode, fréquence, listes", () => {
  it("accepte une campagne quotidienne valide et la normalise", () => {
    expect(ruleOf({ name: "  Happy hour  " })).toEqual({
      name: "Happy hour",
      frequency: "daily",
      weekdays: [],
      allDay: false,
      startTime: "18:00",
      endTime: "20:00",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
      mode: "replace",
    });
  });

  it("nom : obligatoire, 80 caractères au plus, sans caractère de contrôle", () => {
    expect(errorsOf({ name: "   " }).name).toBe(M.nameMissing);
    expect(errorsOf({ name: "a".repeat(81) }).name).toBe(M.nameTooLong);
    expect(ruleOf({ name: "é".repeat(80) }).name).toHaveLength(80);
    expect(errorsOf({ name: "Promo\nNoël" }).name).toBe(M.nameInvalid);
    expect(errorsOf({ name: "Promo\u0000" }).name).toBe(M.nameInvalid);
  });

  it("fréquence et mode inconnus refusés", () => {
    expect(errorsOf({ frequency: "monthly" }).frequency).toBe(M.frequency);
    expect(errorsOf({ mode: "priority" }).mode).toBe(M.mode);
  });

  it("au moins un design et un écran si les listes sont passées", () => {
    const e = errorsOf({ mediaIds: [], screenIds: [] });
    expect(e.mediaIds).toBe(M.mediaMissing);
    expect(e.screenIds).toBe(M.screensMissing);
    expect(ruleOf({ mediaIds: ["m1"], screenIds: ["s1"] }).name).toBe("Happy hour");
  });

  it("toute la journée : heures ignorées et mises à null", () => {
    const rule = ruleOf({ allDay: true, startTime: "", endTime: "" });
    expect(rule.startTime).toBeNull();
    expect(rule.endTime).toBeNull();
  });

  it("aucun message ne contient de jargon technique", () => {
    for (const message of Object.values(M)) {
      expect(message).not.toMatch(/xibo|layout|événement|priorit|daypart|widget|http/i);
    }
  });
});

describe("validateCampaignRule — dates", () => {
  it("dates obligatoires, existantes, entre 2000 et 2037", () => {
    expect(errorsOf({ startDate: "" }).startDate).toBe(M.startDateMissing);
    expect(errorsOf({ startDate: "2026-02-30" }).startDate).toBe(M.startDateInvalid);
    expect(errorsOf({ startDate: "1999-12-31" }).startDate).toBe(M.dateOutOfRange);
    expect(errorsOf({ endDate: "2038-01-01" }).endDate).toBe(M.dateOutOfRange);
    expect(errorsOf({ endDate: "31/12/2026" }).endDate).toBe(M.endDateInvalid);
    expect(ruleOf({ startDate: "2037-12-01", endDate: "2037-12-31" }).endDate).toBe("2037-12-31");
  });

  it("récurrent : date de fin facultative, sinon pas avant le début", () => {
    expect(ruleOf({ endDate: "" }).endDate).toBeNull();
    expect(ruleOf({ endDate: null }).endDate).toBeNull();
    expect(ruleOf({ endDate: "2026-12-01" }).endDate).toBe("2026-12-01");
    expect(errorsOf({ endDate: "2026-11-30" }).endDate).toBe(M.endDateBeforeStart);
  });
});

describe("validateCampaignRule — tous les jours / certains jours", () => {
  it("plage horaire : fin après début ; traverser minuit refusé ; 24:00 accepté", () => {
    expect(errorsOf({ startTime: "22:00", endTime: "02:00" }).endTime).toBe(M.crossesMidnight);
    expect(errorsOf({ startTime: "22:00", endTime: "01:00" }).endTime).toBe(M.crossesMidnight);
    expect(errorsOf({ startTime: "18:00", endTime: "18:00" }).endTime).toBe(M.endTimeNotAfterStart);
    expect(ruleOf({ startTime: "22:00", endTime: "24:00" }).endTime).toBe("24:00");
    expect(ruleOf({ startTime: "00:00", endTime: "06:00" }).startTime).toBe("00:00");
    expect(errorsOf({ startTime: "24:00", endTime: "24:00" }).startTime).toBe(M.startTimeInvalid);
  });

  it("heures manquantes ou mal formées", () => {
    expect(errorsOf({ startTime: "" }).startTime).toBe(M.startTimeMissing);
    expect(errorsOf({ endTime: undefined }).endTime).toBe(M.endTimeMissing);
    expect(errorsOf({ startTime: "8h" }).startTime).toBe(M.startTimeInvalid);
    expect(errorsOf({ endTime: "20:60" }).endTime).toBe(M.endTimeInvalid);
    // Secondes « :00 » envoyées par certains navigateurs.
    expect(ruleOf({ startTime: "18:00:00", endTime: "20:00:00" })).toMatchObject({ startTime: "18:00", endTime: "20:00" });
  });

  it("changement d'heure : 02:00–02:59 refusé en début et en fin", () => {
    for (const frequency of ["daily", "weekdays"] as const) {
      const days = { weekdays: [7] };
      expect(errorsOf({ frequency, ...days, startTime: "02:30", endTime: "04:00" }).startTime).toBe(M.ambiguousHour);
      expect(errorsOf({ frequency, ...days, startTime: "02:00", endTime: "04:00" }).startTime).toBe(M.ambiguousHour);
      expect(errorsOf({ frequency, ...days, startTime: "01:00", endTime: "02:59" }).endTime).toBe(M.ambiguousHour);
      expect(errorsOf({ frequency, ...days, startTime: "01:00", endTime: "02:00" }).endTime).toBe(M.ambiguousHour);
      expect(ruleOf({ frequency, ...days, startTime: "01:59", endTime: "03:00" })).toMatchObject({ startTime: "01:59" });
    }
  });

  it("certains jours : au moins un jour, jours triés sans doublon", () => {
    expect(errorsOf({ frequency: "weekdays", weekdays: [] }).weekdays).toBe(M.weekdaysMissing);
    expect(errorsOf({ frequency: "weekdays", weekdays: [0] }).weekdays).toBe(M.weekdaysInvalid);
    expect(errorsOf({ frequency: "weekdays", weekdays: [8] }).weekdays).toBe(M.weekdaysInvalid);
    expect(ruleOf({ frequency: "weekdays", weekdays: [7, "3", 1, 3] }).weekdays).toEqual([1, 3, 7]);
    // Tous les jours : les cases ne comptent pas.
    expect(ruleOf({ frequency: "daily", weekdays: [1, 2] }).weekdays).toEqual([]);
  });

  it("certains jours : refus si aucun jour coché ne tombe dans la période", () => {
    // Du mardi 1er au dimanche 6 décembre 2026 : pas de lundi.
    expect(errorsOf({ frequency: "weekdays", weekdays: [1], endDate: "2026-12-06" }).weekdays).toBe(M.noDayInRange);
    expect(ruleOf({ frequency: "weekdays", weekdays: [1], endDate: "2026-12-07" }).weekdays).toEqual([1]);
    expect(errorsOf({ frequency: "weekdays", weekdays: [6], endDate: "2026-12-01" }).weekdays).toBe(M.noDayInRange);
    expect(ruleOf({ frequency: "weekdays", weekdays: [2], endDate: "2026-12-01" }).weekdays).toEqual([2]);
  });
});

describe("validateCampaignRule — une seule fois", () => {
  const once = { frequency: "once", endDate: "" } as const;

  it("date de fin vide = même jour ; fin strictement après début", () => {
    expect(ruleOf({ ...once, startTime: "10:00", endTime: "12:00" }).endDate).toBe("2026-12-01");
    expect(errorsOf({ ...once, startTime: "12:00", endTime: "10:00" }).endTime).toBe(M.endTimeNotAfterStart);
    expect(errorsOf({ ...once, startTime: "12:00", endTime: "12:00" }).endTime).toBe(M.endTimeNotAfterStart);
    expect(errorsOf({ ...once, endDate: "2026-11-30" }).endDate).toBe(M.endDateBeforeStart);
  });

  it("sur plusieurs jours, la nuit est permise", () => {
    expect(ruleOf({ ...once, endDate: "2026-12-02", startTime: "22:00", endTime: "02:00" })).toMatchObject({
      endDate: "2026-12-02",
      startTime: "22:00",
      endTime: "02:00",
    });
  });

  it("toute la journée sur un ou plusieurs jours", () => {
    expect(ruleOf({ ...once, allDay: true }).endDate).toBe("2026-12-01");
    expect(ruleOf({ ...once, allDay: true, endDate: "2026-12-03" }).endDate).toBe("2026-12-03");
  });

  it("28/03/2027 à 02:30 (heure sautée) refusé avec un message clair", () => {
    const e = errorsOf({ ...once, startDate: "2027-03-28", startTime: "02:30", endTime: "05:00" });
    expect(e.startTime).toContain("28/03/2027 à 02:30 n'existe pas à Paris");
    expect(e.startTime).toContain("choisissez 03:00 ou plus tard");
    const e2 = errorsOf({ ...once, startDate: "2027-03-28", startTime: "01:00", endTime: "02:15" });
    expect(e2.endTime).toContain("28/03/2027 à 02:15 n'existe pas");
  });

  it("25/10/2026 à 02:30 (heure répétée) accepté : c'est la première (heure d'été)", () => {
    const rule = ruleOf({ ...once, startDate: "2026-10-25", startTime: "02:30", endTime: "02:45" }, {}, NOW);
    expect(rule).toMatchObject({ startTime: "02:30", endTime: "02:45", endDate: "2026-10-25" });
    // Les deux heures sont lues comme la première (heure d'été) : 02:10 est avant 02:30.
    expect(errorsOf({ ...once, startDate: "2026-10-25", startTime: "02:30", endTime: "02:10" }).endTime).toBe(
      M.endTimeNotAfterStart,
    );
  });
});

describe("validateCampaignRule — création d'une campagne déjà terminée", () => {
  it("refusée à la création, acceptée en modification", () => {
    const past = { frequency: "once", startDate: "2026-11-20", endDate: "", startTime: "10:00", endTime: "12:00" } as const;
    expect(errorsOf(past, { creating: true }).endDate).toBe(M.alreadyEnded);
    expect(ruleOf(past).startDate).toBe("2026-11-20");
  });

  it("borne exacte : finie à l'instant même = terminée", () => {
    const once = { frequency: "once", startDate: "2026-11-25", endDate: "", startTime: "08:00", endTime: "10:00" } as const;
    expect(errorsOf(once, { creating: true }).endDate).toBe(M.alreadyEnded);
    expect(ruleOf(once, { creating: true }, new Date(NOW.getTime() - 1)).endTime).toBe("10:00");
  });

  it("récurrente : terminée si le dernier créneau est passé ; jamais sans date de fin", () => {
    expect(errorsOf({ startDate: "2026-11-01", endDate: "2026-11-24" }, { creating: true }).endDate).toBe(M.alreadyEnded);
    // Le 25/11 de 18:00 à 20:00 est encore à venir.
    expect(ruleOf({ startDate: "2026-11-01", endDate: "2026-11-25" }, { creating: true }).endDate).toBe("2026-11-25");
    expect(ruleOf({ startDate: "2026-01-01", endDate: "" }, { creating: true }).endDate).toBeNull();
    // Certains jours : le dernier jour coché compte, pas la date de fin.
    // Lundi 23/11 coché seulement, fin le mercredi 25/11 → dernier créneau le 23/11.
    expect(
      errorsOf({ frequency: "weekdays", weekdays: [1], startDate: "2026-11-16", endDate: "2026-11-25" }, { creating: true })
        .endDate,
    ).toBe(M.alreadyEnded);
  });
});
