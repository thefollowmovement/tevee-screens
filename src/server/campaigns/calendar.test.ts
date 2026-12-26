import { describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { parisInstant, parisInstants } from "./calendar";
import { campaignState } from "./occurrences";

describe("parisInstant : heure sautée ou saisie invalide", () => {
  it("heure sautée (28/03/2027 02:30) : repli documenté sur 03:00", () => {
    expect(parisInstants("2027-03-28", "02:30")).toEqual([]);
    expect(parisInstant("2027-03-28", "02:30").toISOString()).toBe("2027-03-28T01:00:00.000Z");
  });

  it("saisie invalide : erreur claire, pas de repli silencieux", () => {
    for (const [day, time] of [
      ["1999-12-31", "18:00"],
      ["2026-02-30", "18:00"],
      ["2026-12-01", "25:00"],
      ["01/12/2026", "18:00"],
    ] as const) {
      expect(() => parisInstant(day, time)).toThrow(/Règle de campagne invalide.*validateCampaignRule/);
    }
  });

  it("règle d'avant 2000 venue de la base : campaignState lève une erreur explicite", () => {
    const rule = makeRule({ startDate: "1999-12-01", endDate: "1999-12-31" });
    expect(() => campaignState(rule, "active", new Date("2026-11-25T10:00:00Z"))).toThrow(/Règle de campagne invalide/);
  });
});
