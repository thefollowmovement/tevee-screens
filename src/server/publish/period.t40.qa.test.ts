// QA T40 tour 2 : l'arrondi à la minute est maintenant fait à un seul endroit
// (`repeatedHourSeason`). Alertes (`formatPeriodDate`) et diffusion express
// (`formatExpressMoment`) comparées à une autre source, les règles de fuseau du
// moteur JavaScript, avec des secondes, chaque année jusqu'à la limite de saisie.
import { describe, expect, it } from "vitest";
import { formatExpressMoment } from "@/server/express/display";
import { formatPeriodDate, parseParisInput, repeatedHourSeason } from "./period";

const offsetFormat = new Intl.DateTimeFormat("en", { timeZone: "Europe/Paris", timeZoneName: "longOffset" });
const offset = (at: Date) => offsetFormat.formatToParts(at).find((p) => p.type === "timeZoneName")!.value;

const lastSunday = (year: number, month: number) => {
  const last = new Date(Date.UTC(year, month + 1, 0));
  return Date.UTC(year, month, last.getUTCDate() - last.getUTCDay());
};
const HOUR = 3_600_000;
const YEARS = Array.from({ length: 14 }, (_, i) => 2024 + i);

describe("heure répétée d'octobre, avec des secondes", () => {
  it.each(YEARS)("%i : 00:00–01:00 UTC = été, 01:00–02:00 UTC = hiver, rien autour ; alertes et express d'accord", (year) => {
    const change = lastSunday(year, 9) + HOUR; // 01:00 UTC
    const edges = [-HOUR - 1, -HOUR, -HOUR + 1, -1, 0, 1, HOUR - 1, HOUR, HOUR + 1];
    const inside = Array.from({ length: 60 }, (_, i) => -HOUR + i * 2 * 60_000 + i * 997);
    for (const delta of [...edges, ...inside]) {
      const at = new Date(change + delta);
      const repeated = delta >= -HOUR && delta < HOUR;
      const expected = repeated ? (offset(at) === "GMT+02:00" ? "summer" : "winter") : null;
      expect(repeatedHourSeason(at), at.toISOString()).toBe(expected);
      const suffix = { summer: /\(heure d'été\)$/, winter: /\(heure d'hiver\)$/ };
      for (const text of [formatPeriodDate(at), formatExpressMoment(at, at)]) {
        if (expected) expect(text, at.toISOString()).toMatch(suffix[expected]);
        else expect(text, at.toISOString()).not.toContain("heure d'");
      }
      const en = [formatPeriodDate(at, "en"), formatExpressMoment(at, at, "en")];
      for (const text of en) {
        if (expected) expect(text, at.toISOString()).toContain(`(${expected} time)`);
        else expect(text, at.toISOString()).not.toMatch(/summer|winter/);
      }
    }
  });

  it.each(YEARS)("%i : passage à l'heure d'été de mars, jamais de précision", (year) => {
    const change = lastSunday(year, 2) + HOUR;
    for (let delta = -2 * HOUR; delta <= 2 * HOUR; delta += 433_777) {
      expect(repeatedHourSeason(new Date(change + delta))).toBeNull();
    }
  });

  it("02:30 saisi (première fois) puis réaffiché : heure d'été, avec ou sans secondes", () => {
    const parsed = parseParisInput("2026-10-25T02:30", "début");
    if (!parsed.ok || !parsed.date) throw new Error("saisie refusée");
    for (const seconds of [0, 1, 59.999]) {
      expect(formatPeriodDate(new Date(parsed.date.getTime() + seconds * 1000))).toBe("25/10/2026 02:30 (heure d'été)");
    }
  });
});
