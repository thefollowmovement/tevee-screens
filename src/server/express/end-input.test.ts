// T10b1 : fin d'une diffusion express saisie dans le formulaire, en heure de
// Paris, y compris les changements d'heure de 2026 et 2027.
import { describe, expect, it } from "vitest";
import { EXPRESS_END_MESSAGES, parseExpressEnd, type ExpressEndInput } from "./end-input";

const MIN = 60_000;
const input = (over: Partial<ExpressEndInput>): ExpressEndInput => ({
  fin: "",
  dureeMinutes: "",
  heureFin: "",
  dateFin: "",
  ...over,
});
const at = (iso: string) => new Date(iso);
const endsAt = (over: Partial<ExpressEndInput>, now: Date) => {
  const r = parseExpressEnd(input(over), now);
  if (!r.ok) throw new Error(`refusé : ${r.message}`);
  return r.endsAt.toISOString();
};
const refusal = (over: Partial<ExpressEndInput>, now: Date) => {
  const r = parseExpressEnd(input(over), now);
  if (r.ok) throw new Error(`accepté : ${r.endsAt.toISOString()}`);
  return { field: r.field, message: r.message };
};

describe("fin d'une diffusion express : choix", () => {
  const now = at("2026-12-02T09:15:00Z"); // 10:15 à Paris

  it("choix absent ou inconnu (dont « jusqu'à la fermeture », pas encore disponible) : refusé sur « fin »", () => {
    for (const fin of ["", "fermeture", "DUREE", "now"]) {
      expect(refusal({ fin, dureeMinutes: "30" }, now)).toEqual({ field: "fin", message: EXPRESS_END_MESSAGES.finMissing });
    }
    expect(endsAt({ fin: " duree ", dureeMinutes: " 30 " }, now)).toBe("2026-12-02T09:45:00.000Z");
  });

  it("durée : minutes entières à partir de maintenant (horloge passée par le serveur)", () => {
    expect(endsAt({ fin: "duree", dureeMinutes: "30" }, now)).toBe(new Date(now.getTime() + 30 * MIN).toISOString());
    expect(endsAt({ fin: "duree", dureeMinutes: "0" }, now)).toBe(now.toISOString()); // borne : le service refuse
    for (const bad of ["", "abc", "-5", "1.5", "1e3", "30min", "1234567", "٣٠"]) {
      expect(refusal({ fin: "duree", dureeMinutes: bad }, now), bad).toEqual({
        field: "dureeMinutes",
        message: EXPRESS_END_MESSAGES.durationInvalid,
      });
    }
  });

  it("heure : aujourd'hui si elle est encore à venir, sinon demain (heure de Paris, pas UTC)", () => {
    expect(endsAt({ fin: "heure", heureFin: "18:30" }, now)).toBe("2026-12-02T17:30:00.000Z");
    expect(endsAt({ fin: "heure", heureFin: "08:00" }, now)).toBe("2026-12-03T07:00:00.000Z");
    expect(endsAt({ fin: "heure", heureFin: "10:15" }, now)).toBe("2026-12-03T09:15:00.000Z"); // = maintenant : demain
    expect(endsAt({ fin: "heure", heureFin: "10:16" }, now)).toBe("2026-12-02T09:16:00.000Z");
    // 23:30 UTC le 2 = 00:30 le 3 à Paris : « 01:00 » est encore aujourd'hui (le 3).
    expect(endsAt({ fin: "heure", heureFin: "01:00" }, at("2026-12-02T23:30:00Z"))).toBe("2026-12-03T00:00:00.000Z");
    for (const bad of ["", "8:00", "24:00", "18h30", "18:60", "1830"]) {
      expect(refusal({ fin: "heure", heureFin: bad }, now).field, bad).toBe("heureFin");
    }
  });

  it("date : AAAA-MM-JJTHH:MM en heure de Paris", () => {
    expect(endsAt({ fin: "date", dateFin: "2026-12-03T18:30" }, now)).toBe("2026-12-03T17:30:00.000Z");
    expect(endsAt({ fin: "date", dateFin: "2026-07-03T18:30" }, now)).toBe("2026-07-03T16:30:00.000Z"); // heure d'été
    for (const bad of ["", "2026-02-30T10:00", "2026-12-03", "03/12/2026 18:30", "2026-12-03T25:00", "1999-12-03T10:00"]) {
      expect(refusal({ fin: "date", dateFin: bad }, now), bad).toEqual({ field: "dateFin", message: EXPRESS_END_MESSAGES.dateInvalid });
    }
  });
});

describe.each([
  { year: 2026, spring: "2026-03-29", autumn: "2026-10-25" },
  { year: 2027, spring: "2027-03-28", autumn: "2027-10-31" },
])("fin d'une diffusion express : changements d'heure $year", ({ spring, autumn }) => {
  const [y, m, d] = spring.split("-");
  const springText = `${d}/${m}/${y}`;
  const dayBefore = (day: string) => {
    const t = new Date(`${day}T12:00:00Z`);
    t.setUTCDate(t.getUTCDate() - 1);
    return t.toISOString().slice(0, 10);
  };

  it("mars : « 02:30 » demain n'existe pas → message clair sous l'heure", () => {
    const now = at(`${dayBefore(spring)}T22:00:00Z`); // 23:00 la veille, heure d'hiver
    const r = refusal({ fin: "heure", heureFin: "02:30" }, now);
    expect(r.field).toBe("heureFin");
    expect(r.message).toContain(`Le ${springText} à 02:30 n'existe pas à Paris`);
    expect(r.message).toContain("03:00");
  });

  it("mars : « 02:30 » le jour même avant le saut → refusé ; après le saut → le lendemain", () => {
    expect(refusal({ fin: "heure", heureFin: "02:30" }, at(`${spring}T00:30:00Z`)).message).toContain(springText);
    // 10:00 heure d'été : 02:30 est passée, demain 02:30 existe (heure d'été, UTC+2).
    const next = new Date(`${spring}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    expect(endsAt({ fin: "heure", heureFin: "02:30" }, at(`${spring}T08:00:00Z`))).toBe(
      `${next.toISOString().slice(0, 10)}T00:30:00.000Z`,
    );
  });

  it("mars : « 03:00 » juste après le saut (1 h 30 réelle depuis 01:30)", () => {
    const now = at(`${spring}T00:30:00Z`); // 01:30 heure d'hiver
    const end = endsAt({ fin: "heure", heureFin: "03:00" }, now);
    expect(end).toBe(`${spring}T01:00:00.000Z`);
    expect(new Date(end).getTime() - now.getTime()).toBe(30 * MIN); // 01:30 → 03:00 = 30 min réelles
  });

  it("mars : date et heure inexistantes → refusées sur la date", () => {
    const r = refusal({ fin: "date", dateFin: `${spring}T02:15` }, at(`${dayBefore(spring)}T10:00:00Z`));
    expect(r.field).toBe("dateFin");
    expect(r.message).toContain(`Le ${springText} à 02:15 n'existe pas à Paris`);
  });

  it("octobre : « 02:30 » existe deux fois → la première (la plus courte)", () => {
    const evening = at(`${dayBefore(autumn)}T20:00:00Z`); // 22:00 la veille, heure d'été
    expect(endsAt({ fin: "heure", heureFin: "02:30" }, evening)).toBe(`${autumn}T00:30:00.000Z`);
    expect(endsAt({ fin: "date", dateFin: `${autumn}T02:30` }, evening)).toBe(`${autumn}T00:30:00.000Z`);
  });

  it("octobre : entre les deux « 02:30 », la seconde est encore à venir aujourd'hui", () => {
    const now = at(`${autumn}T00:40:00Z`); // 02:40 heure d'été
    expect(endsAt({ fin: "heure", heureFin: "02:30" }, now)).toBe(`${autumn}T01:30:00.000Z`);
    expect(endsAt({ fin: "date", dateFin: `${autumn}T02:30` }, now)).toBe(`${autumn}T01:30:00.000Z`);
  });

  it("octobre : les deux « 02:30 » passées → demain 02:30 (heure d'hiver)", () => {
    const now = at(`${autumn}T01:40:00Z`); // 02:40 heure d'hiver
    const next = new Date(`${autumn}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    expect(endsAt({ fin: "heure", heureFin: "02:30" }, now)).toBe(`${next.toISOString().slice(0, 10)}T01:30:00.000Z`);
  });

  it("octobre : une durée reste une durée réelle (60 min = 1 h, même à cheval sur le retour d'heure)", () => {
    const now = at(`${autumn}T00:30:00Z`); // 02:30 heure d'été
    expect(endsAt({ fin: "duree", dureeMinutes: "60" }, now)).toBe(`${autumn}T01:30:00.000Z`); // 02:30 heure d'hiver
  });
});
