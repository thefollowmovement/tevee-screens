// T86 : comparaison pure d'un événement relu avant et après une modification.
import { describe, expect, it } from "vitest";
import { toXiboSchedule, type CampaignTiming } from "@/server/campaigns";
import type { XiboScheduleEvent } from "@/server/xibo";
import { keptForLog, keptValues, readEventDate } from "./schedule-check";

/** Anciennes valeurs encore en place, en texte. */
const ignoredChanges = (...args: Parameters<typeof keptValues>) => keptForLog(keptValues(...args));

const timing = (patch: Partial<CampaignTiming> = {}): CampaignTiming => ({
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime: "17:00",
  endTime: "19:00",
  startDate: "2026-12-01",
  endDate: "2026-12-31",
  mode: "replace",
  ...patch,
});
const schedule = (patch?: Partial<CampaignTiming>) => toXiboSchedule(timing(patch));
const wanted = (patch?: Partial<CampaignTiming>, campaignId = 7) => ({ ...schedule(patch), campaignId });
/** 2026-12-01 à cette heure de Paris (hiver : UTC+1), en secondes Unix. */
const at = (hour: number) => Date.UTC(2026, 11, 1, hour - 1) / 1000;
const row = (patch: Record<string, unknown> = {}) =>
  ({
    eventId: 1,
    eventTypeId: 5,
    campaignId: 7,
    fromDt: at(17),
    toDt: at(19),
    isPriority: 1,
    displayOrder: 0,
    dayPartId: 1,
    recurrenceType: "Day",
    recurrenceDetail: 1,
    recurrenceRange: Date.UTC(2026, 11, 31, 22, 59, 59) / 1000,
    recurrenceRepeatsOn: null,
    ...patch,
  }) as unknown as XiboScheduleEvent;
const without = (key: string) => {
  const r = { ...row() } as Record<string, unknown>;
  delete r[key];
  return r as unknown as XiboScheduleEvent;
};
const SENT = [schedule()];
const MORNING = wanted({ startTime: "08:00", endTime: "09:00" });

describe("lecture d'une date", () => {
  it.each([
    [at(17), "2026-12-01T17:00"],
    [String(at(17)), "2026-12-01T17:00"],
    ["2026-12-01 17:00:00", "2026-12-01T17:00"],
    ["2026-12-01 17:00", "2026-12-01T17:00"],
    ["2026-12-01T17:00:00", "2026-12-01T17:00"],
    ["2026-12-01T17:00:00+01:00", "2026-12-01T17:00"],
    ["2026-12-01T17:00:00+0100", "2026-12-01T17:00"],
    ["2026-12-01T16:00:00.000Z", "2026-12-01T17:00"],
  ])("%s → %s", (value, expected) => expect(readEventDate(value)).toBe(expected));

  it.each([null, undefined, "", 0, "0", -5, Number.NaN, 1e300, {}, [], true, "bientôt", "01/12/2026 17:00", "2026-13-45T17:00:00Z"])(
    "%s : illisible",
    (value) => expect(readEventDate(value)).toBeUndefined(),
  );
});

describe("preuve qu'une modification a été ignorée", () => {
  it("ancien horaire toujours là, dans chaque format connu", () => {
    for (const patch of [
      {},
      { fromDt: String(at(17)), toDt: String(at(19)), isPriority: "1", campaignId: "7" },
      { fromDt: "2026-12-01 17:00", toDt: "2026-12-01 19:00:00" },
      { fromDt: "2026-12-01T16:00:00Z", toDt: "2026-12-01T19:00:00+01:00" },
    ]) {
      expect(ignoredChanges([row()], [row(patch)], MORNING, SENT)).toEqual(["début 2026-12-01T17:00", "fin 2026-12-01T19:00"]);
    }
  });

  it.each<[string, Partial<CampaignTiming>, Partial<CampaignTiming>, Record<string, unknown>, string]>([
    ["priorité", {}, { mode: "rotation" }, {}, "priorité 1"],
    ["répétition retirée", {}, { frequency: "once", endDate: null }, {}, "répétition Day"],
    ["fin de répétition", {}, { endDate: "2027-01-31" }, {}, "fin de répétition 2026-12-31T23:59"],
    ["fin de répétition retirée", {}, { endDate: null }, {}, "fin de répétition 2026-12-31T23:59"],
    [
      "jours",
      { frequency: "weekdays", weekdays: [2, 4] },
      { frequency: "weekdays", weekdays: [2, 5] },
      { recurrenceType: "Week", recurrenceRepeatsOn: "4, 2" },
      "jours 2,4",
    ],
  ])("%s ignorée", (_t, old, next, patch, proof) => {
    expect(ignoredChanges([row(patch)], [row(patch)], wanted(next), [schedule(old)])).toEqual([proof]);
  });

  it("contenu visé inchangé", () => {
    expect(ignoredChanges([row()], [row()], wanted({}, 8), [])).toEqual(["campagne Xibo n° 7"]);
  });
});

describe("aucune preuve", () => {
  const none = (before: XiboScheduleEvent[], after: XiboScheduleEvent[], w = MORNING, sent = SENT) =>
    expect(ignoredChanges(before, after, w, sent)).toEqual([]);

  it("modification prise, ou rien à changer", () => {
    none([row()], [row({ fromDt: at(8), toDt: at(9) })]);
    none([row()], [row()], wanted());
  });
  it("événement absent avant ou après", () => {
    none([], [row()]);
    none([row()], []);
  });
  it.each(["fromDt", "toDt"])("champ %s absent : l'autre seul est jugé", (key) => {
    expect(ignoredChanges([without(key)], [without(key)], MORNING, SENT)).toHaveLength(1);
  });
  it("champ présent avant, absent après ; format inattendu", () => {
    none([row()], [row({ fromDt: undefined, toDt: undefined })]);
    none([row({ fromDt: {}, toDt: "?" })], [row({ fromDt: {}, toDt: "?" })]);
  });
  it("valeur différente des deux", () => none([row()], [row({ fromDt: at(12), toDt: at(13) })]));
  it.each([null, "", 0, "None"])("répétition ou fin de répétition relue vide (%s) : un soupçon, jamais une preuve", (empty) => {
    const once = [schedule({ frequency: "once", endDate: null })];
    const single = row({ recurrenceType: empty === 0 ? null : empty, recurrenceRange: null });
    none([single], [single], wanted({ endDate: null }), once);
    expect(ignoredChanges([single], [single], wanted({ endDate: null }), null)).toEqual(["répétition aucune"]);
    const endless = row({ recurrenceRange: empty === "None" ? null : empty });
    none([endless], [endless], wanted(), [schedule({ endDate: null })]);
    expect(ignoredChanges([endless], [endless], wanted(), null)).toEqual(["fin de répétition aucune"]);
  });
  it("lignes contradictoires pour le même événement", () => {
    none([row()], [row(), row({ fromDt: at(8), toDt: at(9) })]);
  });
  it("Xibo rend toujours les dates décalées ou arrondies : jamais un faux échec", () => {
    // CMS réglé sur un autre fuseau : 17:00 envoyé, 16:00 relu, à chaque fois.
    const shifted = row({ fromDt: at(16), toDt: at(18) });
    none([shifted], [shifted]);
    none([shifted], [shifted], wanted());
    // Fin de répétition rendue à minuit au lieu de 23:59:59 ; seul le design change et il est pris.
    const rounded = { recurrenceRange: "2026-12-31 00:00:00" };
    none([row(rounded)], [row({ ...rounded, campaignId: 8 })], wanted({}, 8));
  });
  it("campagne passée à « une seule fois » : une ancienne fin de répétition gardée par Xibo ne compte pas", () => {
    none([row()], [row({ recurrenceType: null })], wanted({ frequency: "once", endDate: null }));
  });
});

describe("changements d'heure", () => {
  const once = (day: string, startTime: string, endTime: string): Partial<CampaignTiming> => ({
    frequency: "once",
    startDate: day,
    endDate: day,
    startTime,
    endTime,
  });
  const event = (from: string, to: string) =>
    row({ fromDt: Date.parse(from) / 1000, toDt: Date.parse(to) / 1000, recurrenceType: null, recurrenceRange: null });

  it("mars : 01:00 → 04:00 (3 h affichées, 2 h réelles) ignoré, puis pris", () => {
    const old = once("2027-03-28", "01:00", "04:00");
    const next = wanted(once("2027-03-28", "03:00", "05:00"));
    const before = event("2027-03-28T00:00:00Z", "2027-03-28T02:00:00Z");
    expect(ignoredChanges([before], [before], next, [schedule(old)])).toEqual(["début 2027-03-28T01:00", "fin 2027-03-28T04:00"]);
    expect(ignoredChanges([before], [event("2027-03-28T01:00:00Z", "2027-03-28T03:00:00Z")], next, [schedule(old)])).toEqual([]);
  });

  it("mars : 02:30 n'existe pas, relu 03:30 ; passer de l'un à l'autre ne prouve rien", () => {
    const shown = event("2027-03-28T01:30:00Z", "2027-03-28T03:00:00Z");
    const real = once("2027-03-28", "03:30", "05:00");
    const skipped = once("2027-03-28", "02:30", "05:00");
    expect(ignoredChanges([shown], [shown], wanted(skipped), [schedule(real)])).toEqual([]);
    expect(ignoredChanges([shown], [shown], wanted(real), [schedule(skipped)])).toEqual([]);
  });

  it("octobre : 02:30 existe deux fois, l'une ou l'autre est la bonne", () => {
    const old = [schedule(once("2027-10-31", "02:30", "05:00"))];
    for (const from of ["2027-10-31T00:30:00Z", "2027-10-31T01:30:00Z"]) {
      const shown = event(from, "2027-10-31T04:00:00Z");
      expect(ignoredChanges([shown], [shown], wanted(once("2027-10-31", "02:30", "05:00")), old)).toEqual([]);
      expect(ignoredChanges([shown], [shown], wanted(once("2027-10-31", "01:30", "05:00")), old)).toEqual(["début 2027-10-31T02:30"]);
    }
  });
});
