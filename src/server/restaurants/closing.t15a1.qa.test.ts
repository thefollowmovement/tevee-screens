// QA T15a1 : cas limites de nextClosing — bornes exactes (5 min, 05:59/06:00),
// fermeture à 00:00, nuits de changement d'heure 2026 et 2027, entrées invalides.
import { describe, expect, it } from "vitest";
import { commercialDayOf, nextClosing } from "./closing";

const at = (iso: string) => new Date(iso);
const open = (iso: string) => ({ kind: "open", endsAt: at(iso) });
const CLOSED = { kind: "closed" };
const NOT_SET = { kind: "not_set" };

describe("QA bornes exactes", () => {
  it("5 min pile : ouvert ; 5 min moins 1 ms : fermé ; pile à l'heure : fermé", () => {
    // Hiver : 22:30 Paris = 21:30Z.
    expect(nextClosing("22:30", at("2026-11-25T21:25:00.000Z"))).toEqual(open("2026-11-25T21:30:00Z"));
    expect(nextClosing("22:30", at("2026-11-25T21:25:00.001Z"))).toEqual(CLOSED);
    expect(nextClosing("22:30", at("2026-11-25T21:30:00Z"))).toEqual(CLOSED);
  });

  it("fermeture 01:30 : à 05:59:59 fermé (même jour commercial), à 06:00:00 ouvert jusqu'à la nuit suivante", () => {
    expect(nextClosing("01:30", at("2026-11-26T04:59:59Z"))).toEqual(CLOSED);
    expect(nextClosing("01:30", at("2026-11-26T05:00:00Z"))).toEqual(open("2026-11-27T00:30:00Z"));
  });

  it("commercialDayOf : 05:59 = veille, 06:00 = jour même (hiver et été)", () => {
    expect(commercialDayOf(at("2026-11-26T04:59:00Z"))).toBe("2026-11-25");
    expect(commercialDayOf(at("2026-11-26T05:00:00Z"))).toBe("2026-11-26");
    expect(commercialDayOf(at("2026-07-14T03:59:00Z"))).toBe("2026-07-13");
    expect(commercialDayOf(at("2026-07-14T04:00:00Z"))).toBe("2026-07-14");
    // Passage d'année.
    expect(commercialDayOf(at("2027-01-01T04:30:00Z"))).toBe("2026-12-31");
  });

  it("fermeture 00:00 : vue à 23:00, ouvert jusqu'à minuit ; vue à 00:30, fermé ; vue à 06:00, ouvert jusqu'au minuit suivant", () => {
    expect(nextClosing("00:00", at("2026-11-25T22:00:00Z"))).toEqual(open("2026-11-25T23:00:00Z"));
    expect(nextClosing("00:00", at("2026-11-25T23:30:00Z"))).toEqual(CLOSED);
    expect(nextClosing("00:00", at("2026-11-26T05:00:00Z"))).toEqual(open("2026-11-26T23:00:00Z"));
  });

  it("fermeture 05:59 : vue à 06:00, ferme le lendemain à 05:59 ; vue à 05:55, fermé", () => {
    expect(nextClosing("05:59", at("2026-11-26T05:00:00Z"))).toEqual(open("2026-11-27T04:59:00Z"));
    expect(nextClosing("05:59", at("2026-11-27T04:55:00Z"))).toEqual(CLOSED);
    expect(nextClosing("05:59", at("2026-11-27T04:54:00Z"))).toEqual(open("2026-11-27T04:59:00Z"));
  });

  it("fermeture 06:00 (T15d, confirmé par Mehdi) : le lendemain matin, plus jamais « fermé » toute la journée", () => {
    // 06:00 termine le jour commercial en cours (lendemain calendaire).
    for (const iso of ["2026-11-25T05:00:00Z", "2026-11-25T12:00:00Z", "2026-11-25T22:00:00Z", "2026-11-26T04:50:00Z"]) {
      expect(nextClosing("06:00", at(iso))).toEqual(open("2026-11-26T05:00:00Z"));
    }
    // Moins de 5 minutes avant 06:00 : fermé, puis ouvert de nouveau à 06:00.
    expect(nextClosing("06:00", at("2026-11-26T04:55:00.001Z"))).toEqual(CLOSED);
    expect(nextClosing("06:00", at("2026-11-26T05:00:00Z"))).toEqual(open("2026-11-27T05:00:00Z"));
  });

  it("fermeture 23:59 : vue à 23:54 ouvert, 23:55 fermé", () => {
    expect(nextClosing("23:59", at("2026-11-25T22:54:00Z"))).toEqual(open("2026-11-25T22:59:00Z"));
    expect(nextClosing("23:59", at("2026-11-25T22:55:00Z"))).toEqual(CLOSED);
  });
});

describe("QA entrées invalides : « pas remplie », jamais une exception", () => {
  it.each([["24:00"], ["7:30"], ["07:60"], ["07:30:00"], [""], [" 07:30"], ["07h30"]])("« %s »", (value) => {
    expect(nextClosing(value, at("2026-11-25T12:00:00Z"))).toEqual(NOT_SET);
  });

  it("null, undefined, non textuel", () => {
    expect(nextClosing(null, at("2026-11-25T12:00:00Z"))).toEqual(NOT_SET);
    expect(nextClosing(undefined, at("2026-11-25T12:00:00Z"))).toEqual(NOT_SET);
    expect(nextClosing(2230 as unknown as string, at("2026-11-25T12:00:00Z"))).toEqual(NOT_SET);
  });
});

describe("QA passage à l'heure d'été 2027 (dimanche 28 mars, 02:00 → 03:00)", () => {
  it("fermeture 02:30, vue le samedi 23:00 : ferme à 03:00 heure d'été (01:00Z)", () => {
    expect(nextClosing("02:30", at("2027-03-27T22:00:00Z"))).toEqual(open("2027-03-28T01:00:00Z"));
  });

  it("fermeture 02:30, vue à 01:50 (heure d'hiver) : ouvert jusqu'à 03:00 ; vue à 01:56 : fermé (4 min)", () => {
    expect(nextClosing("02:30", at("2027-03-28T00:50:00Z"))).toEqual(open("2027-03-28T01:00:00Z"));
    expect(nextClosing("02:30", at("2027-03-28T00:56:00Z"))).toEqual(CLOSED);
  });

  it("fermeture 02:00 (heure sautée elle aussi) : 03:00 ; fermeture 03:00 : 03:00 aussi", () => {
    expect(nextClosing("02:00", at("2027-03-27T22:00:00Z"))).toEqual(open("2027-03-28T01:00:00Z"));
    expect(nextClosing("03:00", at("2027-03-27T22:00:00Z"))).toEqual(open("2027-03-28T01:00:00Z"));
    expect(nextClosing("01:59", at("2027-03-27T22:00:00Z"))).toEqual(open("2027-03-28T00:59:00Z"));
  });

  it("ce dimanche, la journée commerciale bascule à 06:00 heure d'été (04:00Z)", () => {
    expect(commercialDayOf(at("2027-03-28T03:59:00Z"))).toBe("2027-03-27");
    expect(commercialDayOf(at("2027-03-28T04:00:00Z"))).toBe("2027-03-28");
    expect(nextClosing("22:00", at("2027-03-28T04:00:00Z"))).toEqual(open("2027-03-28T20:00:00Z"));
  });

  it("fermeture 02:30 vue le dimanche midi : la nuit du lundi (02:30 heure d'été, 00:30Z)", () => {
    expect(nextClosing("02:30", at("2027-03-28T10:00:00Z"))).toEqual(open("2027-03-29T00:30:00Z"));
  });
});

describe("QA retour à l'heure d'hiver 2027 (dimanche 31 octobre, 03:00 → 02:00)", () => {
  it("fermeture 02:30, vue le samedi 23:00 : première occurrence (02:30 heure d'été = 00:30Z)", () => {
    expect(nextClosing("02:30", at("2027-10-30T21:00:00Z"))).toEqual(open("2027-10-31T00:30:00Z"));
  });

  it("vue pendant l'heure répétée (02:10 la 2e fois, 01:10Z) : la 1re occurrence est passée → fermé", () => {
    expect(nextClosing("02:30", at("2027-10-31T01:10:00Z"))).toEqual(CLOSED);
  });

  it("fermeture 03:00 ce dimanche : 03:00 heure d'hiver (02:00Z) ; 01:30 : 01:30 heure d'été (23:30Z la veille)", () => {
    expect(nextClosing("03:00", at("2027-10-30T21:00:00Z"))).toEqual(open("2027-10-31T02:00:00Z"));
    expect(nextClosing("01:30", at("2027-10-30T21:00:00Z"))).toEqual(open("2027-10-30T23:30:00Z"));
  });

  it("ce dimanche, la journée commerciale bascule à 06:00 heure d'hiver (05:00Z)", () => {
    expect(commercialDayOf(at("2027-10-31T04:59:00Z"))).toBe("2027-10-30");
    expect(commercialDayOf(at("2027-10-31T05:00:00Z"))).toBe("2027-10-31");
    expect(nextClosing("22:00", at("2027-10-31T05:00:00Z"))).toEqual(open("2027-10-31T21:00:00Z"));
  });
});

describe("QA nuits de changement d'heure 2026 (rappel avec `now` pendant la nuit)", () => {
  it("29 mars 2026 : fermeture 02:30 vue à 01:30 heure d'hiver (00:30Z) → 03:00 heure d'été (01:00Z)", () => {
    expect(nextClosing("02:30", at("2026-03-29T00:30:00Z"))).toEqual(open("2026-03-29T01:00:00Z"));
  });

  it("25 octobre 2026 : fermeture 02:30 vue à 02:00 heure d'été (00:00Z) → 00:30Z", () => {
    expect(nextClosing("02:30", at("2026-10-25T00:00:00Z"))).toEqual(open("2026-10-25T00:30:00Z"));
  });

  it("l'heure sautée compte : fermeture 05:00 vue le samedi 28 mars 2026 à 23:00 → 05:00 heure d'été (03:00Z), 5 h réelles", () => {
    const r = nextClosing("05:00", at("2026-03-28T22:00:00Z"));
    expect(r).toEqual(open("2026-03-29T03:00:00Z"));
  });
});
