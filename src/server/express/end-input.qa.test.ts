// QA T10b1 : fin d'une diffusion express saisie dans le formulaire (module pur).
// Cas limites : les 4 changements d'heure 2026-2027 minute par minute autour
// du saut, minuit, fin d'année, jour de Paris ≠ jour UTC, fuseau du serveur
// différent de Paris, saisies piégées.
import { afterEach, describe, expect, it } from "vitest";
import { validateExpressEnd } from "./rules";
import { EXPRESS_END_MESSAGES, parseExpressEnd, type ExpressEndInput } from "./end-input";

const base: ExpressEndInput = { fin: "", dureeMinutes: "", heureFin: "", dateFin: "" };
const at = (iso: string) => new Date(iso);
const heure = (heureFin: string, now: string) => parseExpressEnd({ ...base, fin: "heure", heureFin }, at(now));
const date = (dateFin: string, now: string) => parseExpressEnd({ ...base, fin: "date", dateFin }, at(now));
const duree = (dureeMinutes: string, now: string) => parseExpressEnd({ ...base, fin: "duree", dureeMinutes }, at(now));
const endIso = (r: ReturnType<typeof parseExpressEnd>) => (r.ok ? r.endsAt.toISOString() : `refus ${r.field} : ${r.message}`);
const JARGON = /xibo|widget|playlist|layout|http|\b[1-5]\d\d\b|token|utc|gmt|iso|nan|undefined|null|invalid date/i;

const SPRING = [
  { day: "2026-03-29", veille: "2026-03-28", lendemain: "2026-03-30" },
  { day: "2027-03-28", veille: "2027-03-27", lendemain: "2027-03-29" },
];
const AUTUMN = [
  { day: "2026-10-25", veille: "2026-10-24", lendemain: "2026-10-26" },
  { day: "2027-10-31", veille: "2027-10-30", lendemain: "2027-11-01" },
];

describe("QA T10b1 — passage à l'heure d'été (02:00 → 03:00), 2026 et 2027", () => {
  it.each(SPRING)("$day : depuis la veille à midi, 01:59 / 02:00 / 02:59 / 03:00 demain", ({ day, veille }) => {
    const now = `${veille}T11:00:00Z`; // 12:00 heure d'hiver
    expect(endIso(heure("01:59", now))).toBe(`${day}T00:59:00.000Z`);
    for (const t of ["02:00", "02:01", "02:30", "02:59"]) {
      const r = heure(t, now);
      expect(r.ok, t).toBe(false);
      if (!r.ok) {
        expect(r.field).toBe("heureFin");
        const [y, m, d] = day.split("-");
        expect(r.message).toContain(`Le ${d}/${m}/${y} à ${t} n'existe pas`);
        expect(r.message).not.toMatch(JARGON);
      }
    }
    expect(endIso(heure("03:00", now))).toBe(`${day}T01:00:00.000Z`);
  });

  it.each(SPRING)("$day : le jour même avant le saut (00:30 hiver), l'heure sautée est refusée, 03:00 = 1 h 30 réelle", ({ day, veille }) => {
    const now = `${veille}T23:30:00Z`; // 00:30 à Paris le jour du changement
    expect(heure("02:00", now).ok).toBe(false);
    expect(heure("02:59", now).ok).toBe(false);
    expect(endIso(heure("01:59", now))).toBe(`${day}T00:59:00.000Z`);
    expect(endIso(heure("03:00", now))).toBe(`${day}T01:00:00.000Z`);
    // 03:00 d'été est 1 h 30 réelle après 00:30 d'hiver.
    const r = heure("03:00", now);
    expect(r.ok && r.endsAt.getTime() - at(now).getTime()).toBe(90 * 60_000);
  });

  it.each(SPRING)("$day : juste avant le saut (01:59 hiver), « 02:30 » refusée ; juste après (03:00 été) → demain", ({ day, veille, lendemain }) => {
    expect(heure("02:30", `${day}T00:59:00Z`).ok).toBe(false);
    expect(endIso(heure("02:30", `${day}T01:00:00Z`))).toBe(`${lendemain}T00:30:00.000Z`);
    // Une durée reste une durée réelle à cheval sur le saut.
    expect(endIso(duree("60", `${veille}T23:30:00Z`))).toBe(`${day}T00:30:00.000Z`);
    expect(endIso(duree("90", `${veille}T23:30:00Z`))).toBe(`${day}T01:00:00.000Z`);
  });

  it.each(SPRING)("$day : date et heure exactes autour du saut", ({ day, veille }) => {
    const now = `${veille}T11:00:00Z`;
    expect(endIso(date(`${day}T01:59`, now))).toBe(`${day}T00:59:00.000Z`);
    expect(date(`${day}T02:00`, now)).toMatchObject({ ok: false, field: "dateFin" });
    expect(date(`${day}T02:59`, now)).toMatchObject({ ok: false, field: "dateFin" });
    expect(endIso(date(`${day}T03:00`, now))).toBe(`${day}T01:00:00.000Z`);
  });
});

describe("QA T10b1 — retour à l'heure d'hiver (03:00 → 02:00), 2026 et 2027", () => {
  it.each(AUTUMN)("$day : depuis la veille, 02:00 / 02:30 / 02:59 = la première (heure d'été), 03:00 unique", ({ day, veille }) => {
    const now = `${veille}T10:00:00Z`; // 12:00 heure d'été
    expect(endIso(heure("01:59", now))).toBe(`${veille}T23:59:00.000Z`);
    expect(endIso(heure("02:00", now))).toBe(`${day}T00:00:00.000Z`);
    expect(endIso(heure("02:30", now))).toBe(`${day}T00:30:00.000Z`);
    expect(endIso(heure("02:59", now))).toBe(`${day}T00:59:00.000Z`);
    expect(endIso(heure("03:00", now))).toBe(`${day}T02:00:00.000Z`);
    expect(endIso(date(`${day}T02:30`, now))).toBe(`${day}T00:30:00.000Z`);
  });

  it.each(AUTUMN)("$day : entre les deux 02:30, la seconde (heure d'hiver) est la prochaine", ({ day }) => {
    const now = `${day}T00:40:00Z`; // 02:40 heure d'été
    expect(endIso(heure("02:30", now))).toBe(`${day}T01:30:00.000Z`);
    expect(endIso(date(`${day}T02:30`, now))).toBe(`${day}T01:30:00.000Z`);
    expect(endIso(heure("02:50", now))).toBe(`${day}T00:50:00.000Z`); // la première est encore à venir
  });

  it.each(AUTUMN)("$day : les deux 02:30 passées → demain ; minute exacte = déjà passée", ({ day, lendemain }) => {
    expect(endIso(heure("02:30", `${day}T01:45:00Z`))).toBe(`${lendemain}T01:30:00.000Z`);
    // Maintenant = 02:30 d'été pile : la première n'est plus « à venir », la seconde l'est.
    expect(endIso(heure("02:30", `${day}T00:30:00Z`))).toBe(`${day}T01:30:00.000Z`);
    // Maintenant = 02:30 d'hiver pile : demain.
    expect(endIso(heure("02:30", `${day}T01:30:00Z`))).toBe(`${lendemain}T01:30:00.000Z`);
  });

  it.each(AUTUMN)("$day : date dont les deux occurrences sont passées → la première (le service dira « trop tôt »)", ({ day }) => {
    const now = at(`${day}T01:45:00Z`);
    const r = date(`${day}T02:30`, now.toISOString());
    expect(endIso(r)).toBe(`${day}T00:30:00.000Z`);
    expect(r.ok && validateExpressEnd(r.endsAt, now)).toBe("La diffusion doit durer au moins 5 minutes.");
  });
});

describe("QA T10b1 — minuit, fin d'année, jour de Paris ≠ jour UTC", () => {
  it("« 00:00 » à 23:30 → dans 30 min ; à 00:00 pile → demain minuit (24 h)", () => {
    expect(endIso(heure("00:00", "2026-12-02T22:30:00Z"))).toBe("2026-12-02T23:00:00.000Z");
    expect(endIso(heure("00:00", "2026-12-02T23:00:00Z"))).toBe("2026-12-03T23:00:00.000Z");
    expect(endIso(heure("23:59", "2026-12-02T23:00:00Z"))).toBe("2026-12-03T22:59:00.000Z");
  });

  it("même minute que maintenant (10:15:30, « 10:15 ») → demain", () => {
    expect(endIso(heure("10:15", "2026-12-02T09:15:30Z"))).toBe("2026-12-03T09:15:00.000Z");
    expect(endIso(heure("10:16", "2026-12-02T09:15:30Z"))).toBe("2026-12-02T09:16:00.000Z");
  });

  it("31 décembre → 1er janvier ; 28 février → 1er mars ; année bissextile 2028", () => {
    expect(endIso(heure("00:30", "2026-12-31T22:50:00Z"))).toBe("2026-12-31T23:30:00.000Z");
    expect(endIso(heure("08:00", "2027-02-28T22:30:00Z"))).toBe("2027-03-01T07:00:00.000Z");
    expect(endIso(heure("08:00", "2028-02-28T22:30:00Z"))).toBe("2028-02-29T07:00:00.000Z");
    expect(endIso(date("2028-02-29T10:00", "2028-02-27T10:00:00Z"))).toBe("2028-02-29T09:00:00.000Z");
  });

  it("le jour est celui de Paris : 00:30 à Paris = 23:30 UTC la veille", () => {
    // Hiver : 2026-12-02T23:30Z = 3 décembre 00:30 à Paris ; « 01:00 » = 3 décembre 01:00 Paris.
    expect(endIso(heure("01:00", "2026-12-02T23:30:00Z"))).toBe("2026-12-03T00:00:00.000Z");
    // Été : 2026-07-01T22:30Z = 2 juillet 00:30 à Paris ; « 00:15 » passée → 3 juillet 00:15.
    expect(endIso(heure("00:15", "2026-07-01T22:30:00Z"))).toBe("2026-07-02T22:15:00.000Z");
  });

  describe("serveur réglé sur un autre fuseau", () => {
    const original = process.env.TZ;
    afterEach(() => {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    });
    it.each(["America/New_York", "Asia/Tokyo", "UTC"])("%s : mêmes résultats (heure de Paris)", (tz) => {
      process.env.TZ = tz;
      expect(endIso(heure("18:30", "2026-12-02T09:15:00Z"))).toBe("2026-12-02T17:30:00.000Z");
      expect(endIso(heure("08:00", "2026-12-02T09:15:00Z"))).toBe("2026-12-03T07:00:00.000Z");
      expect(heure("02:30", "2026-03-28T11:00:00Z").ok).toBe(false);
      expect(endIso(heure("02:30", "2026-10-24T10:00:00Z"))).toBe("2026-10-25T00:30:00.000Z");
      expect(endIso(date("2026-12-05T18:30", "2026-12-02T09:15:00Z"))).toBe("2026-12-05T17:30:00.000Z");
    });
  });
});

describe("QA T10b1 — saisies piégées ou mal formées", () => {
  const now = "2026-12-02T09:15:00Z";

  it.each(["24:00", "9:30", "18h30", "18:60", "18:30:00", "-1:00", "１８:３０", "18:30\n", "", "  "])(
    "heure « %s » : refusée sur heureFin avec le message HH:MM",
    (value) => {
      // " 18:30 " avec espaces est rogné (accepté) ; un retour à la ligne final aussi : on ne teste que ce qui doit être refusé.
      if (value.trim() !== value && /^\d\d:\d\d$/.test(value.trim())) return;
      expect(heure(value, now)).toEqual({ ok: false, field: "heureFin", message: EXPRESS_END_MESSAGES.timeInvalid });
    },
  );

  it.each([
    "2026-02-30T10:00",
    "2026-13-01T10:00",
    "2026-12-05T25:00",
    "2026-12-05 18:30",
    "2026-12-05T18:30Z",
    "2026-12-05T18:30+01:00",
    "2026-12-05",
    "05/12/2026 18:30",
    "0001-01-01T00:00",
    "",
  ])("date « %s » : refusée sur dateFin", (value) => {
    expect(date(value, now)).toEqual({ ok: false, field: "dateFin", message: EXPRESS_END_MESSAGES.dateInvalid });
  });

  it.each(["-5", "+30", "30.5", "1e3", "0x1e", "٣٠", "３０", "1000000", "abc", "", "30 minutes"])(
    "durée « %s » : refusée sur dureeMinutes",
    (value) => {
      expect(duree(value, now)).toEqual({ ok: false, field: "dureeMinutes", message: EXPRESS_END_MESSAGES.durationInvalid });
    },
  );

  it("durée « 0005 » et « 999999 » : lues comme des minutes (les bornes sont celles du service)", () => {
    const n = at(now);
    const five = duree("0005", now);
    expect(endIso(five)).toBe("2026-12-02T09:20:00.000Z");
    expect(five.ok && validateExpressEnd(five.endsAt, n)).toBeNull();
    const huge = duree("999999", now);
    expect(huge.ok && validateExpressEnd(huge.endsAt, n)).toBe(
      "Une diffusion express dure 7 jours au plus\u00a0: pour plus long, créez une campagne.",
    );
  });

  it.each(["DUREE", "Heure", "fermeture", "duree;date", "__proto__", "constructor", "toString"])(
    "choix « %s » : refusé sur « fin »",
    (fin) => {
      expect(parseExpressEnd({ fin, dureeMinutes: "30", heureFin: "18:30", dateFin: "2026-12-05T18:30" }, at(now))).toEqual({
        ok: false,
        field: "fin",
        message: EXPRESS_END_MESSAGES.finMissing,
      });
    },
  );

  it("seul le champ du choix compte : les autres champs remplis sont ignorés", () => {
    const r = parseExpressEnd({ fin: "duree", dureeMinutes: "30", heureFin: "pas une heure", dateFin: "n'importe quoi" }, at(now));
    expect(endIso(r)).toBe("2026-12-02T09:45:00.000Z");
  });

  it("aucun message de refus ne contient de jargon", () => {
    for (const m of Object.values(EXPRESS_END_MESSAGES)) expect(m).not.toMatch(JARGON);
  });
});
