// Règle « prochaine fermeture » (T15a1) : heure de Paris, journée commerciale
// qui bascule à 06:00, minimum de 5 minutes, changements d'heure.
import { describe, expect, it } from "vitest";
import { commercialDayOf, nextClosing } from "./closing";

/** Instant UTC lisible : « 2026-11-25T17:00:00Z ». */
const at = (iso: string) => new Date(iso);

describe("nextClosing — fermeture le soir (22:30), en hiver (Paris = UTC+1)", () => {
  it("à 18:00 : ouvert, ferme à 22:30 le jour même", () => {
    expect(nextClosing("22:30", at("2026-11-25T17:00:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-11-25T21:30:00Z"),
    });
  });

  it("à 22:27 (moins de 5 min avant) : fermé", () => {
    expect(nextClosing("22:30", at("2026-11-25T21:27:00Z"))).toEqual({ kind: "closed" });
  });

  it("à 22:25 pile (exactement 5 min avant) : encore ouvert", () => {
    expect(nextClosing("22:30", at("2026-11-25T21:25:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-11-25T21:30:00Z"),
    });
  });

  it("à 23:00 (déjà passée) : fermé, jusqu'à 06:00 le lendemain", () => {
    expect(nextClosing("22:30", at("2026-11-25T22:00:00Z"))).toEqual({ kind: "closed" });
    // 05:59 le lendemain : toujours le même jour commercial, toujours fermé.
    expect(nextClosing("22:30", at("2026-11-26T04:59:00Z"))).toEqual({ kind: "closed" });
    // 06:00 : nouveau jour commercial, fermeture le soir même.
    expect(nextClosing("22:30", at("2026-11-26T05:00:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-11-26T21:30:00Z"),
    });
  });
});

describe("nextClosing — fermeture après minuit (01:30)", () => {
  it("vue à 23:00 : ouvert, ferme le lendemain à 01:30", () => {
    expect(nextClosing("01:30", at("2026-11-25T22:00:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-11-26T00:30:00Z"),
    });
  });

  it("vue à 01:00 : ouvert, ferme la même nuit à 01:30", () => {
    expect(nextClosing("01:30", at("2026-11-26T00:00:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-11-26T00:30:00Z"),
    });
  });

  it("vue à 03:00 : fermé (la fermeture de la nuit est passée)", () => {
    expect(nextClosing("01:30", at("2026-11-26T02:00:00Z"))).toEqual({ kind: "closed" });
  });

  it("vue à 12:00 : ouvert, ferme la nuit suivante à 01:30", () => {
    expect(nextClosing("01:30", at("2026-11-26T11:00:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-11-27T00:30:00Z"),
    });
  });
});

describe("nextClosing — heure non remplie", () => {
  it.each([null, undefined, "", "25:00", "7:30", "22h30"])("%j : not_set", (value) => {
    expect(nextClosing(value, at("2026-11-25T17:00:00Z"))).toEqual({ kind: "not_set" });
  });
});

describe("nextClosing — passage à l'heure d'été (dimanche 29 mars 2026, 02:00 → 03:00)", () => {
  it("fermeture 02:30 (heure qui n'existe pas cette nuit-là) : vue le samedi à 23:00, ferme à 03:00 (premier instant qui existe)", () => {
    // Samedi 28/03 23:00 (UTC+1) → la fermeture tombe le dimanche 29/03 : 02:30 saute, 03:00 = 01:00 UTC.
    expect(nextClosing("02:30", at("2026-03-28T22:00:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-03-29T01:00:00Z"),
    });
    // 01:50 (UTC+1) : encore 10 min avant le saut → ouvert.
    expect(nextClosing("02:30", at("2026-03-29T00:50:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-03-29T01:00:00Z"),
    });
    // 01:57 (UTC+1) : 3 min avant 03:00 → fermé.
    expect(nextClosing("02:30", at("2026-03-29T00:57:00Z"))).toEqual({ kind: "closed" });
    // 03:10 (UTC+2) : passé → fermé.
    expect(nextClosing("02:30", at("2026-03-29T01:10:00Z"))).toEqual({ kind: "closed" });
  });

  it("fermeture 22:00 ce dimanche-là : 22:00 heure d'été (20:00 UTC)", () => {
    expect(nextClosing("22:00", at("2026-03-29T10:00:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-03-29T20:00:00Z"),
    });
  });

  it("le jour commercial bascule à 06:00 heure murale, même le jour du changement d'heure", () => {
    // 06:30 heure d'été = 04:30 UTC : déjà le dimanche (6 h « réelles » plus tôt, ce serait le samedi).
    expect(commercialDayOf(at("2026-03-29T04:30:00Z"))).toBe("2026-03-29");
    // 05:30 heure d'été = 03:30 UTC : encore le samedi.
    expect(commercialDayOf(at("2026-03-29T03:30:00Z"))).toBe("2026-03-28");
  });
});

describe("nextClosing — retour à l'heure d'hiver (dimanche 25 octobre 2026, 03:00 → 02:00)", () => {
  it("fermeture 02:30 (heure qui existe deux fois) : la première occurrence (02:30 heure d'été = 00:30 UTC)", () => {
    // Samedi 24/10 23:00 (UTC+2).
    expect(nextClosing("02:30", at("2026-10-24T21:00:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-10-25T00:30:00Z"),
    });
    // 02:10 heure d'été (00:10 UTC) : ouvert, ferme 20 min plus tard.
    expect(nextClosing("02:30", at("2026-10-25T00:10:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-10-25T00:30:00Z"),
    });
    // 02:10 la seconde fois (heure d'hiver, 01:10 UTC) : la fermeture (première occurrence) est passée.
    expect(nextClosing("02:30", at("2026-10-25T01:10:00Z"))).toEqual({ kind: "closed" });
  });

  it("fermeture 22:00 ce dimanche-là : 22:00 heure d'hiver (21:00 UTC)", () => {
    expect(nextClosing("22:00", at("2026-10-25T11:00:00Z"))).toEqual({
      kind: "open",
      endsAt: at("2026-10-25T21:00:00Z"),
    });
  });

  it("vue le samedi soir, une fermeture 22:00 est déjà passée", () => {
    expect(nextClosing("22:00", at("2026-10-24T21:00:00Z"))).toEqual({ kind: "closed" });
  });
});
