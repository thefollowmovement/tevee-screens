// QA T10b2a, tour 2 : fin proposée par la page (`suggestedEnd`) et
// récapitulatif « à préciser » hors bornes. Règle vérifiée : ce que la page
// propose et ce que le récapitulatif annonce = ce que le serveur accepte.
import { describe, expect, it } from "vitest";
import { toParisInputValue } from "@/server/publish/period";
import { parseExpressEnd } from "./end-input";
import { suggestedEnd } from "./page-data";
import { endSummary } from "./recap";
import { validateExpressEnd } from "./rules";

const HOUR = 3_600_000;
const input = (fin: string, extra: Partial<{ dureeMinutes: string; heureFin: string; dateFin: string }> = {}) => ({
  fin,
  dureeMinutes: "",
  heureFin: "",
  dateFin: "",
  ...extra,
});

/** Ce que le formulaire enverrait avec les valeurs proposées, relu par le serveur. */
function serverReads(now: Date) {
  const wall = toParisInputValue(suggestedEnd(now));
  const byTime = parseExpressEnd(input("heure", { heureFin: wall.slice(11, 16) }), now);
  const byDate = parseExpressEnd(input("date", { dateFin: wall }), now);
  return { wall, byTime, byDate };
}

describe("QA T10b2a tour 2 — fin proposée : au moins 1 h une fois relue par le serveur", () => {
  // Chaque minute des nuits de changement d'heure (et des heures autour) :
  // la valeur proposée, relue par le serveur dans les deux modes, donne
  // au moins 1 h, au plus 2 h 30 (nuit d'octobre : les quarts d'heure 02:xx
  // sont répétés, le premier sûr est 03:00), est acceptée par la règle du service et
  // le récapitulatif l'annonce (jamais « à préciser »).
  for (const [label, startIso] of [
    ["octobre (retour à l'heure d'hiver)", "2026-10-24T21:00:00Z"],
    ["mars (passage à l'heure d'été)", "2026-03-28T21:00:00Z"],
    ["jour ordinaire autour de minuit", "2026-11-26T21:00:00Z"],
  ] as const) {
    it(`nuit de ${label} : chaque minute sur 7 h`, () => {
      const start = new Date(startIso).getTime();
      for (let m = 0; m < 7 * 60; m++) {
        const now = new Date(start + m * 60_000);
        const { wall, byTime, byDate } = serverReads(now);
        for (const r of [byTime, byDate]) {
          expect(r.ok, `${now.toISOString()} → ${wall}`).toBe(true);
          if (!r.ok) continue;
          const d = r.endsAt.getTime() - now.getTime();
          expect(d, `${now.toISOString()} → ${wall}`).toBeGreaterThanOrEqual(HOUR);
          expect(d, `${now.toISOString()} → ${wall}`).toBeLessThanOrEqual(2.5 * HOUR);
          expect(validateExpressEnd(r.endsAt, now)).toBeNull();
        }
        expect(endSummary(input("heure", { heureFin: wall.slice(11, 16) }), now)).not.toBeNull();
        expect(endSummary(input("date", { dateFin: wall }), now)).not.toBeNull();
      }
    });
  }

  it("02:20 heure d'été le 25 octobre : la valeur proposée n'est plus une heure répétée", () => {
    const now = new Date("2026-10-25T00:20:00Z");
    const { wall, byTime } = serverReads(now);
    expect(wall).toBe("2026-10-25T03:00");
    expect(byTime.ok && byTime.endsAt.toISOString()).toBe("2026-10-25T02:00:00.000Z");
  });

  it("jour ordinaire : toujours « dans au moins 1 h, arrondie au quart d'heure suivant » (pas de décalage inutile)", () => {
    expect(toParisInputValue(suggestedEnd(new Date("2026-11-26T10:00:00Z")))).toBe("2026-11-26T12:00");
    expect(toParisInputValue(suggestedEnd(new Date("2026-11-26T10:01:00Z")))).toBe("2026-11-26T12:15");
    expect(toParisInputValue(suggestedEnd(new Date("2026-11-26T22:50:00Z")))).toBe("2026-11-27T01:00");
  });
});

describe("QA T10b2a tour 2 — récapitulatif hors bornes = « à préciser » (null)", () => {
  const now = new Date("2026-11-26T10:00:00Z"); // 11:00 à Paris

  it("durée : 4 min → null ; 5 min → annoncée ; 7 jours pile → annoncée ; 7 jours + 1 min → null", () => {
    expect(endSummary(input("duree", { dureeMinutes: "4" }), now)).toBeNull();
    expect(endSummary(input("duree", { dureeMinutes: "5" }), now)).toBe("pendant 5 minutes");
    expect(endSummary(input("duree", { dureeMinutes: "10080" }), now)).not.toBeNull();
    expect(endSummary(input("duree", { dureeMinutes: "10081" }), now)).toBeNull();
    expect(endSummary(input("duree", { dureeMinutes: "0" }), now)).toBeNull();
    expect(endSummary(input("duree", { dureeMinutes: "-5" }), now)).toBeNull();
    expect(endSummary(input("duree", { dureeMinutes: "1.5" }), now)).toBeNull();
    expect(endSummary(input("duree", { dureeMinutes: "" }), now)).toBeNull();
  });

  it("heure : 4 min après → null ; 5 min après → annoncée ; l'heure qu'il est (= demain, 24 h) → annoncée", () => {
    expect(endSummary(input("heure", { heureFin: "11:04" }), now)).toBeNull();
    expect(endSummary(input("heure", { heureFin: "11:05" }), now)).toBe("jusqu'à 11:05");
    expect(endSummary(input("heure", { heureFin: "11:00" }), now)).toBe("jusqu'à demain 11:00");
  });

  it("dates : 7 jours + 1 min → null, y compris la semaine du changement d'heure d'octobre (7 jours = 168 h réelles)", () => {
    expect(endSummary(input("date", { dateFin: "2026-12-03T11:01" }), now)).toBeNull();
    expect(endSummary(input("date", { dateFin: "2026-11-26T11:04" }), now)).toBeNull();
    expect(endSummary(input("date", { dateFin: "2026-11-26T10:59" }), now)).toBeNull();
    // Mardi 20 octobre 12:00 (heure d'été). Le 27 à 11:00 (heure d'hiver) = 168 h pile ; 12:00 = 169 h.
    const oct = new Date("2026-10-20T10:00:00Z");
    expect(endSummary(input("date", { dateFin: "2026-10-27T11:00" }), oct)).not.toBeNull();
    expect(endSummary(input("date", { dateFin: "2026-10-27T11:01" }), oct)).toBeNull();
    expect(endSummary(input("date", { dateFin: "2026-10-27T12:00" }), oct)).toBeNull();
  });

  it("annoncé ⇔ accepté par le serveur (balayage minute par minute autour des deux bornes)", () => {
    const cases: Array<ReturnType<typeof input>> = [];
    for (let m = 0; m <= 10; m++) cases.push(input("duree", { dureeMinutes: String(m) }));
    for (let m = 10075; m <= 10085; m++) cases.push(input("duree", { dureeMinutes: String(m) }));
    for (let m = 0; m <= 10; m++) cases.push(input("heure", { heureFin: `11:${String(m).padStart(2, "0")}` }));
    for (let m = -5; m <= 5; m++) {
      const d = new Date(now.getTime() + 7 * 24 * HOUR + m * 60_000);
      cases.push(input("date", { dateFin: toParisInputValue(d) }));
    }
    for (const c of cases) {
      const r = parseExpressEnd(c, now);
      const accepted = r.ok && validateExpressEnd(r.endsAt, now) === null;
      expect(endSummary(c, now) !== null, JSON.stringify(c)).toBe(accepted);
    }
  });
});
