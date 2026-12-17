// QA T62 : l'état d'un bloc du jour, comparé à une règle indépendante (la page
// « Campagnes ») minute par minute autour de minuit et des deux changements
// d'heure. Dates fixes, `now` toujours en paramètre.
import { afterEach, describe, expect, it } from "vitest";
import { campaignState, occurrences } from "@/server/campaigns/occurrences";
import type { CampaignTiming } from "@/server/campaigns/rule";
import { buildPlanningCalendar, planningWeekFrame, type PlanningSource } from "./week";

const initialTz = process.env.TZ;
afterEach(() => {
  process.env.TZ = initialTz;
});

const rule = (over: Partial<CampaignTiming>): CampaignTiming => ({
  frequency: "daily",
  weekdays: [],
  allDay: false,
  startTime: "18:00",
  endTime: "20:00",
  startDate: "2026-01-01",
  endDate: null,
  mode: "replace",
  ...over,
});

function todayBlocks(intervals: (frame: ReturnType<typeof planningWeekFrame>) => PlanningSource["intervals"], now: Date, pending = false) {
  const frame = planningWeekFrame(now);
  const source: PlanningSource = {
    kind: "campaign",
    sourceId: "c",
    name: "C",
    mode: "replace",
    colorIndex: 0,
    intervals: intervals(frame),
    screenNames: ["Vitrine"],
    otherScreenCount: 0,
    pending,
  };
  return buildPlanningCalendar(frame, [source], now).days.find((d) => d.isToday)!.blocks;
}
const ofRule = (r: CampaignTiming, now: Date) => todayBlocks((frame) => occurrences(r, frame.start, frame.end), now);
const text = (blocks: ReturnType<typeof todayBlocks>) => blocks.map((b) => `${b.startText}–${b.endText} ${b.phase}`);

const RULES: Record<string, CampaignTiming> = {
  "nuit 00:00–02:30": rule({ startTime: "00:00", endTime: "02:30" }),
  "dans l'heure répétée ou sautée 02:15–02:45": rule({ startTime: "02:15", endTime: "02:45" }),
  "à cheval 01:30–03:30": rule({ startTime: "01:30", endTime: "03:30" }),
  "soir 22:00–24:00": rule({ startTime: "22:00", endTime: "24:00" }),
  "toute la journée, dimanche": rule({ frequency: "weekdays", weekdays: [7], allDay: true, startTime: null, endTime: null }),
};

describe("une campagne est « en cours » ici exactement quand la page « Campagnes » la dit en diffusion", () => {
  it.each([
    ["mars 2027 (heure sautée)", "2027-03-27T21:00:00Z"],
    ["octobre 2027 (heure répétée)", "2027-10-30T20:00:00Z"],
    ["semaine et année qui changent", "2027-12-31T21:00:00Z"],
  ])("%s : toutes les 5 minutes pendant 30 heures", (_nom, from) => {
    for (const [name, r] of Object.entries(RULES)) {
      for (let m = 0; m <= 30 * 60; m += 5) {
        const now = new Date(Date.parse(from) + m * 60_000);
        const live = ofRule(r, now).some((b) => b.phase === "live");
        const expected = campaignState(r, "active", now).kind === "live";
        if (live !== expected) expect.fail(`${name} à ${now.toISOString()} : ici ${live}, page Campagnes ${expected}`);
      }
    }
  });

  it("même réponse quel que soit le fuseau du serveur", () => {
    const at = ["2027-10-31T00:30:00Z", "2027-10-31T01:30:00Z", "2027-03-28T00:59:00Z", "2027-03-28T01:00:00Z", "2026-11-25T23:00:00Z", "2026-11-26T22:59:59.999Z"];
    const all = () => at.map((now) => Object.values(RULES).map((r) => text(ofRule(r, new Date(now)))));
    const paris = all();
    for (const tz of ["America/New_York", "Pacific/Kiritimati", "UTC"]) {
      process.env.TZ = tz;
      expect(all(), tz).toEqual(paris);
    }
  });
});

describe("minuit, à la milliseconde", () => {
  it("créneau du soir qui finit à minuit : en cours jusqu'au bout, puis à venir le soir suivant (jamais « terminé » à 00:00)", () => {
    const evening = RULES["soir 22:00–24:00"]!;
    expect(text(ofRule(evening, new Date("2026-11-26T22:59:59.999Z")))).toEqual(["22:00–minuit live"]);
    expect(text(ofRule(evening, new Date("2026-11-26T23:00:00Z")))).toEqual(["22:00–minuit upcoming"]);
  });

  it("créneau unique fini à minuit pile : plus rien le lendemain", () => {
    const once = rule({ frequency: "once", startDate: "2026-11-26", endDate: "2026-11-26", endTime: "24:00" });
    expect(text(ofRule(once, new Date("2026-11-26T22:59:59.999Z")))).toEqual(["18:00–minuit live"]);
    expect(ofRule(once, new Date("2026-11-26T23:00:00Z"))).toEqual([]);
  });

  it("parti hier soir (dimanche, semaine d'avant), fini ce lundi matin", () => {
    const once = rule({ frequency: "once", startDate: "2026-11-29", endDate: "2026-11-30", startTime: "20:00", endTime: "06:00" });
    expect(text(ofRule(once, new Date("2026-11-29T23:00:00Z")))).toEqual(["00:00–06:00 live"]);
    expect(text(ofRule(once, new Date("2026-11-30T04:59:59.999Z")))).toEqual(["00:00–06:00 live"]);
    expect(text(ofRule(once, new Date("2026-11-30T05:00:00Z")))).toEqual(["00:00–06:00 past"]);
  });

  it("diffusion pas encore envoyée commencée hier soir : toujours « en préparation » après minuit", () => {
    const interval = { start: new Date("2026-11-26T22:50:00Z"), end: new Date("2026-11-27T00:00:00Z") };
    expect(text(todayBlocks(() => [interval], new Date("2026-11-26T23:05:00Z"), true))).toEqual(["00:00–01:00 preparing"]);
  });
});

describe("nuits du changement d'heure", () => {
  it("octobre : diffusion du premier 02:30 au second 02:10 en cours pendant les 40 minutes réelles", () => {
    const interval = { start: new Date("2027-10-31T00:30:00Z"), end: new Date("2027-10-31T01:10:00Z") };
    const phase = (now: string) => todayBlocks(() => [interval], new Date(now)).map((b) => b.phase);
    expect(phase("2027-10-31T00:29:59Z")).toEqual(["upcoming"]);
    expect(phase("2027-10-31T00:59:00Z")).toEqual(["live"]);
    expect(phase("2027-10-31T01:09:59Z")).toEqual(["live"]);
    expect(phase("2027-10-31T01:10:00Z")).toEqual(["past"]);
  });

  it("mars : la dernière minute avant le saut et la première après", () => {
    const r = RULES["à cheval 01:30–03:30"]!;
    expect(text(ofRule(r, new Date("2027-03-28T00:29:59Z")))).toEqual(["01:30–03:30 upcoming"]);
    expect(text(ofRule(r, new Date("2027-03-28T00:59:59Z")))).toEqual(["01:30–03:30 live"]);
    expect(text(ofRule(r, new Date("2027-03-28T01:29:59Z")))).toEqual(["01:30–03:30 live"]);
    expect(text(ofRule(r, new Date("2027-03-28T01:30:00Z")))).toEqual(["01:30–03:30 past"]);
  });
});
