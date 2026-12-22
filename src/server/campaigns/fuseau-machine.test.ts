// Les calculs des campagnes ne dépendent pas du fuseau de la machine.
// vitest.config.ts impose TZ=Europe/Paris : ce fichier change le fuseau du
// processus pendant ses tests (Node relit process.env.TZ à chaque changement)
// et vérifie qu'il a réellement changé.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeRule } from "@/test-utils/campaign-rules";
import { describeCampaign } from "./describe";
import { campaignState, formatCampaignState, occurrences } from "./occurrences";
import { toXiboSchedule } from "./xibo-schedule";

/** Décalage (minutes, sens de getTimezoneOffset) attendu au 1er juillet 2026 à midi UTC. */
const ZONES = [
  { zone: "Pacific/Kiritimati", julyOffset: -14 * 60 },
  { zone: "America/New_York", julyOffset: 4 * 60 },
] as const;

const JULY = new Date("2026-07-01T12:00:00Z");

for (const { zone, julyOffset } of ZONES) {
  describe(`fuseau de la machine : ${zone}`, () => {
    const previous = process.env.TZ;
    beforeAll(() => {
      process.env.TZ = zone;
    });
    afterAll(() => {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    });

    it("le fuseau du processus a réellement changé", () => {
      expect(JULY.getTimezoneOffset()).toBe(julyOffset);
    });

    it("toXiboSchedule : heures murales de Paris inchangées", () => {
      expect(toXiboSchedule(makeRule({ frequency: "weekdays", weekdays: [7, 6] }))).toMatchObject({
        fromDt: "2026-12-05 18:00:00",
        toDt: "2026-12-05 20:00:00",
        recurrenceRepeatsOn: [6, 7],
        recurrenceRange: "2026-12-31 23:59:59",
      });
    });

    it("occurrences autour du 25/10/2026 : 18:00 à Paris avant et après le changement d'heure", () => {
      const rule = makeRule({ startDate: "2026-01-01", endDate: null });
      const list = occurrences(rule, new Date("2026-10-24T00:00:00Z"), new Date("2026-10-27T00:00:00Z"));
      expect(list.map((o) => [o.start.toISOString(), o.end.toISOString()])).toEqual([
        ["2026-10-24T16:00:00.000Z", "2026-10-24T18:00:00.000Z"],
        ["2026-10-25T17:00:00.000Z", "2026-10-25T19:00:00.000Z"],
        ["2026-10-26T17:00:00.000Z", "2026-10-26T19:00:00.000Z"],
      ]);
      const allDay = makeRule({ allDay: true, startTime: null, endTime: null, startDate: "2026-10-25", endDate: "2026-10-25" });
      const [day] = occurrences(allDay, new Date("2026-10-01T00:00:00Z"), new Date("2026-11-01T00:00:00Z"));
      expect((day!.end.getTime() - day!.start.getTime()) / 3_600_000).toBe(25);
    });

    it("formatCampaignState : « Prochaine : … » en heure de Paris", () => {
      const once = makeRule({ frequency: "once", startDate: "2026-11-22", endDate: "2026-11-22", startTime: "10:00", endTime: "12:00" });
      const state = campaignState(once, "active", new Date("2026-11-20T12:00:00Z"));
      expect(formatCampaignState(state)).toBe("Prochaine\u00a0: dim. 22 nov. 10:00");
      // 23:30 à Paris : déjà le lendemain à Kiritimati, encore la veille à New York.
      const late = makeRule({ startTime: "23:30", endTime: "24:00" });
      expect(formatCampaignState(campaignState(late, "active", new Date("2026-12-01T12:00:00Z")))).toBe(
        "Prochaine\u00a0: mar. 1 déc. 23:30",
      );
    });

    it("describeCampaign : même phrase", () => {
      expect(describeCampaign(makeRule(), { screenNames: ["Comptoir", "Terrasse"] })).toBe(
        "Tous les jours de 18:00 à 20:00, du mardi 1er décembre 2026 au jeudi 31 décembre 2026, sur Comptoir et Terrasse, à la place du contenu habituel.",
      );
    });
  });
}
