// T09a QA : ce que Xibo diffusera (événement calculé par toXiboSchedule, déroulé
// comme le fait Xibo en heure murale de Paris) = ce que nous affichons
// (occurrences). Simulation du calendrier de Xibo écrite indépendamment du code
// testé, d'après docs/xibo-api.md et docs/decisions.md (T09a) :
// - première occurrence = fromDt, toujours ;
// - Day/1 : chaque jour suivant ; Week/1 : chaque jour suivant dont le numéro
//   (1 = lundi … 7 = dimanche) est dans recurrenceRepeatsOn ;
// - une occurrence existe si son début (heure murale) ≤ recurrenceRange ;
// - syncTimezone=false : heures murales lues dans le fuseau du CMS (Europe/Paris).
// À confirmer sur le vrai Xibo (liste « À vérifier par Mehdi »).
import { describe, expect, it } from "vitest";
import { addDays, daysBetween, isoWeekday, parisInstant } from "./calendar";
import { occurrences } from "./occurrences";
import type { CampaignRule } from "./rule";
import { validateCampaignRule, type CampaignRuleInput } from "./validate";
import { toXiboSchedule, type CampaignXiboSchedule } from "./xibo-schedule";

const XIBO_DATE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}):00$/;

function split(value: string): [string, string] {
  const m = XIBO_DATE.exec(value);
  if (!m) throw new Error(`date Xibo mal formée : ${value}`);
  return [m[1]!, m[2]!];
}

/** Créneaux d'un événement Xibo jusqu'au jour `horizon` inclus (début). */
function xiboExpand(s: CampaignXiboSchedule, horizon: string, compare: "<=" | "<") {
  const [fromDay, fromTime] = split(s.fromDt);
  const [toDay, toTime] = split(s.toDt);
  const span = daysBetween(fromDay, toDay);
  const slot = (day: string) => ({ start: parisInstant(day, fromTime), end: parisInstant(addDays(day, span), toTime) });
  if (s.recurrenceType === "") return [slot(fromDay)];
  expect(s.recurrenceDetail).toBe(1);
  const result = [slot(fromDay)];
  for (let day = addDays(fromDay, 1); day <= horizon; day = addDays(day, 1)) {
    const wall = `${day} ${fromTime}:00`;
    if (s.recurrenceRange !== null && !(compare === "<=" ? wall <= s.recurrenceRange : wall < s.recurrenceRange)) break;
    if (s.recurrenceType === "Week" && !s.recurrenceRepeatsOn!.includes(isoWeekday(day))) continue;
    result.push(slot(day));
  }
  return result;
}

const iso = (list: { start: Date; end: Date }[]) => list.map((o) => `${o.start.toISOString()}→${o.end.toISOString()}`);

const START_DATES = ["2026-03-26", "2026-10-22", "2027-03-28", "2027-10-30", "2028-02-27", "2037-12-25", "2000-01-01"];
const LENGTHS: (number | null)[] = [null, 0, 1, 6, 13, 40];
const TIMES: [boolean, string | null, string | null][] = [
  [true, null, null],
  [false, "18:00", "20:00"],
  [false, "00:00", "24:00"],
  [false, "22:00", "24:00"],
  [false, "01:00", "04:00"],
  [false, "23:59", "24:00"],
  [false, "00:00", "00:01"],
];
const WEEKDAY_SETS = [[1], [7], [6, 7], [1, 2, 3, 4, 5], [3, 5], [1, 2, 3, 4, 5, 6, 7]];

function* rules(): Generator<CampaignRule> {
  for (const startDate of START_DATES) {
    for (const length of LENGTHS) {
      for (const [allDay, startTime, endTime] of TIMES) {
        const endDate = length === null ? null : addDays(startDate, length);
        if (endDate !== null && endDate > "2037-12-31") continue;
        const freqs: Partial<CampaignRuleInput>[] = [
          { frequency: "daily" },
          ...WEEKDAY_SETS.map((weekdays) => ({ frequency: "weekdays", weekdays })),
        ];
        if (endDate !== null) freqs.push({ frequency: "once" });
        for (const f of freqs) {
          const r = validateCampaignRule(
            { name: "QA", mode: "rotation", allDay, startTime, endTime, startDate, endDate, weekdays: [], ...f } as CampaignRuleInput,
            new Date("1999-01-01T00:00:00Z"),
          );
          if (r.ok) yield r.rule;
        }
      }
    }
  }
}

describe("QA cohérence toXiboSchedule ↔ occurrences", () => {
  it("chaque règle valide : mêmes créneaux (jours et instants réels) que le calendrier Xibo simulé, avec « <= » comme avec « < »", () => {
    let checked = 0;
    for (const rule of rules()) {
      const horizon = rule.endDate !== null ? addDays(rule.endDate, 3) : addDays(rule.startDate, 60);
      const ours = occurrences(
        rule,
        new Date(parisInstant(rule.startDate, "00:00").getTime() - 86_400_000),
        parisInstant(horizon, "24:00"),
      );
      const s = toXiboSchedule(rule);
      for (const compare of ["<=", "<"] as const) {
        expect(iso(xiboExpand(s, horizon, compare)), `${JSON.stringify(rule)} (${compare})`).toEqual(iso(ours));
      }
      checked++;
    }
    expect(checked).toBeGreaterThan(300);
  });

  it("toutes les dates envoyées ont le format « AAAA-MM-JJ HH:MM:SS » et restent avant la limite 32 bits de Xibo", () => {
    const limit = 2_147_483_647_000;
    for (const rule of rules()) {
      const s = toXiboSchedule(rule);
      for (const d of [s.fromDt, s.toDt, ...(s.recurrenceRange ? [String(s.recurrenceRange)] : [])]) {
        expect(d).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        const [day, time] = [d.slice(0, 10), d.slice(11, 16)];
        expect(parisInstant(day, time).getTime()).toBeLessThan(limit);
      }
      expect(s.syncTimezone).toBe(false);
      expect(s.isPriority).toBe(0);
    }
  });

  it("aucune date envoyée ne tombe dans l'heure sautée de mars (02:00–02:59 inexistant)", () => {
    for (const rule of rules()) {
      const s = toXiboSchedule(rule);
      for (const d of [s.fromDt, s.toDt]) {
        const [day, time] = [d.slice(0, 10), d.slice(11, 16)];
        if (time.startsWith("02:")) {
          // Une seule fois peut viser l'heure répétée d'octobre, jamais l'heure sautée.
          expect(parisInstant(day, time).toISOString()).not.toBe(parisInstant(day, "03:00").toISOString());
        }
      }
    }
  });
});

describe("QA toXiboSchedule — cas particuliers", () => {
  it("certains jours, début un jour non coché le 31/12/2037 sans jour coché avant la fin : refusé avant conversion", () => {
    // 31/12/2037 = jeudi ; lundi coché, fin le même jour.
    const r = validateCampaignRule(
      { name: "QA", frequency: "weekdays", weekdays: [1], allDay: true, startDate: "2037-12-31", endDate: "2037-12-31", mode: "replace" },
      new Date("2026-11-25T00:00:00Z"),
    );
    expect(r.ok).toBe(false);
  });

  it("certains jours sans date de fin, début le jeudi 31/12/2037, lundi coché : premier créneau le 04/01/2038", () => {
    // Accepté par la validation (la date de début est dans la plage) : Xibo recevra une date de 2038,
    // encore avant la limite 32 bits (19/01/2038).
    const r = validateCampaignRule(
      { name: "QA", frequency: "weekdays", weekdays: [1], allDay: false, startTime: "10:00", endTime: "11:00", startDate: "2037-12-31", endDate: null, mode: "replace" },
      new Date("2026-11-25T00:00:00Z"),
    );
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(toXiboSchedule(r.rule).fromDt).toBe("2038-01-04 10:00:00");
  });

  it("29/02/2028 : une seule fois toute la journée → du 29/02 00:00:00 au 01/03 00:00:00", () => {
    const r = validateCampaignRule(
      { name: "QA", frequency: "once", allDay: true, startDate: "2028-02-29", endDate: null, mode: "replace" },
      new Date("2026-11-25T00:00:00Z"),
    );
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const s = toXiboSchedule(r.rule);
    expect([s.fromDt, s.toDt, s.recurrenceType, s.recurrenceRange]).toEqual(["2028-02-29 00:00:00", "2028-03-01 00:00:00", "", null]);
  });

  it("une règle « certains jours » non dédoublonnée (ligne de base ancienne) : jours envoyés triés", () => {
    const s = toXiboSchedule({
      frequency: "weekdays",
      weekdays: [7, 3, 1],
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: "2026-12-01",
      endDate: null,
      mode: "replace",
    });
    expect(s.recurrenceRepeatsOn).toEqual([1, 3, 7]);
    expect(s.fromDt).toBe("2026-12-02 00:00:00");
  });
});
