// T62 : état d'un bloc du planning (fini, en cours, en préparation, à venir),
// calculé sur les instants réels. Dates fixes, `now` toujours en paramètre.
import { describe, expect, it } from "vitest";
import { occurrences } from "@/server/campaigns/occurrences";
import type { CampaignTiming } from "@/server/campaigns/rule";
import { buildPlanningCalendar, planningWeekFrame, type PlanningSource } from "./week";

const source = (intervals: PlanningSource["intervals"], over: Partial<PlanningSource> = {}): PlanningSource => ({
  kind: "campaign",
  sourceId: "c",
  name: "C",
  mode: "replace",
  colorIndex: 0,
  intervals,
  screenNames: ["Vitrine"],
  otherScreenCount: 0,
  ...over,
});

/** Blocs d'aujourd'hui : « début–fin état ». */
function today(now: string, build: (frame: ReturnType<typeof planningWeekFrame>) => PlanningSource) {
  const at = new Date(now);
  const frame = planningWeekFrame(at);
  return buildPlanningCalendar(frame, [build(frame)], at)
    .days.find((d) => d.isToday)!
    .blocks.map((b) => `${b.startText}–${b.endText} ${b.phase}`);
}
const daily = (startTime: string, endTime: string): CampaignTiming => ({
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime,
  endTime,
  startDate: "2026-01-01",
  endDate: null,
  mode: "replace",
});
const campaign = (rule: CampaignTiming) => (frame: ReturnType<typeof planningWeekFrame>) =>
  source(occurrences(rule, frame.start, frame.end));

describe("bornes", () => {
  it.each([
    ["2026-11-26T16:59:59Z", "upcoming"],
    ["2026-11-26T17:00:00Z", "live"],
    ["2026-11-26T18:59:59Z", "live"],
    ["2026-11-26T19:00:00Z", "past"],
  ])("18:00–20:00 à Paris, %s → %s", (now, phase) => {
    expect(today(now, campaign(daily("18:00", "20:00")))).toEqual([`18:00–20:00 ${phase}`]);
  });

  it("diffusion pas encore envoyée : « en préparation » seulement à son heure", () => {
    const interval = { start: new Date("2026-11-26T10:00:00Z"), end: new Date("2026-11-26T11:00:00Z") };
    const phase = (now: string) => today(now, () => source([interval], { pending: true }))[0]!.split(" ")[1];
    expect(phase("2026-11-26T09:59:00Z")).toBe("upcoming");
    expect(phase("2026-11-26T10:30:00Z")).toBe("preparing");
    expect(phase("2026-11-26T11:00:00Z")).toBe("past");
  });

  it("créneau qui passe minuit : chaque jour a son bloc et son état", () => {
    const interval = { start: new Date("2026-11-26T21:00:00Z"), end: new Date("2026-11-27T01:00:00Z") };
    const build = () => source([interval]);
    expect(today("2026-11-26T22:30:00Z", build)).toEqual(["22:00–minuit live"]);
    expect(today("2026-11-27T00:30:00Z", build)).toEqual(["00:00–02:00 live"]);
    expect(today("2026-11-27T09:00:00Z", build)).toEqual(["00:00–02:00 past"]);
    // Le bloc de la veille est fini, même si le créneau continue après minuit.
    const now = new Date("2026-11-27T00:30:00Z");
    const days = buildPlanningCalendar(planningWeekFrame(now), [build()], now).days;
    expect(days.flatMap((d) => d.blocks.map((b) => b.phase))).toEqual(["past", "live"]);
  });
});

describe("changements d'heure", () => {
  it("mars (dimanche 28 mars 2027, 02:00 → 03:00) : 10:00–12:00 commence à 08:00 UTC ; journée entière de 23 h", () => {
    const rule = campaign(daily("10:00", "12:00"));
    expect(today("2027-03-28T07:59:00Z", rule)).toEqual(["10:00–12:00 upcoming"]);
    expect(today("2027-03-28T08:00:00Z", rule)).toEqual(["10:00–12:00 live"]);
    expect(today("2027-03-28T10:00:00Z", rule)).toEqual(["10:00–12:00 past"]);
    const allDay = campaign({ ...daily("00:00", "24:00"), allDay: true, startTime: null, endTime: null });
    expect(today("2027-03-27T23:00:00Z", allDay)).toEqual(["00:00–minuit live"]);
    expect(today("2027-03-28T21:59:00Z", allDay)).toEqual(["00:00–minuit live"]);
  });

  it("octobre (dimanche 31 octobre 2027) : pendant l'heure répétée, l'état suit l'instant réel, pas l'heure affichée", () => {
    // 02:15 → 02:45, premier passage (heure d'été).
    const interval = { start: new Date("2027-10-31T00:15:00Z"), end: new Date("2027-10-31T00:45:00Z") };
    const build = () => source([interval]);
    expect(today("2027-10-31T00:30:00Z", build)).toEqual(["02:15–02:45 live"]);
    // Il est de nouveau 02:30 à Paris : le créneau est fini depuis 45 minutes.
    expect(today("2027-10-31T01:30:00Z", build)).toEqual(["02:15–02:45 past"]);
    const rule = campaign(daily("10:00", "12:00"));
    expect(today("2027-10-31T08:59:00Z", rule)).toEqual(["10:00–12:00 upcoming"]);
    expect(today("2027-10-31T09:00:00Z", rule)).toEqual(["10:00–12:00 live"]);
    expect(today("2027-10-31T11:00:00Z", rule)).toEqual(["10:00–12:00 past"]);
  });
});
