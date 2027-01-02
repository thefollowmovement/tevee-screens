// QA T16b3 : compteurs d'écrans partagés (src/i18n/counts.ts) et textes
// assemblés de la diffusion express (récapitulatif, « Until closing », refus,
// statuts, messages du worker) : cas limites, noms piégés, heure de Paris.
import { describe, expect, it } from "vitest";
import { inRestaurantsText, screensCountText } from "./counts";
import { screensCountLabel, durationLabel, replacementParts } from "@/server/express/recap";
import { closingRecap, closingRefusal, joinNames, type ClosingPlan } from "@/server/express/closing-end";
import { expressStatusLabel, formatExpressMoment, formatExpressUntil } from "@/server/express/display";
import { EXPRESS_MESSAGES, expressSyncFailureMessage, validateExpressEnd } from "@/server/express/rules";
import { otherScreensLabel, screensLine } from "@/server/restaurants/shared-labels";

/** Espaces insécables (fines ou non) → espace simple, pour comparer. */
const plain = (s: string) => s.replace(/[  ]/g, " ");
const FRENCH = /\b(écran|écrans|dans|jusqu|demain|hier|heure|fermeture|restaurants? (?:est|sont)|aucun|diffusion|terminée|annulée|en cours)\b/i;
const JARGON = /xibo|widget|playlist|layout|display ?group|\/api\/|\bhttp\b|\b[45]\d\d\b|\bjob\b|token/i;

describe("compteurs : 0, 1, 2, 1 000, très grands nombres", () => {
  const cases: [number, string, string][] = [
    [0, "0 écran", "0 screens"],
    [1, "1 écran", "1 screen"],
    [2, "2 écrans", "2 screens"],
    [1000, "1 000 écrans", "1,000 screens"],
    [1_000_000, "1 000 000 écrans", "1,000,000 screens"],
    [123_456_789_012, "123 456 789 012 écrans", "123,456,789,012 screens"],
  ];
  it.each(cases)("%d écran(s), un seul restaurant", (n, fr, en) => {
    expect(plain(screensCountText(n, 1, false, "fr"))).toBe(fr);
    expect(plain(screensCountText(n, 1, false, "en"))).toBe(en);
    expect(screensCountText(n, 1, false)).toBe(screensCountText(n, 1, false, "fr"));
    expect(screensCountLabel(n, 1, false, "en")).toBe(screensCountText(n, 1, false, "en"));
  });

  it("plusieurs restaurants : « in N restaurants », pluriels indépendants", () => {
    expect(plain(screensCountText(1, 1, true, "en"))).toBe("1 screen in 1 restaurant");
    expect(plain(screensCountText(2, 1, true, "en"))).toBe("2 screens in 1 restaurant");
    expect(plain(screensCountText(1000, 1000, true, "en"))).toBe("1,000 screens in 1,000 restaurants");
    expect(plain(screensCountText(1000, 1000, true, "fr"))).toBe("1 000 écrans dans 1 000 restaurants");
    expect(plain(screensCountText(3, 2, true, "fr"))).toBe("3 écrans dans 2 restaurants");
    // 0 écran : pas de « dans 0 restaurant ».
    expect(screensCountText(0, 0, true, "en")).toBe("0 screens");
    expect(screensCountText(0, 0, true, "fr")).toBe("0 écran");
    expect(plain(inRestaurantsText(0, "en"))).toBe("in 0 restaurants");
    expect(plain(inRestaurantsText(0, "fr"))).toBe("dans 0 restaurant");
    expect(plain(inRestaurantsText(10 ** 12, "en"))).toBe("in 1,000,000,000,000 restaurants");
  });

  it("aucun mot français dans les compteurs anglais, aucun mot anglais dans les français", () => {
    for (const n of [0, 1, 2, 1000, 10 ** 9]) {
      const en = screensCountText(n, n, true, "en");
      const fr = screensCountText(n, n, true, "fr");
      expect(en).not.toMatch(FRENCH);
      expect(fr).not.toMatch(/\b(screens?|in)\b/);
    }
  });

  it("écrans d'autres restaurants (gérant) : 0 → rien, 1 singulier, 1 000 formaté en anglais", () => {
    expect(otherScreensLabel(0, "en")).toBeNull();
    expect(otherScreensLabel(1, "en")).toBe("+ 1 screen at another restaurant");
    expect(plain(otherScreensLabel(1000, "en")!)).toBe("+ 1,000 screens at other restaurants");
    expect(plain(screensLine([], 2, "en"))).toBe("2 screens at other restaurants");
    expect(screensLine([], 0, "en")).not.toMatch(FRENCH);
    expect(screensLine([], 0, "fr")).toBe(screensLine([], 0));
  });
});

describe("noms piégés jamais modifiés (émoji, guillemets, apostrophes, {name}, $&)", () => {
  const TRAPS = ["Café 🥐 « l'Été »", 'Le "Bar" d’Anna', "{name}", "$& $1 $$ $'", "{names}", "Ünïcödé — ½"];
  const now = new Date("2026-11-26T10:30:00Z");

  it("refus « Until closing » : chaque nom repris tel quel, dans les deux langues", () => {
    const plan: ClosingPlan = { ends: [], notSet: [TRAPS[0]!, TRAPS[2]!], closed: [TRAPS[3]!], allDay: [TRAPS[1]!, TRAPS[4]!, TRAPS[5]!] };
    for (const locale of ["en", "fr"] as const) {
      const text = closingRefusal(plan, false, locale)!;
      for (const name of TRAPS) expect(text).toContain(name);
      expect(text).not.toMatch(JARGON);
    }
    const en = closingRefusal(plan, false, "en")!;
    expect(en).toContain(`${TRAPS[0]} and ${TRAPS[2]}`);
    expect(en).toContain(`${TRAPS[1]}, ${TRAPS[4]}, and ${TRAPS[5]}`);
  });

  it("récapitulatif « Until closing » et remplacement : noms intacts", () => {
    const plan: ClosingPlan = {
      ends: TRAPS.map((name, i) => ({ restaurantId: `r${i}`, name, endsAt: new Date("2026-11-26T22:30:00Z") })),
      notSet: [],
      closed: [],
      allDay: [],
    };
    const recap = closingRecap(plan, now, false, "en")!;
    for (const name of TRAPS) expect(recap).toContain(`${name}: until 11:30`);
    const parts = replacementParts(
      [{ mediaName: "$& {name} “x”", screenIds: ["a"] }],
      new Set(["a"]),
      new Map([["a", "Vitrine {names} $'"]]),
      "en",
    );
    expect(parts).toEqual(["Vitrine {names} $' (“$& {name} “x””)"]);
  });

  it("joinNames : 0, 1, 2, 3 noms piégés", () => {
    expect(joinNames([], "en")).toBe("");
    expect(joinNames(["$&"], "en")).toBe("$&");
    expect(joinNames(["$&", "{name}"], "en")).toBe("$& and {name}");
    expect(joinNames(["$&", "{name}", "🥐"], "en")).toBe("$&, {name}, and 🥐");
    expect(joinNames(["$&", "{name}", "🥐"], "fr")).toBe("$&, {name} et 🥐");
  });

  it("liste d'écrans du planning et du gérant : noms piégés intacts", () => {
    expect(plain(screensLine(TRAPS, 1000, "en"))).toBe(`${TRAPS.join(", ")} + 1,000 screens at other restaurants`);
  });
});

describe("diffusion express : heures de Paris en anglais, cas limites", () => {
  it("passage de minuit et changement d'année : « tomorrow », jamais de date ambiguë", () => {
    const now = new Date("2026-12-31T22:30:00Z"); // 31 décembre, 23:30 à Paris
    expect(plain(formatExpressUntil(new Date("2026-12-31T23:30:00Z"), now, "en"))).toBe("until tomorrow at 12:30 AM");
    expect(plain(formatExpressUntil(new Date("2026-12-31T23:30:00Z"), now, "fr"))).toBe("jusqu'à demain 00:30");
    // Deux jours plus tard, autre année : l'année est écrite.
    expect(plain(formatExpressUntil(new Date("2027-01-02T09:00:00Z"), now, "en"))).toBe("until Saturday, January 2, 2027 at 10:00 AM");
  });

  it("midi et minuit pile en anglais", () => {
    const now = new Date("2026-11-26T08:00:00Z");
    expect(plain(formatExpressMoment(new Date("2026-11-26T11:00:00Z"), now, "en"))).toBe("12:00 PM");
    expect(plain(formatExpressMoment(new Date("2026-11-26T23:00:00Z"), now, "en"))).toBe("tomorrow at 12:00 AM");
  });

  it("29 mars 2026 : diffusion qui traverse le saut d'heure ; 25 octobre : 02:30 deux fois", () => {
    const now = new Date("2026-03-29T00:30:00Z"); // 01:30 heure d'hiver
    expect(plain(formatExpressUntil(new Date("2026-03-29T01:30:00Z"), now, "en"))).toBe("until 3:30 AM");
    const oct = new Date("2026-10-25T00:00:00Z"); // 02:00 heure d'été
    expect(plain(formatExpressUntil(new Date("2026-10-25T00:30:00Z"), oct, "en"))).toBe("until 2:30 AM (summer time)");
    expect(plain(formatExpressUntil(new Date("2026-10-25T01:30:00Z"), oct, "en"))).toBe("until 2:30 AM (winter time)");
    expect(formatExpressUntil(new Date("2026-10-25T01:30:00Z"), oct, "en")).not.toMatch(FRENCH);
  });

  it("bornes de durée : refus anglais, jamais de français ni de code", () => {
    const now = new Date("2026-11-26T10:30:00Z");
    for (const endsAt of [null, new Date("x"), now, new Date(now.getTime() + 4 * 60_000), new Date(now.getTime() + 8 * 86_400_000)]) {
      const text = validateExpressEnd(endsAt, now, "en");
      expect(text).toBeTruthy();
      expect(text).not.toMatch(FRENCH);
      expect(text).not.toMatch(JARGON);
    }
    expect(validateExpressEnd(new Date(now.getTime() + 7 * 86_400_000), now, "en")).toBeNull();
    expect(durationLabel(5, "en")).toBe("5 minutes");
    expect(durationLabel(61, "en")).toBe("1 hr 1 min");
    expect(durationLabel(7 * 24 * 60, "en")).toBe("168 hours");
  });

  it("statuts et messages du worker : texte brut inconnu (Xibo, 500, token) jamais montré", () => {
    for (const status of ["live", "preparing", "ended", "cancelled", "replaced", "stopping", "failed"] as const) {
      const label = expressStatusLabel(status, "en");
      expect(label).toBeTruthy();
      expect(label).not.toMatch(FRENCH);
    }
    for (const raw of ["Xibo 500 Internal Server Error", "token expired", "ETIMEDOUT /api/schedule", "", null, "   "]) {
      for (const fallback of [EXPRESS_MESSAGES.failed, EXPRESS_MESSAGES.cancelFailed]) {
        const text = expressSyncFailureMessage(raw, fallback, "en");
        expect(text).not.toMatch(JARGON);
        expect(text).not.toMatch(FRENCH);
        expect(text).not.toBe(raw);
      }
    }
    // Message connu du worker (français, avec espaces autour) : relu par son code.
    expect(expressSyncFailureMessage(`  ${EXPRESS_MESSAGES.mediaNotReady}  `, EXPRESS_MESSAGES.failed, "en")).not.toMatch(FRENCH);
    expect(expressSyncFailureMessage(EXPRESS_MESSAGES.mediaNotReady, EXPRESS_MESSAGES.failed)).toBe(EXPRESS_MESSAGES.mediaNotReady);
  });
});

describe("dictionnaire : chaque texte express / planning garde les noms piégés intacts", () => {
  it("toutes les clés à paramètres, dans les deux langues", async () => {
    const { en } = await import("./en");
    const { fr } = await import("./fr");
    const { translateRef } = await import("./index");
    const TRAP = "$& {name} $1 “🥐” l'Été";
    const keys = (Object.keys(en) as (keyof typeof en)[]).filter((k) => /^(express|expressClosing|expressSync|expressForm|expressEnd|planning)/.test(k));
    expect(keys.length).toBeGreaterThan(20);
    let checked = 0;
    for (const key of keys) {
      for (const [locale, dict] of [["en", en], ["fr", fr]] as const) {
        const names = [...dict[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]!);
        if (names.length === 0) continue;
        const params = Object.fromEntries(names.map((n) => [n, TRAP]));
        const out = translateRef(locale, { key, params });
        expect(out.split(TRAP).length - 1, `${locale} ${key}`).toBe(names.length);
        // Aucun paramètre du modèle laissé non remplacé (hors ceux du nom piégé lui-même).
        expect(out.split(TRAP).join("")).not.toMatch(/\{\w+\}/);
        checked++;
      }
      expect(en[key], key).not.toMatch(JARGON);
    }
    expect(checked).toBeGreaterThan(5);
  });
});
