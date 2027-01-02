// QA T15d : bornes de la fermeture autour de 06:00 (05:59 / 06:00 / 06:01),
// minimum de 5 minutes (05:55 – 06:00), nuits de changement d'heure 2026, et
// restaurants ouverts 24 h/24 dans le plan « Jusqu'à la fermeture ».
import { describe, expect, it } from "vitest";
import { closingPlan, closingRefusal, CLOSING_MESSAGES } from "@/server/express/closing-end";
import { nextClosing } from "./closing";

const at = (iso: string) => new Date(iso);
const open = (iso: string) => ({ kind: "open", endsAt: at(iso) });
const CLOSED = { kind: "closed" };
const ALL_DAY = { kind: "open_all_day" };

describe("QA T15d — minimum de 5 minutes avant 06:00 (hiver, UTC+1)", () => {
  it("05:55:00 pile : encore 5 minutes, ouvert jusqu'à 06:00 ; 05:55:00.001 : fermé ; 05:59:59.999 : fermé ; 06:00 : 24 h", () => {
    expect(nextClosing("06:00", at("2026-11-27T04:55:00.000Z"))).toEqual(open("2026-11-27T05:00:00Z"));
    expect(nextClosing("06:00", at("2026-11-27T04:55:00.001Z"))).toEqual(CLOSED);
    expect(nextClosing("06:00", at("2026-11-27T04:59:59.999Z"))).toEqual(CLOSED);
    expect(nextClosing("06:00", at("2026-11-27T05:00:00.000Z"))).toEqual(open("2026-11-28T05:00:00Z"));
  });

  it("05:59 : ferme le matin même ; 06:00 pile : 23 h 59 plus tard", () => {
    // Jeudi 22:00 Paris → vendredi 05:59.
    expect(nextClosing("05:59", at("2026-11-26T21:00:00Z"))).toEqual(open("2026-11-27T04:59:00Z"));
    // Vendredi 05:50 → 05:59 (9 minutes).
    expect(nextClosing("05:59", at("2026-11-27T04:50:00Z"))).toEqual(open("2026-11-27T04:59:00Z"));
    // Vendredi 05:55 → moins de 5 minutes : fermé.
    expect(nextClosing("05:59", at("2026-11-27T04:55:00Z"))).toEqual(CLOSED);
    // Vendredi 06:00 → samedi 05:59.
    expect(nextClosing("05:59", at("2026-11-27T05:00:00Z"))).toEqual(open("2026-11-28T04:59:00Z"));
  });

  it("06:01 (règle confirmée : après 06:00 = le matin du jour commercial) : jamais 5 minutes devant, donc « fermé »", () => {
    // Comportement documenté (non demandé par T15d) : une fermeture entre 06:01 et
    // 06:04 n'a jamais 5 minutes devant elle.
    for (const iso of ["2026-11-26T21:00:00Z", "2026-11-27T04:50:00Z", "2026-11-27T05:00:00Z", "2026-11-27T11:00:00Z"]) {
      expect(nextClosing("06:01", at(iso))).toEqual(CLOSED);
    }
  });
});

describe("QA T15d — 05:59 / 06:00 / 06:01 aux nuits de changement d'heure", () => {
  it("nuit du 28 au 29 mars 2026 (heure d'été à 02:00) : instants en UTC+2 au réveil", () => {
    const saturdayEvening = at("2026-03-28T21:00:00Z"); // samedi 22:00 Paris (UTC+1)
    expect(nextClosing("05:59", saturdayEvening)).toEqual(open("2026-03-29T03:59:00Z"));
    expect(nextClosing("06:00", saturdayEvening)).toEqual(open("2026-03-29T04:00:00Z"));
    expect(nextClosing("06:01", saturdayEvening)).toEqual(CLOSED);
    // Dimanche 05:55 heure d'été (03:55Z) : 06:00 dans 5 minutes pile → ouvert.
    expect(nextClosing("06:00", at("2026-03-29T03:55:00Z"))).toEqual(open("2026-03-29T04:00:00Z"));
    // Dimanche 05:55 : la fermeture de 05:59 est dans 4 minutes → fermé.
    expect(nextClosing("05:59", at("2026-03-29T03:55:00Z"))).toEqual(CLOSED);
    // Samedi 06:00 heure d'hiver (05:00Z) → dimanche 06:00 heure d'été : 23 h seulement.
    expect(nextClosing("06:00", at("2026-03-28T05:00:00Z"))).toEqual(open("2026-03-29T04:00:00Z"));
  });

  it("nuit du 24 au 25 octobre 2026 (heure d'hiver à 03:00) : instants en UTC+1 au réveil, 25 h le samedi", () => {
    const saturdayEvening = at("2026-10-24T20:00:00Z"); // samedi 22:00 Paris (UTC+2)
    expect(nextClosing("05:59", saturdayEvening)).toEqual(open("2026-10-25T04:59:00Z"));
    expect(nextClosing("06:00", saturdayEvening)).toEqual(open("2026-10-25T05:00:00Z"));
    expect(nextClosing("06:01", saturdayEvening)).toEqual(CLOSED);
    // Pendant l'heure répétée (02:30 une première puis une seconde fois) : même fin.
    expect(nextClosing("05:59", at("2026-10-25T00:30:00Z"))).toEqual(open("2026-10-25T04:59:00Z"));
    expect(nextClosing("05:59", at("2026-10-25T01:30:00Z"))).toEqual(open("2026-10-25T04:59:00Z"));
    // Samedi 06:00 heure d'été (04:00Z) → dimanche 06:00 heure d'hiver : 25 h.
    expect(nextClosing("06:00", at("2026-10-24T04:00:00Z"))).toEqual(open("2026-10-25T05:00:00Z"));
    // Dimanche 05:55 heure d'hiver (04:55Z) : 5 minutes pile → ouvert ; 05:56 → fermé.
    expect(nextClosing("06:00", at("2026-10-25T04:55:00Z"))).toEqual(open("2026-10-25T05:00:00Z"));
    expect(nextClosing("06:00", at("2026-10-25T04:56:00Z"))).toEqual(CLOSED);
  });
});

describe("QA T15d — ouvert 24 h/24 : l'heure enregistrée est vraiment ignorée", () => {
  it("heure absente, vide, illisible ou « 06:00 » à 05:58 : toujours « ouvert 24 h/24 », jamais « pas d'heure » ni « fermé »", () => {
    const fiveFiftyEight = at("2026-11-27T04:58:00Z");
    for (const time of [null, undefined, "", "25:00", "6:00", "06:00", "05:59"]) {
      expect(nextClosing(time, fiveFiftyEight, true)).toEqual(ALL_DAY);
    }
  });

  it("décoché sans heure enregistrée : « pas d'heure » (pas « fermé »)", () => {
    expect(nextClosing(null, at("2026-11-26T12:00:00Z"), false)).toEqual({ kind: "not_set" });
  });
});

describe("QA T15d — plan « Jusqu'à la fermeture » avec des restaurants 24 h/24", () => {
  const now = at("2026-11-26T17:00:00Z"); // jeudi 18:00 Paris
  const r = (name: string, closingTime: string | null, openAllDay?: boolean) => ({
    id: name,
    name,
    closingTime,
    ...(openAllDay === undefined ? {} : { openAllDay }),
  });

  it("trois restaurants tous 24 h/24 : aucune fin, trois noms, « sont ouverts »", () => {
    const plan = closingPlan([r("A", "23:00", true), r("B", null, true), r("C", "06:00", true)], now);
    expect(plan).toEqual({ ends: [], notSet: [], closed: [], allDay: ["A", "B", "C"] });
    expect(closingRefusal(plan, false)).toBe("A, B et C sont ouverts 24 h/24.");
  });

  it("cas mixte complet : 24 h/24 + déjà fermé + sans heure + qui ferme : refus qui nomme chacun, la fin restante est calculée", () => {
    const plan = closingPlan(
      [r("Bastille", "23:30", true), r("Nation", "17:00"), r("Opéra", null), r("Montmartre", "06:00", false)],
      now,
    );
    expect(plan.allDay).toEqual(["Bastille"]);
    expect(plan.closed).toEqual(["Nation"]);
    expect(plan.notSet).toEqual(["Opéra"]);
    expect(plan.ends).toEqual([{ restaurantId: "Montmartre", name: "Montmartre", endsAt: at("2026-11-27T05:00:00Z") }]);
    expect(closingRefusal(plan, false)).toBe(
      "Opéra n'a pas d'heure de fermeture. Nation est déjà fermé. Bastille est ouvert 24 h/24.",
    );
  });

  it("`openAllDay` absent (ancien appelant) = faux", () => {
    expect(closingPlan([r("A", "23:30")], now).ends).toHaveLength(1);
  });

  it("un seul commerce : 24 h/24 l'emporte sur les autres raisons, jamais le mot « restaurant »", () => {
    for (const plan of [closingPlan([r("Seul", null, true)], now), closingPlan([r("Seul", "17:00", true)], now)]) {
      const message = closingRefusal(plan, true);
      expect(message).toBe(CLOSING_MESSAGES.singleAllDay);
      expect(message).not.toMatch(/restaurant/i);
    }
  });
});
