// T15d : fermeture réglée pile à 06:00 (= le lendemain matin) et restaurants
// ouverts 24 h/24 (jamais « fermés »), y compris les nuits de changement
// d'heure 2026 (heure de Paris).
import { describe, expect, it } from "vitest";
import { nextClosing } from "./closing";

const at = (iso: string) => new Date(iso);
const open = (iso: string) => ({ kind: "open", endsAt: at(iso) });
const CLOSED = { kind: "closed" };
const ALL_DAY = { kind: "open_all_day" };

describe("fermeture à 06:00 : le 06:00 qui termine le jour commercial en cours", () => {
  it("vue à 06:00, à midi, à 23:00 et à 03:00 : ferme le 06:00 qui suit", () => {
    // Hiver (UTC+1) : 06:00 Paris = 05:00Z.
    expect(nextClosing("06:00", at("2026-11-26T05:00:00Z"))).toEqual(open("2026-11-27T05:00:00Z"));
    expect(nextClosing("06:00", at("2026-11-26T11:00:00Z"))).toEqual(open("2026-11-27T05:00:00Z"));
    expect(nextClosing("06:00", at("2026-11-26T22:00:00Z"))).toEqual(open("2026-11-27T05:00:00Z"));
    expect(nextClosing("06:00", at("2026-11-27T02:00:00Z"))).toEqual(open("2026-11-27T05:00:00Z"));
  });

  it("dans les 5 dernières minutes (05:55 – 05:59) : fermé", () => {
    expect(nextClosing("06:00", at("2026-11-27T04:56:00Z"))).toEqual(CLOSED);
  });

  it("nuit du 28 au 29 mars 2026 (passage à l'heure d'été) : fermeture à 06:00 heure d'été (04:00Z)", () => {
    // Samedi 28 mars 20:00 Paris (UTC+1) = 19:00Z.
    expect(nextClosing("06:00", at("2026-03-28T19:00:00Z"))).toEqual(open("2026-03-29T04:00:00Z"));
    // Dimanche 29 mars 01:30 (UTC+1, avant le saut) = 00:30Z.
    expect(nextClosing("06:00", at("2026-03-29T00:30:00Z"))).toEqual(open("2026-03-29T04:00:00Z"));
    // 03:30 heure d'été (UTC+2, après le saut) = 01:30Z.
    expect(nextClosing("06:00", at("2026-03-29T01:30:00Z"))).toEqual(open("2026-03-29T04:00:00Z"));
    // 05:56 heure d'été : fermé ; 06:00 heure d'été : ouvert jusqu'au lundi 06:00.
    expect(nextClosing("06:00", at("2026-03-29T03:56:00Z"))).toEqual(CLOSED);
    expect(nextClosing("06:00", at("2026-03-29T04:00:00Z"))).toEqual(open("2026-03-30T04:00:00Z"));
  });

  it("nuit du 24 au 25 octobre 2026 (passage à l'heure d'hiver) : fermeture à 06:00 heure d'hiver (05:00Z)", () => {
    // Samedi 24 octobre 20:00 Paris (UTC+2) = 18:00Z.
    expect(nextClosing("06:00", at("2026-10-24T18:00:00Z"))).toEqual(open("2026-10-25T05:00:00Z"));
    // 02:30 heure d'été (première occurrence) = 00:30Z ; 02:30 heure d'hiver (seconde) = 01:30Z.
    expect(nextClosing("06:00", at("2026-10-25T00:30:00Z"))).toEqual(open("2026-10-25T05:00:00Z"));
    expect(nextClosing("06:00", at("2026-10-25T01:30:00Z"))).toEqual(open("2026-10-25T05:00:00Z"));
    // 05:00 heure d'hiver (04:00Z) : encore ouvert ; 05:56 : fermé ; 06:00 : ouvert jusqu'au lundi.
    expect(nextClosing("06:00", at("2026-10-25T04:00:00Z"))).toEqual(open("2026-10-25T05:00:00Z"));
    expect(nextClosing("06:00", at("2026-10-25T04:56:00Z"))).toEqual(CLOSED);
    expect(nextClosing("06:00", at("2026-10-25T05:00:00Z"))).toEqual(open("2026-10-26T05:00:00Z"));
  });
});

describe("restaurant ouvert 24 h/24 : jamais « fermé »", () => {
  const nights = [
    // Nuit du 28 au 29 mars 2026, toutes les 15 minutes de 20:00Z à 08:00Z.
    { from: "2026-03-28T19:00:00Z", to: "2026-03-29T08:00:00Z" },
    // Nuit du 24 au 25 octobre 2026.
    { from: "2026-10-24T18:00:00Z", to: "2026-10-25T08:00:00Z" },
  ];

  it("aux deux nuits de changement d'heure, quelle que soit l'heure enregistrée (gardée mais ignorée)", () => {
    for (const { from, to } of nights) {
      for (let t = at(from).getTime(); t <= at(to).getTime(); t += 15 * 60_000) {
        for (const time of [null, "23:30", "01:30", "06:00", "02:30"]) {
          expect(nextClosing(time, new Date(t), true)).toEqual(ALL_DAY);
        }
      }
    }
  });

  it("décoché : l'heure enregistrée reprend effet", () => {
    expect(nextClosing("23:30", at("2026-11-26T17:00:00Z"), false)).toEqual(open("2026-11-26T22:30:00Z"));
  });
});
