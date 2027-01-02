// T16a : dates, heures et nombres selon la langue. Heure TOUJOURS de Paris,
// y compris autour des changements d'heure (dernier dimanche de mars et
// d'octobre). Le fuseau est donné explicitement à Intl (vérifié à la main
// avec TZ=America/New_York : mêmes résultats).
import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, formatNumber, formatTime, formatWallTime } from "./format";

const NBSP = "\u00a0";
const at = (iso: string) => new Date(iso);

describe("formatDateTime", () => {
  it("exemple du ticket : 27 novembre 2026, 18:00 à Paris (17:00 UTC, heure d'hiver)", () => {
    expect(formatDateTime("fr", at("2026-11-27T17:00:00Z"))).toBe("27 nov. 2026, 18:00");
    expect(formatDateTime("en", at("2026-11-27T17:00:00Z"))).toBe(`Nov 27, 2026, 6:00${NBSP}PM`);
  });

  it("heure d'été : UTC + 2", () => {
    expect(formatDateTime("fr", at("2026-07-14T20:05:00Z"))).toBe("14 juil. 2026, 22:05");
    expect(formatDateTime("en", at("2026-07-14T20:05:00Z"))).toBe(`Jul 14, 2026, 10:05${NBSP}PM`);
  });

  it("minuit et midi en anglais : 12:00 AM / 12:00 PM ; jour de Paris (pas celui d'UTC)", () => {
    expect(formatDateTime("en", at("2026-12-31T23:00:00Z"))).toBe(`Jan 1, 2027, 12:00${NBSP}AM`);
    expect(formatDateTime("fr", at("2026-12-31T23:00:00Z"))).toBe("1 janv. 2027, 00:00");
    expect(formatDateTime("en", at("2026-12-31T11:00:00Z"))).toBe(`Dec 31, 2026, 12:00${NBSP}PM`);
  });

  it("passage à l'heure d'été (dimanche 29 mars 2026) : 01:59 puis 03:00, jamais 02:xx", () => {
    expect(formatDateTime("fr", at("2026-03-29T00:59:00Z"))).toBe("29 mars 2026, 01:59");
    expect(formatDateTime("fr", at("2026-03-29T01:00:00Z"))).toBe("29 mars 2026, 03:00");
    expect(formatDateTime("en", at("2026-03-29T00:59:00Z"))).toBe(`Mar 29, 2026, 1:59${NBSP}AM`);
    expect(formatDateTime("en", at("2026-03-29T01:00:00Z"))).toBe(`Mar 29, 2026, 3:00${NBSP}AM`);
  });

  it("retour à l'heure d'hiver (dimanche 25 octobre 2026) : 02:30 vu deux fois, à une heure d'écart", () => {
    expect(formatDateTime("fr", at("2026-10-25T00:30:00Z"))).toBe("25 oct. 2026, 02:30");
    expect(formatDateTime("fr", at("2026-10-25T01:30:00Z"))).toBe("25 oct. 2026, 02:30");
    expect(formatDateTime("fr", at("2026-10-25T02:30:00Z"))).toBe("25 oct. 2026, 03:30");
    expect(formatDateTime("en", at("2026-10-25T00:30:00Z"))).toBe(`Oct 25, 2026, 2:30${NBSP}AM`);
    expect(formatDateTime("en", at("2026-10-25T01:30:00Z"))).toBe(`Oct 25, 2026, 2:30${NBSP}AM`);
  });

  it("passage de 2027 (28 mars, 31 octobre) : même règle", () => {
    expect(formatTime("fr", at("2027-03-28T01:00:00Z"))).toBe("03:00");
    expect(formatTime("en", at("2027-10-31T01:00:00Z"))).toBe(`2:00${NBSP}AM`);
  });

  it("date invalide → texte vide (jamais « Invalid Date »)", () => {
    for (const locale of ["fr", "en"] as const) {
      expect(formatDateTime(locale, new Date(Number.NaN))).toBe("");
      expect(formatDate(locale, new Date("x"))).toBe("");
      expect(formatTime(locale, new Date(Number.NaN))).toBe("");
    }
  });
});

describe("formatDate / formatTime", () => {
  it("jour de Paris (23:30 UTC le 31 mars = 1er avril à Paris)", () => {
    expect(formatDate("fr", at("2026-03-31T23:30:00Z"))).toBe("1 avr. 2026");
    expect(formatDate("en", at("2026-03-31T23:30:00Z"))).toBe("Apr 1, 2026");
  });

  it("heure seule : 24 h en français (deux chiffres), 12 h en anglais", () => {
    expect(formatTime("fr", at("2026-11-27T07:05:00Z"))).toBe("08:05");
    expect(formatTime("en", at("2026-11-27T07:05:00Z"))).toBe(`8:05${NBSP}AM`);
  });
});

describe("formatWallTime (heure déjà exprimée à Paris, ex. heure de fermeture)", () => {
  it.each([
    ["00:00", "00:00", `12:00${NBSP}AM`],
    ["01:30", "01:30", `1:30${NBSP}AM`],
    ["06:00", "06:00", `6:00${NBSP}AM`],
    ["12:00", "12:00", `12:00${NBSP}PM`],
    ["23:59", "23:59", `11:59${NBSP}PM`],
  ])("%s → %s / %s", (wall, frText, enText) => {
    expect(formatWallTime("fr", wall)).toBe(frText);
    expect(formatWallTime("en", wall)).toBe(enText);
  });

  it("pas une heure valide → rendu tel quel", () => {
    for (const value of ["24:00", "9:00", "", "ab:cd", "12:60"]) {
      expect(formatWallTime("en", value)).toBe(value);
    }
  });

  it("indépendant des changements d'heure (aucun fuseau appliqué)", () => {
    expect(formatWallTime("fr", "02:30")).toBe("02:30");
    expect(formatWallTime("en", "02:30")).toBe(`2:30${NBSP}AM`);
  });
});

describe("formatNumber", () => {
  it("séparateurs de chaque langue", () => {
    expect(formatNumber("fr", 1234567.5)).toMatch(/^1[\u202f\u00a0 ]234[\u202f\u00a0 ]567,5$/);
    expect(formatNumber("en", 1234567.5)).toBe("1,234,567.5");
    expect(formatNumber("fr", 32)).toBe("32");
    expect(formatNumber("en", 0)).toBe("0");
  });
});
