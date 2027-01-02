// T72 : ce qui peut encore passer d'après les horaires notés par les tâches,
// et si un créneau fini est bien passé. Changements d'heure compris.
import { describe, expect, it } from "vitest";
import type { Job } from "@/server/auth";
import { AIRING_KEY, hasAired, mayAirNow, readAirings, type Airing } from "./airing";
import type { CampaignTiming } from "./rule";

const timing = (startTime: string, endTime: string, over: Partial<CampaignTiming> = {}): CampaignTiming => ({
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime,
  endTime,
  startDate: "2026-01-01",
  endDate: null,
  mode: "replace",
  ...over,
});
const MORNING = timing("09:00", "12:00");
const EVENING = timing("18:00", "20:00");
const on = (t: CampaignTiming, group = 7): Airing => ({ group, timing: t });
const job = (status: Job["status"], airing?: unknown, at = "2026-11-26T07:00:00Z") =>
  ({
    status,
    payload: { campaignId: "c", ...(airing === undefined ? {} : { [AIRING_KEY]: airing }) },
    createdAt: new Date(at),
    finishedAt: status === "succeeded" || status === "failed" ? new Date(at) : null,
  }) as unknown as Job;
const T1030 = new Date("2026-11-26T09:30:00Z");
const T1830 = new Date("2026-11-26T17:30:00Z");
const T1300 = new Date("2026-11-26T12:00:00Z");

describe("mayAirNow", () => {
  it.each<[string, Job[], boolean, [boolean, boolean, boolean]]>([
    // [10:30, 13:00, 18:30]
    ["dernier envoi réussi, rien écrit depuis", [job("failed"), job("succeeded", [on(MORNING)])], true, [true, false, false]],
    ["nouvel horaire peut-être écrit", [job("failed", [on(EVENING)]), job("succeeded", [on(MORNING)])], true, [true, false, true]],
    ["ce qui précède la dernière réussite ne compte plus", [job("failed"), job("succeeded", [on(EVENING)]), job("failed", [on(MORNING)])], true, [false, false, true]],
    ["passage d'avant T72 : horaires inconnus, toujours un doute", [job("failed"), job("succeeded")], true, [true, true, true]],
    ["sans aucune tâche connue", [], true, [true, true, true]],
    ["jamais écrit ni enregistré", [job("failed"), job("failed")], false, [false, false, false]],
    ["création perdue, jamais enregistrée", [job("failed"), job("failed", [on(MORNING)])], false, [true, false, false]],
    ["passage enregistré disparu (écran retiré)", [job("failed"), job("succeeded", [on(MORNING)])], false, [false, false, false]],
    ["tout a été retiré, la suite a échoué", [job("failed", []), job("succeeded", [on(MORNING)])], false, [false, false, false]],
    ["autre groupe d'écrans", [job("failed", [on(EVENING, 8)]), job("failed", [on(MORNING)])], false, [true, false, false]],
    ["liste illisible : inconnu", [job("failed"), job("succeeded", [{ group: 7 }])], true, [true, true, true]],
    ["horaire impossible à calculer : un doute", [job("failed", [on(timing("08:00", "20:00", { frequency: "once", startDate: "1999-01-01", endDate: "2026-12-31" }))])], false, [true, true, true]],
  ])("%s", (_cas, jobs, recorded, expected) => {
    expect([T1030, T1300, T1830].map((now) => mayAirNow(jobs, 7, recorded, now))).toEqual(expected);
  });

  it("bornes exactes, et nuits du changement d'heure", () => {
    const jobs = (t: CampaignTiming) => [job("failed"), job("succeeded", [on(t)])];
    const at = (t: CampaignTiming, ...now: string[]) => now.map((n) => mayAirNow(jobs(t), 7, true, new Date(n)));
    expect(at(MORNING, "2026-11-26T07:59:59.999Z", "2026-11-26T08:00:00Z", "2026-11-26T10:59:59.999Z", "2026-11-26T11:00:00Z")).toEqual([false, true, true, false]);
    // 25 octobre 2026 : 09:00 = 07:00Z la veille, 08:00Z ce jour-là ; 29 mars 2026 : l'inverse.
    expect(at(MORNING, "2026-10-24T07:00:00Z", "2026-10-25T07:30:00Z", "2026-10-25T08:00:00Z")).toEqual([true, false, true]);
    expect(at(MORNING, "2026-03-28T07:30:00Z", "2026-03-28T08:00:00Z", "2026-03-29T07:00:00Z")).toEqual([false, true, true]);
    const night = timing("01:00", "04:00");
    expect(at(night, "2026-10-25T00:30:00Z", "2026-10-25T01:30:00Z", "2026-10-25T03:00:00Z")).toEqual([true, true, false]);
  });
});

describe("hasAired", () => {
  const slot = { start: new Date("2026-11-26T08:00:00Z"), end: new Date("2026-11-26T11:00:00Z") };
  const resumed = job("pending", undefined, "2026-11-26T12:05:00Z");
  const paused = job("succeeded", [], "2026-11-26T12:00:00Z");
  it.each<[string, Job[], (number | null)[], boolean]>([
    ["programmé avant, pause et reprise après", [resumed, paused, job("succeeded", [on(MORNING)])], [7], true],
    ["en pause avant la fin du créneau", [resumed, job("succeeded", [], "2026-11-26T07:30:00Z"), job("succeeded", [on(MORNING)])], [7], false],
    ["changement en échec avant la fin", [resumed, paused, job("failed", undefined, "2026-11-26T07:30:00Z"), job("succeeded", [on(MORNING)])], [7], false],
    ["programmé à une autre heure", [resumed, paused, job("succeeded", [on(EVENING)])], [7], false],
    ["un des écrans n'était pas programmé", [resumed, paused, job("succeeded", [on(MORNING)])], [7, 8], false],
    ["tâche d'avant T72", [resumed, paused, job("succeeded")], [7], false],
    ["aucun écran, ou écran pas prêt", [job("succeeded", [on(MORNING)])], [null], false],
    ["première mise en ligne après le créneau", [job("succeeded", [on(MORNING)], "2026-11-26T12:00:00Z")], [7], false],
  ])("%s", (_cas, jobs, groups, expected) => {
    expect(hasAired(jobs, groups, slot)).toBe(expected);
  });
});

it("readAirings : liste bien formée seulement", () => {
  expect(readAirings({ [AIRING_KEY]: [on(MORNING)] })).toEqual([on(MORNING)]);
  for (const bad of [null, "x", {}, [null], [{ group: "7", timing: MORNING }], [{ group: 7, timing: { ...MORNING, weekdays: "1" } }]]) {
    expect(readAirings({ [AIRING_KEY]: bad })).toBeNull();
  }
});
