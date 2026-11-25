import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { formatXiboDate } from "@/server/xibo/dates";
import { toXiboSchedule } from "./xibo-schedule";

describe("toXiboSchedule — une seule fois", () => {
  it("début et fin le même jour, sans récurrence", () => {
    expect(
      toXiboSchedule(makeRule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-04", startTime: "10:00", endTime: "12:00" })),
    ).toEqual({
      fromDt: "2026-12-04 10:00:00",
      toDt: "2026-12-04 12:00:00",
      isPriority: 1,
      syncTimezone: false,
      recurrenceType: "",
      recurrenceRange: null,
    });
  });

  it("date de fin vide = même jour", () => {
    const s = toXiboSchedule(makeRule({ frequency: "once", startDate: "2026-12-04", endDate: null }));
    expect(s.toDt).toBe("2026-12-04 20:00:00");
  });

  it("sur plusieurs jours", () => {
    const s = toXiboSchedule(makeRule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-06", startTime: "22:00", endTime: "02:00" }));
    expect([s.fromDt, s.toDt]).toEqual(["2026-12-04 22:00:00", "2026-12-06 02:00:00"]);
  });

  it("toute la journée, sur un ou plusieurs jours : du début du premier jour à la fin du dernier", () => {
    const one = toXiboSchedule(makeRule({ frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2026-12-31", endDate: "2026-12-31" }));
    expect([one.fromDt, one.toDt]).toEqual(["2026-12-31 00:00:00", "2027-01-01 00:00:00"]);
    const many = toXiboSchedule(makeRule({ frequency: "once", allDay: true, startTime: null, endTime: null, startDate: "2026-12-04", endDate: "2026-12-06" }));
    expect([many.fromDt, many.toDt]).toEqual(["2026-12-04 00:00:00", "2026-12-07 00:00:00"]);
  });

  it("fin à 24:00 = lendemain 00:00:00", () => {
    const s = toXiboSchedule(makeRule({ frequency: "once", startDate: "2026-12-04", endDate: "2026-12-04", startTime: "22:00", endTime: "24:00" }));
    expect(s.toDt).toBe("2026-12-05 00:00:00");
  });

  it("heure répétée d'octobre envoyée telle quelle (heure murale de Paris)", () => {
    const s = toXiboSchedule(makeRule({ frequency: "once", startDate: "2026-10-25", endDate: "2026-10-25", startTime: "02:30", endTime: "04:00" }));
    expect(s.fromDt).toBe("2026-10-25 02:30:00");
  });
});

describe("toXiboSchedule — tous les jours", () => {
  it("avec date de fin : Day/1, fin de répétition le jour de fin à 23:59:59", () => {
    expect(toXiboSchedule(makeRule())).toEqual({
      fromDt: "2026-12-01 18:00:00",
      toDt: "2026-12-01 20:00:00",
      isPriority: 1,
      syncTimezone: false,
      recurrenceType: "Day",
      recurrenceDetail: 1,
      recurrenceRange: "2026-12-31 23:59:59",
    });
  });

  it("sans date de fin : recurrenceRange null", () => {
    const s = toXiboSchedule(makeRule({ endDate: null }));
    expect(s.recurrenceRange).toBeNull();
    expect(s.recurrenceType).toBe("Day");
  });

  it("toute la journée et fin à 24:00", () => {
    const allDay = toXiboSchedule(makeRule({ allDay: true, startTime: null, endTime: null }));
    expect([allDay.fromDt, allDay.toDt]).toEqual(["2026-12-01 00:00:00", "2026-12-02 00:00:00"]);
    const late = toXiboSchedule(makeRule({ startTime: "22:00", endTime: "24:00" }));
    expect([late.fromDt, late.toDt]).toEqual(["2026-12-01 22:00:00", "2026-12-02 00:00:00"]);
  });

  it("toute la journée finissant le 31 : la fin de répétition est avant le créneau du 1er (00:00)", () => {
    const s = toXiboSchedule(makeRule({ allDay: true, startTime: null, endTime: null, endDate: "2026-12-31" }));
    expect(s.recurrenceRange).toBe("2026-12-31 23:59:59");
    // Créneau du 31 : commence avant la fin de répétition ; créneau du 1er : après,
    // que Xibo compare avec « < » ou « <= » (textes « AAAA-MM-JJ HH:MM:SS » comparables).
    expect("2026-12-31 00:00:00" < s.recurrenceRange!).toBe(true);
    expect("2027-01-01 00:00:00" > s.recurrenceRange!).toBe(true);
  });

  it("dernier créneau à 23:00 le jour de fin : commence avant la fin de répétition", () => {
    const s = toXiboSchedule(makeRule({ startTime: "23:00", endTime: "24:00" }));
    expect(s.recurrenceRange).toBe("2026-12-31 23:59:59");
    expect("2026-12-31 23:00:00" < s.recurrenceRange!).toBe(true);
  });

  it("date de fin au 31/12/2037 : fin de répétition le 31/12/2037 à 23:59:59 (limite 32 bits de Xibo respectée)", () => {
    const s = toXiboSchedule(makeRule({ startDate: "2037-12-01", endDate: "2037-12-31" }));
    expect(s.recurrenceRange).toBe("2037-12-31 23:59:59");
    expect(new Date("2037-12-31T23:59:59+01:00").getTime() / 1000).toBeLessThan(2_147_483_647);
  });

  it("le même texte de date que le client Xibo (format accepté par formatXiboDate)", () => {
    const s = toXiboSchedule(makeRule());
    expect(formatXiboDate(s.fromDt)).toBe(s.fromDt);
    expect(formatXiboDate(s.toDt)).toBe(s.toDt);
    expect(formatXiboDate(s.recurrenceRange!)).toBe(s.recurrenceRange);
  });
});

describe("toXiboSchedule — certains jours", () => {
  it("premier créneau sur le premier jour coché après la date de début, jours triés", () => {
    // Mardi 1er décembre 2026 → premier samedi : 5 décembre.
    expect(toXiboSchedule(makeRule({ frequency: "weekdays", weekdays: [7, 6], endDate: null }))).toEqual({
      fromDt: "2026-12-05 18:00:00",
      toDt: "2026-12-05 20:00:00",
      isPriority: 1,
      syncTimezone: false,
      recurrenceType: "Week",
      recurrenceDetail: 1,
      recurrenceRepeatsOn: [6, 7],
      recurrenceRange: null,
    });
  });

  it("le jour de début coché : premier créneau ce jour-là", () => {
    const s = toXiboSchedule(makeRule({ frequency: "weekdays", weekdays: [2, 4] }));
    expect(s.fromDt).toBe("2026-12-01 18:00:00");
    expect(s.recurrenceRepeatsOn).toEqual([2, 4]);
  });

  it("premier jour coché la semaine suivante (lundi après un mardi)", () => {
    const s = toXiboSchedule(makeRule({ frequency: "weekdays", weekdays: [1] }));
    expect(s.fromDt).toBe("2026-12-07 18:00:00");
  });

  it("fin de répétition : date de fin à 23:59:59", () => {
    const s = toXiboSchedule(makeRule({ frequency: "weekdays", weekdays: [1, 3, 5], endDate: "2026-12-18" }));
    expect(s.recurrenceRange).toBe("2026-12-18 23:59:59");
  });

  it("toute la journée", () => {
    const s = toXiboSchedule(makeRule({ frequency: "weekdays", weekdays: [6], allDay: true, startTime: null, endTime: null }));
    expect([s.fromDt, s.toDt]).toEqual(["2026-12-05 00:00:00", "2026-12-06 00:00:00"]);
  });
});

describe("toXiboSchedule — mode", () => {
  it("remplace → 1, dans la rotation → 0 (10 réservé à la diffusion express)", () => {
    expect(toXiboSchedule(makeRule({ mode: "replace" })).isPriority).toBe(1);
    expect(toXiboSchedule(makeRule({ mode: "rotation" })).isPriority).toBe(0);
    expect(toXiboSchedule(makeRule({ frequency: "once", mode: "rotation" })).isPriority).toBe(0);
  });
});
