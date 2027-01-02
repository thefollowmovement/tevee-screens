// T09a QA : cas limites de la validation du formulaire de campagne.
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

function check(i: Partial<CampaignRuleInput>, options: { creating?: boolean } = {}, now = NOW) {
  return validateCampaignRule(input(i), now, options);
}

function errorsOf(i: Partial<CampaignRuleInput>, options: { creating?: boolean } = {}, now = NOW) {
  const r = check(i, options, now);
  if (r.ok) throw new Error(`validation inattendue : ${JSON.stringify(r.rule)}`);
  return r.errors;
}

function ruleOf(i: Partial<CampaignRuleInput>, options: { creating?: boolean } = {}, now = NOW) {
  const r = check(i, options, now);
  if (!r.ok) throw new Error(`refus inattendu : ${JSON.stringify(r.errors)}`);
  return r.rule;
}

const once = (i: Partial<CampaignRuleInput>) => ({ frequency: "once", endDate: "", ...i });

describe("QA nom", () => {
  it("espaces seuls (normaux, insécables, tabulation, pleine chasse) = nom manquant", () => {
    for (const name of [" ", "  ", "\t", "　", "   ", ""]) {
      expect(errorsOf({ name }).name, JSON.stringify(name)).toBe(M.nameMissing);
    }
  });

  it("80 caractères visibles acceptés, 81 refusés (lettres accentuées, hors plan de base, idéogrammes)", () => {
    // T09e : emojis refusés, idéogramme hors plan de base à la place.
    expect(ruleOf({ name: "\u{20000}".repeat(80) }).name).toBe("\u{20000}".repeat(80));
    expect(errorsOf({ name: "\u{20000}".repeat(81) }).name).toBe(M.nameTooLong);
    expect(ruleOf({ name: "à".repeat(80) }).name).toBe("à".repeat(80));
    expect(ruleOf({ name: "店".repeat(80) }).name).toBe("店".repeat(80));
    expect(errorsOf({ name: "店".repeat(81) }).name).toBe(M.nameTooLong);
  });

  it("espaces autour retirés avant de compter les 80 caractères", () => {
    expect(ruleOf({ name: `   ${"a".repeat(80)}   ` }).name).toBe("a".repeat(80));
  });

  it("caractères de contrôle C0, DEL et C1 refusés, même au milieu ou en fin", () => {
    for (const c of ["\u0001", "\u0007", "\u001b", "\u007f", "\u0085", "\u009f", "\r", "\t"]) {
      expect(errorsOf({ name: `Promo${c}Noël` }).name, JSON.stringify(c)).toBe(M.nameInvalid);
    }
  });

  it("nom ordinaire avec apostrophes, guillemets et symboles accepté tel quel ; avec un emoji refusé (T09e)", () => {
    const name = "Soldes d'hiver « -50 % » & co ©";
    expect(ruleOf({ name }).name).toBe(name);
    expect(errorsOf({ name: "Soldes d'hiver « -50 % » & co 🎄" }).name).toBe(M.nameEmoji);
  });

  it("nom absent du formulaire (undefined) : nom manquant, sans exception", () => {
    const r = validateCampaignRule({ ...input(), name: undefined as unknown as string }, NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.name).toBe(M.nameMissing);
  });
});

describe("QA fréquence et mode", () => {
  it("casse et espaces non tolérés : « Daily », « once  », chaîne vide refusés", () => {
    for (const frequency of ["Daily", "once ", "", "weekly"]) {
      expect(errorsOf({ frequency }).frequency, frequency).toBe(M.frequency);
    }
    for (const mode of ["Replace", "", "rotation "]) {
      expect(errorsOf({ mode }).mode, mode).toBe(M.mode);
    }
  });

  it("plusieurs erreurs renvoyées ensemble (un message par champ)", () => {
    const errors = errorsOf({ name: "", frequency: "x", mode: "y", startDate: "", startTime: "", endTime: "" });
    expect(Object.keys(errors).sort()).toEqual(["endTime", "frequency", "mode", "name", "startDate", "startTime"]);
  });

  it("listes de designs / écrans absentes : non contrôlées ; vides : refusées", () => {
    expect(check({}).ok).toBe(true);
    expect(errorsOf({ mediaIds: [], screenIds: [] })).toEqual({ mediaIds: M.mediaMissing, screenIds: M.screensMissing });
    expect(check({ mediaIds: ["m1"], screenIds: ["s1"] }).ok).toBe(true);
  });
});

describe("QA heures mal formées", () => {
  it.each([
    ["9:00"],
    ["09:0"],
    ["24:01"],
    ["23:60"],
    ["25:00"],
    ["18h00"],
    ["18:00:30"],
    ["18:00:00:00"],
    ["-1:00"],
    ["١٨:٠٠"], // chiffres arabes
    ["１８:００"], // chiffres pleine chasse
  ])("« %s » refusé en début et en fin", (value) => {
    const errors = errorsOf({ startTime: value, endTime: value });
    expect(errors.startTime).toBe(M.startTimeInvalid);
    expect(errors.endTime).toBe(M.endTimeInvalid);
  });

  it("« 24:00 » refusé en début, accepté en fin ; « 24:00:00 » accepté en fin", () => {
    expect(errorsOf({ startTime: "24:00", endTime: "24:00" }).startTime).toBe(M.startTimeInvalid);
    expect(ruleOf({ startTime: "22:00", endTime: "24:00:00" }).endTime).toBe("24:00");
  });

  it("secondes « :00 » et espaces autour tolérés, normalisés en « HH:MM »", () => {
    const rule = ruleOf({ startTime: " 18:00:00 ", endTime: "20:00:00" });
    expect([rule.startTime, rule.endTime]).toEqual(["18:00", "20:00"]);
  });

  it("heures null ou absentes (pas toute la journée) : messages « manquante »", () => {
    expect(errorsOf({ startTime: null, endTime: undefined })).toMatchObject({
      startTime: M.startTimeMissing,
      endTime: M.endTimeMissing,
    });
  });

  it("toute la journée : heures mal formées ignorées", () => {
    const rule = ruleOf({ allDay: true, startTime: "n'importe quoi", endTime: "99:99" });
    expect([rule.startTime, rule.endTime]).toEqual([null, null]);
  });
});

describe("QA dates", () => {
  it("29/02 : accepté en 2028 et 2000 (bissextiles), refusé en 2027", () => {
    expect(ruleOf({ startDate: "2028-02-29", endDate: "2028-02-29" }).startDate).toBe("2028-02-29");
    expect(errorsOf({ startDate: "2027-02-29" }).startDate).toBe(M.startDateInvalid);
    expect(errorsOf({ endDate: "2027-02-29" }).endDate).toBe(M.endDateInvalid);
    expect(ruleOf({ startDate: "2000-02-29", endDate: "2000-02-29" }, {}, new Date("1999-01-01")).startDate).toBe(
      "2000-02-29",
    );
  });

  it("bornes : 01/01/2000 et 31/12/2037 acceptés, 31/12/1999 et 01/01/2038 refusés", () => {
    const early = new Date("1999-06-01T00:00:00Z");
    expect(ruleOf({ startDate: "2000-01-01", endDate: "2000-01-01" }, { creating: true }, early).startDate).toBe(
      "2000-01-01",
    );
    expect(ruleOf({ startDate: "2037-12-31", endDate: "2037-12-31" }).endDate).toBe("2037-12-31");
    expect(errorsOf({ startDate: "1999-12-31" }).startDate).toBe(M.dateOutOfRange);
    expect(errorsOf({ endDate: "2038-01-01" }).endDate).toBe(M.dateOutOfRange);
  });

  it("une seule fois, toute la journée le 31/12/2037 accepté (fin réelle 01/01/2038 00:00)", () => {
    expect(ruleOf(once({ allDay: true, startDate: "2037-12-31" })).endDate).toBe("2037-12-31");
    expect(ruleOf(once({ startDate: "2037-12-31", startTime: "23:00", endTime: "24:00" })).endTime).toBe("24:00");
  });

  it.each([
    ["2026-1-05"],
    ["2026-13-01"],
    ["2026-12-00"],
    ["2026-11-31"],
    ["26-12-01"],
    ["01/12/2026"],
    ["2026-12-01T18:00"],
    ["２０２６-12-01"],
  ])("date « %s » refusée", (value) => {
    expect(errorsOf({ startDate: value }).startDate).toBe(M.startDateInvalid);
    expect(errorsOf({ endDate: value }).endDate).toBe(M.endDateInvalid);
  });

  it("espaces autour d'une date tolérés ; date de fin faite d'espaces = sans fin", () => {
    const rule = ruleOf({ startDate: " 2026-12-01 ", endDate: "   " });
    expect([rule.startDate, rule.endDate]).toEqual(["2026-12-01", null]);
  });

  it("date de fin invalide ET date de début invalide : deux messages, sans comparaison", () => {
    expect(errorsOf({ startDate: "x", endDate: "y" })).toMatchObject({
      startDate: M.startDateInvalid,
      endDate: M.endDateInvalid,
    });
  });

  it("une seule fois : date de fin avant le début refusée sans exception", () => {
    expect(errorsOf(once({ startDate: "2026-12-05", endDate: "2026-12-04" })).endDate).toBe(M.endDateBeforeStart);
  });
});

describe("QA plages horaires récurrentes", () => {
  it("début == fin refusé (tous les jours et certains jours), même 00:00 → 00:00", () => {
    expect(errorsOf({ startTime: "18:00", endTime: "18:00" }).endTime).toBe(M.endTimeNotAfterStart);
    expect(errorsOf({ startTime: "00:00", endTime: "00:00" }).endTime).toBe(M.endTimeNotAfterStart);
    expect(errorsOf({ frequency: "weekdays", weekdays: [2], startTime: "10:00", endTime: "10:00" }).endTime).toBe(
      M.endTimeNotAfterStart,
    );
  });

  it("fin à 00:00 après un début de soirée = traverse minuit : refusé avec le conseil 24:00", () => {
    expect(errorsOf({ startTime: "22:00", endTime: "00:00" }).endTime).toBe(M.crossesMidnight);
    expect(errorsOf({ startTime: "23:59", endTime: "00:01" }).endTime).toBe(M.crossesMidnight);
  });

  it("00:00 → 24:00 accepté, et une minute (23:59 → 24:00) aussi", () => {
    expect(ruleOf({ startTime: "00:00", endTime: "24:00" })).toMatchObject({ startTime: "00:00", endTime: "24:00" });
    expect(ruleOf({ startTime: "23:59", endTime: "24:00" }).endTime).toBe("24:00");
  });

  it("bord de l'heure ambiguë : 01:59 et 03:00 acceptés, 02:00 et 02:59 refusés", () => {
    expect(ruleOf({ startTime: "01:59", endTime: "03:00" })).toMatchObject({ startTime: "01:59", endTime: "03:00" });
    expect(errorsOf({ startTime: "02:00", endTime: "04:00" }).startTime).toBe(M.ambiguousHour);
    expect(errorsOf({ startTime: "01:00", endTime: "02:59" }).endTime).toBe(M.ambiguousHour);
  });

  it("plage qui enjambe l'heure du changement (01:00 → 04:00) acceptée", () => {
    expect(ruleOf({ startDate: "2027-03-01", endDate: "2027-04-30", startTime: "01:00", endTime: "04:00" }).startTime).toBe(
      "01:00",
    );
  });
});

describe("QA certains jours", () => {
  it.each([[[0]], [[8]], [[-1]], [[1.5]], [["abc"]], [[""]], [[NaN]], [[Infinity]]])(
    "jour %j refusé : jours invalides",
    (weekdays) => {
      expect(errorsOf({ frequency: "weekdays", weekdays: weekdays as (number | string)[] }).weekdays).toBe(
        M.weekdaysInvalid,
      );
    },
  );

  it("jours en texte (« 6 », « 7 ») acceptés, doublons retirés, triés", () => {
    expect(ruleOf({ frequency: "weekdays", weekdays: ["7", 6, " 6 ", 7, 1] }).weekdays).toEqual([1, 6, 7]);
  });

  it("aucun jour (liste vide ou absente) refusé", () => {
    expect(errorsOf({ frequency: "weekdays", weekdays: [] }).weekdays).toBe(M.weekdaysMissing);
    expect(errorsOf({ frequency: "weekdays", weekdays: undefined }).weekdays).toBe(M.weekdaysMissing);
  });

  it("tous les jours : les jours cochés sont ignorés (même invalides), liste vide dans la règle", () => {
    expect(ruleOf({ frequency: "daily", weekdays: [9, "x"] }).weekdays).toEqual([]);
  });

  it("seul jour coché (samedi) après la date de fin (du lundi au vendredi) : refusé", () => {
    // 2026-12-07 = lundi, 2026-12-11 = vendredi.
    expect(
      errorsOf({ frequency: "weekdays", weekdays: [6], startDate: "2026-12-07", endDate: "2026-12-11" }).weekdays,
    ).toBe(M.noDayInRange);
  });

  it("seul jour coché avant la date de début, période de 6 jours : refusé ; de 7 jours : accepté", () => {
    // Lundi coché ; mardi 08/12 → dimanche 13/12 : aucun lundi. Jusqu'au lundi 14/12 : un lundi.
    expect(
      errorsOf({ frequency: "weekdays", weekdays: [1], startDate: "2026-12-08", endDate: "2026-12-13" }).weekdays,
    ).toBe(M.noDayInRange);
    expect(ruleOf({ frequency: "weekdays", weekdays: [1], startDate: "2026-12-08", endDate: "2026-12-14" }).weekdays).toEqual([
      1,
    ]);
  });

  it("début un jour non coché, sans date de fin : accepté", () => {
    expect(ruleOf({ frequency: "weekdays", weekdays: [6], startDate: "2026-12-01", endDate: null }).startDate).toBe(
      "2026-12-01",
    );
  });

  it("29/02/2028 (mardi) seul jour de la période, mardi coché : accepté ; mercredi coché : refusé", () => {
    expect(ruleOf({ frequency: "weekdays", weekdays: [2], startDate: "2028-02-29", endDate: "2028-02-29" }).weekdays).toEqual([2]);
    expect(
      errorsOf({ frequency: "weekdays", weekdays: [3], startDate: "2028-02-29", endDate: "2028-02-29" }).weekdays,
    ).toBe(M.noDayInRange);
  });
});

describe("QA une seule fois", () => {
  it("début == fin le même jour refusé ; une minute accepté", () => {
    expect(errorsOf(once({ startTime: "10:00", endTime: "10:00" })).endTime).toBe(M.endTimeNotAfterStart);
    expect(ruleOf(once({ startTime: "10:00", endTime: "10:01" })).endTime).toBe("10:01");
  });

  it("00:00 → 24:00 le même jour accepté (équivaut à toute la journée)", () => {
    expect(ruleOf(once({ startTime: "00:00", endTime: "24:00" })).endDate).toBe("2026-12-01");
  });

  it("24:00 refusé en début ; même heure sur deux jours = 24 h, accepté", () => {
    expect(errorsOf(once({ startTime: "24:00", endTime: "00:00", endDate: "2026-12-02" })).startTime).toBe(
      M.startTimeInvalid,
    );
    expect(ruleOf(once({ startTime: "10:00", endTime: "10:00", endDate: "2026-12-02" })).endDate).toBe("2026-12-02");
  });

  it("à travers la nuit du passage à l'heure d'été (sam. 27/03/2027 22:00 → dim. 28/03 06:00) accepté", () => {
    expect(
      ruleOf(once({ startDate: "2027-03-27", endDate: "2027-03-28", startTime: "22:00", endTime: "06:00" })).endDate,
    ).toBe("2027-03-28");
  });

  it("fin à 02:00 ou 02:59 le 28/03/2027 (heure sautée) refusée avec un message clair", () => {
    for (const endTime of ["02:00", "02:59"]) {
      const errors = errorsOf(once({ startDate: "2027-03-28", startTime: "01:00", endTime }));
      expect(errors.endTime).toContain("n'existe pas à Paris");
      expect(errors.endTime).toContain("28/03/2027");
    }
    expect(ruleOf(once({ startDate: "2027-03-28", startTime: "01:59", endTime: "03:00" })).endTime).toBe("03:00");
  });

  it("02:00 un dimanche de mars qui n'est PAS le dernier (21/03/2027) : accepté", () => {
    expect(ruleOf(once({ startDate: "2027-03-21", startTime: "02:00", endTime: "02:30" })).startTime).toBe("02:00");
  });

  it("heure répétée d'octobre : 02:30 → 02:15 le 31/10/2027 refusé (première 02:15 avant première 02:30)", () => {
    expect(errorsOf(once({ startDate: "2027-10-31", startTime: "02:30", endTime: "02:15" })).endTime).toBe(
      M.endTimeNotAfterStart,
    );
  });

  it("toute la journée avec date de fin avant le début refusée", () => {
    expect(errorsOf(once({ allDay: true, startDate: "2026-12-05", endDate: "2026-12-04" })).endDate).toBe(
      M.endDateBeforeStart,
    );
  });
});

describe("QA création d'une campagne déjà terminée", () => {
  it("une seule fois : finie une minute avant maintenant refusée, finie une minute après acceptée", () => {
    const now = new Date("2026-12-01T12:00:00+01:00");
    expect(errorsOf(once({ startTime: "10:00", endTime: "11:59" }), { creating: true }, now).endDate).toBe(M.alreadyEnded);
    expect(ruleOf(once({ startTime: "10:00", endTime: "12:01" }), { creating: true }, now).endTime).toBe("12:01");
  });

  it("récurrente se terminant aujourd'hui : refusée si le créneau du jour est fini, acceptée s'il est en cours", () => {
    const rule = { startDate: "2026-11-01", endDate: "2026-11-25", startTime: "08:00", endTime: "11:00" };
    expect(ruleOf(rule, { creating: true }, NOW).endDate).toBe("2026-11-25"); // 10:00, en cours
    expect(errorsOf(rule, { creating: true }, new Date("2026-11-25T11:00:00+01:00")).endDate).toBe(M.alreadyEnded);
  });

  it("certains jours : dernier jour coché passé, date de fin future mais sans jour coché d'ici là : refusée", () => {
    // Lundi coché ; fin le dimanche 29/11/2026 ; maintenant mercredi 25/11 : dernier lundi = 23/11, fini.
    expect(
      errorsOf(
        { frequency: "weekdays", weekdays: [1], startDate: "2026-11-01", endDate: "2026-11-29" },
        { creating: true },
      ).endDate,
    ).toBe(M.alreadyEnded);
  });

  it("toute la journée qui finit aujourd'hui : encore en cours, acceptée", () => {
    expect(ruleOf(once({ allDay: true, startDate: "2026-11-25" }), { creating: true }).allDay).toBe(true);
  });

  it("une campagne future est acceptée à la création", () => {
    expect(ruleOf({ startDate: "2037-01-01", endDate: "2037-12-31" }, { creating: true }).startDate).toBe("2037-01-01");
  });
});
