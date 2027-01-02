// T08b : saisie et affichage de la période d'un élément en heure de Paris,
// y compris les nuits de changement d'heure (dernier dimanche de mars et
// d'octobre).
import { describe, expect, it } from "vitest";
import { formatPeriod, formatPeriodDate, parisWallCandidates, parseParisInput, repeatedHourSeason, toParisInputValue } from "./period";

describe("période d'affichage en heure de Paris", () => {
  it("lit une heure murale de Paris, l'hiver (+01:00) comme l'été (+02:00), quel que soit le fuseau", () => {
    expect(parseParisInput("2026-01-15T09:30", "début")).toEqual({ ok: true, date: new Date("2026-01-15T08:30:00Z") });
    expect(parseParisInput("2026-07-14T09:30", "début")).toEqual({ ok: true, date: new Date("2026-07-14T07:30:00Z") });
    expect(parseParisInput("", "fin")).toEqual({ ok: true, date: null });
    expect(parseParisInput("   ", "fin")).toEqual({ ok: true, date: null });
  });

  it("refuse une saisie mal formée ou une date qui n'existe pas au calendrier", () => {
    for (const bad of ["2026-02-30T10:00", "2026-13-01T10:00", "2026-01-01T24:00", "demain", "2026-01-01 10:00", "2026-01-01T10:00:00Z"]) {
      const parsed = parseParisInput(bad, "début");
      expect(parsed.ok, bad).toBe(false);
      if (!parsed.ok) expect(parsed.message).toContain("date de début");
    }
  });

  it("passage à l'heure d'été (29 mars 2026) : 02:30 n'existe pas → refus clair ; 01:59 et 03:00 acceptés", () => {
    const gap = parseParisInput("2026-03-29T02:30", "fin");
    expect(gap.ok).toBe(false);
    if (!gap.ok) {
      expect(gap.message).toContain("29/03/2026 à 02:30 n'existe pas à Paris");
      expect(gap.message).toContain("fin de la période");
      expect(gap.message).not.toMatch(/UTC|GMT|\b\d{3}\b/);
    }
    expect(parseParisInput("2026-03-29T01:59", "début")).toEqual({ ok: true, date: new Date("2026-03-29T00:59:00Z") });
    expect(parseParisInput("2026-03-29T03:00", "début")).toEqual({ ok: true, date: new Date("2026-03-29T01:00:00Z") });
    expect(parisWallCandidates("2026-03-29T02:00")).toEqual([]);
    const start = parseParisInput("2026-03-29T02:00", "début");
    if (!start.ok) expect(start.message).toContain("pour le début de la période");
    expect(start.ok).toBe(false);
  });

  it("secondes « :00 » facultatives acceptées ; année avant 2000 (faute de frappe) → « pas valide », jamais un faux changement d'heure", () => {
    expect(parseParisInput("2026-07-14T09:30:00", "début")).toEqual({ ok: true, date: new Date("2026-07-14T07:30:00Z") });
    expect(parseParisInput("2026-10-25T02:30:00", "début")).toEqual({ ok: true, date: new Date("2026-10-25T00:30:00Z") });
    expect(parseParisInput("2026-07-14T09:30:15", "début").ok).toBe(false);
    for (const value of ["0026-05-01T10:00", "1999-12-31T23:59", "0026-03-29T02:30"]) {
      const parsed = parseParisInput(value, "fin");
      expect(parsed.ok, value).toBe(false);
      if (!parsed.ok) {
        expect(parsed.message, value).toContain("La date de fin de la période n'est pas valide");
        expect(parsed.message, value).not.toContain("heure d'été");
      }
    }
    expect(parseParisInput("2000-01-01T00:00", "début")).toEqual({ ok: true, date: new Date("1999-12-31T23:00:00Z") });
  });

  it("T08c : bornes 01/01/2000 00:00 – 31/12/2037 23:59 ; l'an 2000 / 2037 n'est cité que si c'est la vraie raison", () => {
    expect(parseParisInput("2037-12-31T23:59", "fin")).toEqual({ ok: true, date: new Date("2037-12-31T22:59:00Z") });
    expect(parseParisInput("2000-01-01T00:00", "début")).toEqual({ ok: true, date: new Date("1999-12-31T23:00:00Z") });
    for (const late of ["2038-01-01T00:00", "2038-01-01T00:00:00", "2040-06-01T12:00"]) {
      expect(parseParisInput(late, "fin"), late).toEqual({
        ok: false,
        message: "Les dates de la période d'affichage doivent être au plus tard le 31 décembre 2037.",
      });
    }
    for (const early of ["1970-01-01T01:00", "1999-12-31T23:59"]) {
      const parsed = parseParisInput(early, "début");
      expect(parsed, early).toEqual({
        ok: false,
        message: "La date de début de la période n'est pas valide\u00a0: choisissez une date à partir du 1er janvier 2000.",
      });
    }
    // 30 février, 13e mois, 24:00 : « n'existe pas », sans parler de l'an 2000 ni de 2037.
    for (const [value, shown] of [
      ["2026-02-30T10:00", "30/02/2026 à 10:00"],
      ["2026-13-01T10:00", "01/13/2026 à 10:00"],
      ["2026-01-01T24:00", "01/01/2026 à 24:00"],
    ] as const) {
      const parsed = parseParisInput(value, "fin");
      expect(parsed, value).toEqual({ ok: false, message: `La date de fin de la période n'est pas valide\u00a0: le ${shown} n'existe pas. Choisissez une autre date ou une autre heure.` });
    }
    // Saisie mal formée : message général, sans année.
    const garbled = parseParisInput("demain", "début");
    expect(garbled.ok).toBe(false);
    if (!garbled.ok) expect(garbled.message).not.toMatch(/2000|2037/);
    // Changement d'heure de mars inchangé : 02:30 n'existe pas, message dédié.
    const gap = parseParisInput("2027-03-28T02:30", "début");
    expect(gap.ok).toBe(false);
    if (!gap.ok) {
      expect(gap.message).toContain("28/03/2027 à 02:30 n'existe pas à Paris");
      expect(gap.message).not.toMatch(/2000|2037/);
    }
  });

  it("retour à l'heure d'hiver (25 octobre 2026) : 02:30 existe deux fois → la première (heure d'été) est retenue", () => {
    expect(parisWallCandidates("2026-10-25T02:30")).toEqual([
      new Date("2026-10-25T00:30:00Z"),
      new Date("2026-10-25T01:30:00Z"),
    ]);
    expect(parseParisInput("2026-10-25T02:30", "début")).toEqual({ ok: true, date: new Date("2026-10-25T00:30:00Z") });
    expect(parseParisInput("2026-10-25T03:00", "début")).toEqual({ ok: true, date: new Date("2026-10-25T02:00:00Z") });
  });

  it("affichage : même heure murale pour les deux instants d'octobre, précisée « heure d'été » / « heure d'hiver »", () => {
    const summer = new Date("2026-10-25T00:30:00Z");
    const winter = new Date("2026-10-25T01:30:00Z");
    expect(toParisInputValue(summer)).toBe("2026-10-25T02:30");
    expect(toParisInputValue(winter)).toBe("2026-10-25T02:30");
    expect(formatPeriodDate(summer)).toBe("25/10/2026 02:30 (heure d'été)");
    expect(formatPeriodDate(winter)).toBe("25/10/2026 02:30 (heure d'hiver)");
    // Avec des secondes (alerte, début de diffusion express) : même réponse (T40).
    for (const [iso, text, season] of [
      ["2026-10-25T00:00:00.001Z", "02:00 (heure d'été)", "summer"],
      ["2026-10-25T00:59:59.999Z", "02:59 (heure d'été)", "summer"],
      ["2026-10-25T01:00:00.001Z", "02:00 (heure d'hiver)", "winter"],
      ["2026-10-25T01:59:59.999Z", "02:59 (heure d'hiver)", "winter"],
      ["2026-10-25T02:00:30Z", "03:00", null],
    ] as const) {
      expect(formatPeriodDate(new Date(iso)), iso).toBe(`25/10/2026 ${text}`);
      expect(repeatedHourSeason(new Date(iso)), iso).toBe(season);
    }
    expect(repeatedHourSeason(new Date(Number.NaN))).toBeNull();
    // Hors de l'heure répétée : pas de précision.
    expect(formatPeriodDate(new Date("2026-03-29T01:00:00Z"))).toBe("29/03/2026 03:00");
    expect(toParisInputValue(new Date("2026-03-29T01:00:00Z"))).toBe("2026-03-29T03:00");
    expect(toParisInputValue(null)).toBe("");
  });

  it("aller-retour saisie → instant → saisie identique, autour des deux changements d'heure", () => {
    for (const value of [
      "2026-03-29T01:59",
      "2026-03-29T03:00",
      "2026-03-28T23:00",
      "2026-10-25T01:59",
      "2026-10-25T02:30",
      "2026-10-25T03:00",
      "2027-03-28T03:15",
      "2027-10-31T02:45",
      "2037-12-31T23:59",
    ]) {
      const parsed = parseParisInput(value, "début");
      expect(parsed.ok, value).toBe(true);
      if (parsed.ok) expect(toParisInputValue(parsed.date), value).toBe(value);
    }
  });

  it("période en clair", () => {
    const from = new Date("2026-03-29T01:00:00Z");
    const to = new Date("2026-10-25T01:30:00Z");
    expect(formatPeriod(null, null)).toBe("Tout le temps");
    expect(formatPeriod(from, null)).toBe("À partir du 29/03/2026 03:00");
    expect(formatPeriod(null, to)).toBe("Jusqu'au 25/10/2026 02:30 (heure d'hiver)");
    expect(formatPeriod(from, to)).toBe("Du 29/03/2026 03:00 au 25/10/2026 02:30 (heure d'hiver)");
  });
});
