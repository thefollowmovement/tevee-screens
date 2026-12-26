// T16b3 : textes de la diffusion express en anglais (modules purs). Heure de
// Paris explicite : instants écrits en UTC, attentes en heure murale de Paris,
// changements d'heure du 29 mars et du 25 octobre 2026. Le français par défaut
// reste identique (mêmes appels sans langue = « fr »).
import { describe, expect, it } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { formatNumber } from "@/i18n/format";
import { screensCountText } from "@/i18n/counts";
import { selectedScreensText, screensCountText as pickerCount } from "@/components/screen-picker";
import { otherScreensLabel, screensLine } from "@/server/restaurants/shared-labels";
import { closingPlan, closingRecap, closingRefusal, closingTimeLabel, openAllDayLabel, type ClosingPlan } from "./closing-end";
import { EXPRESS_LIVE_WARNING, expressDisplayStatus, expressLiveWarning, formatExpressMoment, formatExpressUntil } from "./display";
import { parseExpressEnd } from "./end-input";
import { durationLabel, endSummary, replacementParts, screensCountLabel } from "./recap";
import { EXPRESS_MESSAGES, expressSyncFailureMessage, validateExpressEnd } from "./rules";

/** Espace insécable (avant AM/PM, séparateur de milliers) → espace ordinaire. */
const plain = (text: string | null) => text?.replace(/[  ]/g, " ") ?? null;

const input = (fin: string, extra: Partial<{ dureeMinutes: string; heureFin: string; dateFin: string }> = {}) => ({
  fin,
  dureeMinutes: "",
  heureFin: "",
  dateFin: "",
  ...extra,
});

// Jeudi 26 novembre 2026, 11:00 à Paris.
const NOW = new Date("2026-11-26T10:00:00Z");

describe("fin et moments en anglais (heure de Paris)", () => {
  it("aujourd'hui, demain, hier, autre jour, autre année", () => {
    expect(plain(formatExpressUntil(new Date("2026-11-26T17:30:00Z"), NOW, "en"))).toBe("until 6:30 PM");
    expect(plain(formatExpressUntil(new Date("2026-11-27T08:00:00Z"), NOW, "en"))).toBe("until tomorrow at 9:00 AM");
    expect(plain(formatExpressUntil(new Date("2026-11-28T17:30:00Z"), NOW, "en"))).toBe("until Saturday, November 28 at 6:30 PM");
    expect(plain(formatExpressMoment(new Date("2026-11-25T22:10:00Z"), NOW, "en"))).toBe("yesterday at 11:10 PM");
    expect(plain(formatExpressMoment(new Date("2026-12-01T13:05:00Z"), NOW, "en"))).toBe("Tuesday, December 1 at 2:05 PM");
    const newYearEve = new Date("2026-12-30T10:00:00Z");
    expect(plain(formatExpressUntil(new Date("2027-01-02T11:00:00Z"), newYearEve, "en"))).toBe(
      "until Saturday, January 2, 2027 at 12:00 PM",
    );
    // Français par défaut : inchangé.
    expect(formatExpressUntil(new Date("2026-11-28T17:30:00Z"), NOW)).toBe("jusqu'au samedi 28 novembre 18:30");
    expect(formatExpressUntil(new Date("2026-11-28T17:30:00Z"), NOW, "fr")).toBe("jusqu'au samedi 28 novembre 18:30");
  });

  it("25 octobre 2026 : 02:30 existe deux fois → (summer time) / (winter time)", () => {
    const saturdayEvening = new Date("2026-10-24T21:00:00Z"); // samedi 23:00 à Paris
    expect(plain(endSummary(input("heure", { heureFin: "02:30" }), saturdayEvening, "en"))).toBe(
      "until tomorrow at 2:30 AM (summer time)",
    );
    expect(plain(formatExpressUntil(new Date("2026-10-25T01:30:00Z"), saturdayEvening, "en"))).toBe(
      "until tomorrow at 2:30 AM (winter time)",
    );
    expect(endSummary(input("heure", { heureFin: "02:30" }), saturdayEvening)).toBe("jusqu'à demain 02:30 (heure d'été)");
  });

  it("29 mars 2026 : 02:30 n'existe pas → refus anglais, français inchangé", () => {
    const saturdayNoon = new Date("2026-03-28T11:00:00Z");
    expect(endSummary(input("heure", { heureFin: "02:30" }), saturdayNoon, "en")).toBeNull();
    const refusedEn = parseExpressEnd(input("heure", { heureFin: "02:30" }), saturdayNoon, "en");
    expect(refusedEn.ok).toBe(false);
    expect(plain(refusedEn.ok ? null : refusedEn.message)).toBe(
      "Sunday, March 29, 2026 at 2:30 AM doesn't exist in Paris (the clocks go forward from 2:00 AM to 3:00 AM that night): choose 3:00 AM or later.",
    );
    const refusedFr = parseExpressEnd(input("date", { dateFin: "2026-03-29T02:30" }), saturdayNoon);
    expect(refusedFr.ok ? null : refusedFr.message).toBe(
      "Le 29/03/2026 à 02:30 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00)\u00a0: choisissez 03:00 ou plus tard.",
    );
    // Juste après le saut : 03:00 existe.
    expect(plain(endSummary(input("date", { dateFin: "2026-03-29T03:00" }), saturdayNoon, "en"))).toBe(
      "until tomorrow at 3:00 AM",
    );
  });

  it("saisie invalide : messages anglais du dictionnaire", () => {
    const at = (fin: string, extra = {}) => {
      const r = parseExpressEnd(input(fin, extra), NOW, "en");
      return r.ok ? null : r.message;
    };
    expect(at("")).toBe(en["expressEnd.finMissing"]);
    expect(at("duree", { dureeMinutes: "abc" })).toBe(en["expressEnd.durationInvalid"]);
    expect(at("heure", { heureFin: "25:00" })).toBe(en["expressEnd.timeInvalid"]);
    expect(at("date", { dateFin: "demain" })).toBe(en["expressEnd.dateInvalid"]);
    expect(validateExpressEnd(new Date(NOW.getTime() + 60_000), NOW, "en")).toBe(en["expressForm.endTooSoon"]);
    expect(validateExpressEnd(new Date(NOW.getTime() + 8 * 86_400_000), NOW, "en")).toBe(en["expressForm.endTooLate"]);
    expect(validateExpressEnd(null, NOW, "en")).toBe(en["expressForm.endMissing"]);
    expect(validateExpressEnd(null, NOW)).toBe(fr["expressForm.endMissing"]);
  });
});

describe("récapitulatif en anglais", () => {
  it("durées et « for 1 hour »", () => {
    expect(durationLabel(60, "en")).toBe("1 hour");
    expect(durationLabel(120, "en")).toBe("2 hours");
    expect(durationLabel(1, "en")).toBe("1 minute");
    expect(durationLabel(30, "en")).toBe("30 minutes");
    expect(durationLabel(90, "en")).toBe("1 hr 30 min");
    expect(durationLabel(65, "en")).toBe("1 hr 5 min");
    expect(endSummary(input("duree", { dureeMinutes: "60" }), NOW, "en")).toBe("for 1 hour");
    expect(endSummary(input("duree", { dureeMinutes: "60" }), NOW)).toBe("pendant 1 heure");
  });

  it("diffusion remplacée : guillemets anglais, noms jamais traduits", () => {
    const names = new Map([
      ["v", "Vitrine"],
      ["t", "Terrasse"],
    ]);
    expect(replacementParts([{ mediaName: "Promo été", screenIds: ["v", "t"] }], new Set(["v", "t"]), names, "en")).toEqual([
      "Terrasse, Vitrine (“Promo été”)",
    ]);
    expect(replacementParts([{ mediaName: "Promo", screenIds: ["v"] }], new Set(["v"]), names)).toEqual(["Vitrine (« Promo »)"]);
  });
});

describe("reprise T16b2 : un seul compteur d'écrans par langue", () => {
  it("0, 1, 2, 1 000 dans les deux langues, nombre formaté selon la langue", () => {
    const thousandFr = formatNumber("fr", 1000);
    expect(screensCountText(0, 0, false, "en")).toBe("0 screens");
    expect(screensCountText(1, 1, false, "en")).toBe("1 screen");
    expect(screensCountText(2, 1, false, "en")).toBe("2 screens");
    expect(screensCountText(1000, 1000, true, "en")).toBe("1,000 screens in 1,000 restaurants");
    expect(screensCountText(2, 1, true, "en")).toBe("2 screens in 1 restaurant");
    expect(screensCountText(0, 0, false)).toBe("0 écran");
    expect(screensCountText(1, 1, false)).toBe("1 écran");
    expect(screensCountText(2, 1, false)).toBe("2 écrans");
    expect(screensCountText(1000, 1000, true)).toBe(`${thousandFr} écrans dans ${thousandFr} restaurants`);
    expect(plain(screensCountText(1000, 2, true))).toBe("1 000 écrans dans 2 restaurants");
    expect(plain(otherScreensLabel(1000, "en"))).toBe("+ 1,000 screens at other restaurants");
    // T16c2 : nombre formaté en français aussi, comme le récapitulatif (« 1 000 écrans »).
    expect(otherScreensLabel(1000)).toBe(`+ ${thousandFr} écrans d'autres restaurants`);
    expect(plain(screensLine(["Vitrine"], 1000))).toBe("Vitrine + 1 000 écrans d'autres restaurants");
    expect(screensLine([], 1000, "en")).toBe("1,000 screens at other restaurants");
  });

  it("le récapitulatif de la diffusion express et le sélecteur d'écrans donnent le même texte", () => {
    for (const locale of ["fr", "en"] as const) {
      for (const [screens, restaurants] of [
        [0, 0],
        [1, 1],
        [2, 1],
        [3, 2],
        [1000, 12],
      ] as const) {
        for (const multi of [false, true]) {
          const expected = screensCountText(screens, restaurants, multi, locale);
          expect(screensCountLabel(screens, restaurants, multi, locale)).toBe(expected);
          expect(pickerCount(screens, restaurants, multi, locale)).toBe(expected);
        }
      }
    }
    expect(selectedScreensText(1000, 2, true, "en")).toBe("1,000 screens in 2 restaurants selected");
  });
});

describe("« Until closing » en anglais", () => {
  const restaurants = [
    { id: "b", name: "Bastille", closingTime: "23:30" },
    { id: "m", name: "Montmartre", closingTime: "01:30" },
  ];

  it("récapitulatif et heure de l'option", () => {
    const plan = closingPlan(restaurants, NOW);
    expect(plain(closingRecap(plan, NOW, false, "en"))).toBe("Bastille: until 11:30 PM · Montmartre: until tomorrow at 1:30 AM");
    expect(closingRecap(plan, NOW, false)).toBe("Bastille\u00a0: jusqu'à 23:30 · Montmartre\u00a0: jusqu'à demain 01:30");
    expect(plain(closingRecap(plan, NOW, true, "en"))).toBe("until 11:30 PM");
    expect(plain(closingTimeLabel(plan.ends[0]!.endsAt, "en"))).toBe("11:30 PM");
    expect(closingTimeLabel(plan.ends[0]!.endsAt)).toBe("23:30");
  });

  it("refus : noms jamais traduits, listes « A and B », français inchangé", () => {
    const plan: ClosingPlan = { ends: [], notSet: ["Bastille"], closed: ["Montmartre", "Nation"], allDay: ["Gare", "Opéra", "Wagram"] };
    expect(closingRefusal(plan, false, "en")).toBe(
      "Bastille has no closing time. Montmartre and Nation are already closed. Gare, Opéra, and Wagram are open 24/7.",
    );
    expect(closingRefusal(plan, false)).toBe(
      "Bastille n'a pas d'heure de fermeture. Montmartre et Nation sont déjà fermés. Gare, Opéra et Wagram sont ouverts 24 h/24.",
    );
    const many: ClosingPlan = { ends: [], notSet: ["A", "B"], closed: ["C"], allDay: ["D"] };
    expect(closingRefusal(many, false, "en")).toBe("A and B have no closing time. C is already closed. D is open 24/7.");
    expect(closingRefusal({ ends: [], notSet: ["X"], closed: [], allDay: [] }, true, "en")).toBe(en["expressClosing.singleNotSet"]);
    expect(closingRefusal({ ends: [], notSet: [], closed: ["X"], allDay: [] }, true, "en")).toBe(en["expressClosing.singleClosed"]);
    expect(closingRefusal({ ends: [], notSet: [], closed: [], allDay: ["X"] }, true, "en")).toBe(en["expressClosing.singleAllDay"]);
    expect(openAllDayLabel("en")).toBe("Open 24/7");
    expect(openAllDayLabel()).toBe("Ouvert 24 h/24");
  });
});

describe("statuts et messages du worker en anglais", () => {
  const live = { status: "active" as const, endsAt: new Date("2026-11-26T12:00:00Z"), xiboEventId: 7 };

  it("libellés de statut", () => {
    expect(expressDisplayStatus(live, undefined, NOW, "en").label).toBe("Playing now");
    expect(expressDisplayStatus({ ...live, status: "pending" }, undefined, NOW, "en").label).toBe("Getting ready");
    expect(expressDisplayStatus({ ...live, status: "ended" }, undefined, NOW, "en").label).toBe("Finished");
    expect(expressDisplayStatus({ ...live, status: "cancelled", xiboEventId: null }, undefined, NOW, "en").label).toBe("Stopped");
    expect(
      expressDisplayStatus({ ...live, status: "cancelled", xiboEventId: null, cancelReason: "replaced" }, undefined, NOW, "en").label,
    ).toBe("Replaced");
    expect(expressDisplayStatus({ ...live, status: "cancelled" }, undefined, NOW, "en").label).toBe("Stopping");
    expect(expressDisplayStatus(live, undefined, NOW).label).toBe("En cours");
  });

  it("message écrit en français par le worker : relu par son code ; inconnu → message générique anglais", () => {
    const failed = { ...live, status: "failed" as const };
    const job = (error: string) => ({ status: "failed", error });
    expect(expressDisplayStatus(failed, job(EXPRESS_MESSAGES.mediaNotReady), NOW, "en")).toEqual({
      status: "failed",
      label: "Couldn't start",
      message: en["expressSync.mediaNotReady"],
    });
    expect(expressDisplayStatus(failed, job("Erreur interne : délai dépassé"), NOW, "en").message).toBe(en["expressSync.failed"]);
    expect(expressDisplayStatus({ ...live, status: "cancelled" }, job("boom"), NOW, "en").message).toBe(en["expressSync.cancelFailed"]);
    expect(expressSyncFailureMessage(EXPRESS_MESSAGES.requestedAgain, EXPRESS_MESSAGES.failed, "en")).toBe(en["expressSync.failed"]);
    expect(expressSyncFailureMessage("boom")).toBe(EXPRESS_MESSAGES.failed);
    expect(expressSyncFailureMessage("boom", "Repli libre")).toBe("Repli libre");
    expect(expressLiveWarning(live, job("boom"), NOW, "en")).toBe(en["express.liveWarning"]);
    expect(expressLiveWarning(live, job("boom"), NOW)).toBe(EXPRESS_LIVE_WARNING);
  });
});
