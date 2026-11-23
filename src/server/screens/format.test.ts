// Textes de durées et d'heures de la page « Mes écrans », y compris les nuits
// de changement d'heure (29 mars et 25 octobre 2026, Europe/Paris).
import { describe, expect, it } from "vitest";
import { formatCaptureTime, formatDuration, formatLastContact, offlineDuration } from "./format";

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;

describe("formatDuration", () => {
  it.each([
    [0, "moins d'une minute"],
    [59_999, "moins d'une minute"],
    [MIN, "1 min"],
    [3 * MIN + 59_000, "3 min"],
    [10 * MIN + 1_000, "10 min"],
    [59 * MIN, "59 min"],
    [H, "1 h"],
    [H + 5 * MIN, "1 h 05"],
    [2 * H, "2 h"],
    [2 * H + 30 * MIN, "2 h 30"],
    [23 * H + 59 * MIN, "23 h 59"],
    [D, "1 jour"],
    [D + 23 * H, "1 jour"],
    [2 * D, "2 jours"],
    [15 * D + 3 * H, "15 jours"],
  ])("%i ms → %s", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });

  it("valeur invalide : pas de NaN affiché", () => {
    expect(formatDuration(Number.NaN)).toBe("moins d'une minute");
  });
});

describe("formatLastContact", () => {
  const now = new Date("2026-11-20T10:00:00Z");
  it.each([
    [null, "jamais"],
    [new Date(Number.NaN), "jamais"],
    [new Date(now.getTime() - 20_000), "à l'instant"],
    [new Date(now.getTime() + 60_000), "à l'instant"],
    [new Date(now.getTime() + 6 * MIN), "heure inconnue"],
    [new Date(now.getTime() - 3 * MIN), "il y a 3 min"],
    [new Date(now.getTime() - 2 * H), "il y a 2 h"],
    [new Date(now.getTime() - 3 * D), "il y a 3 jours"],
  ])("%s → %s", (lastSeen, expected) => {
    expect(formatLastContact(lastSeen, now)).toBe(expected);
  });
});

describe("offlineDuration autour des changements d'heure (durée réelle, pas l'heure murale)", () => {
  it("29 mars 2026 : de 01:30 (heure d'hiver) à 03:30 (heure d'été) = 1 h réelle", () => {
    // 01:30 CET = 00:30 UTC ; 03:30 CEST = 01:30 UTC.
    const lastSeen = new Date("2026-03-29T00:30:00Z");
    const now = new Date("2026-03-29T01:30:00Z");
    expect(offlineDuration(lastSeen, now)).toBe("1 h");
  });

  it("25 octobre 2026 : de 02:30 (heure d'été) à 02:30 (heure d'hiver) = 1 h réelle", () => {
    // 02:30 CEST = 00:30 UTC ; 02:30 CET = 01:30 UTC (même heure affichée).
    const lastSeen = new Date("2026-10-25T00:30:00Z");
    const now = new Date("2026-10-25T01:30:00Z");
    expect(offlineDuration(lastSeen, now)).toBe("1 h");
  });

  it("25 octobre 2026 : de 23:00 la veille à 02:00 (heure d'hiver) = 4 h réelles, pas 3", () => {
    const lastSeen = new Date("2026-10-24T21:00:00Z"); // 23:00 CEST
    const now = new Date("2026-10-25T01:00:00Z"); // 02:00 CET (après le retour en arrière)
    expect(offlineDuration(lastSeen, now)).toBe("4 h");
  });

  it("jamais vu ou date dans le futur : durée inconnue", () => {
    const now = new Date("2026-11-20T10:00:00Z");
    expect(offlineDuration(null, now)).toBeNull();
    expect(offlineDuration(new Date(now.getTime() + H), now)).toBeNull();
  });
});

describe("formatCaptureTime (heure de Paris)", () => {
  const now = new Date("2026-11-20T17:00:00Z"); // 18:00 à Paris

  it("aujourd'hui : l'heure seule", () => {
    expect(formatCaptureTime(new Date("2026-11-20T16:58:00Z"), now)).toBe("17:58");
  });

  it("hier, puis plus ancien", () => {
    expect(formatCaptureTime(new Date("2026-11-19T16:58:00Z"), now)).toBe("hier à 17:58");
    expect(formatCaptureTime(new Date("2026-11-18T16:58:00Z"), now)).toBe("18 nov. à 17:58");
  });

  it("minuit à Paris (23:30 UTC = 00:30 le lendemain) : c'est aujourd'hui", () => {
    const at = new Date("2026-11-19T23:30:00Z");
    expect(formatCaptureTime(at, now)).toBe("00:30");
  });

  it("29 mars 2026 : 01:30 UTC s'affiche 03:30 (heure d'été)", () => {
    const at = new Date("2026-03-29T01:30:00Z");
    expect(formatCaptureTime(at, new Date("2026-03-29T08:00:00Z"))).toBe("03:30");
    expect(formatCaptureTime(new Date("2026-03-29T00:59:00Z"), new Date("2026-03-29T08:00:00Z"))).toBe("01:59");
  });

  it("25 octobre 2026 : 00:30 UTC et 01:30 UTC s'affichent tous deux 02:30", () => {
    const now = new Date("2026-10-25T08:00:00Z");
    expect(formatCaptureTime(new Date("2026-10-25T00:30:00Z"), now)).toBe("02:30");
    expect(formatCaptureTime(new Date("2026-10-25T01:30:00Z"), now)).toBe("02:30");
  });

  it("« hier » franchit le changement d'heure (journée de 23 h ou 25 h)", () => {
    expect(formatCaptureTime(new Date("2026-03-28T22:00:00Z"), new Date("2026-03-29T20:30:00Z"))).toBe("hier à 23:00");
    expect(formatCaptureTime(new Date("2026-10-24T21:30:00Z"), new Date("2026-10-25T21:30:00Z"))).toBe("hier à 23:30");
  });
});
