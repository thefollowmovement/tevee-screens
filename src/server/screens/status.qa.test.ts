// Tests QA (T05a) : cas limites du calcul de l'état d'un écran.
import { describe, expect, it } from "vitest";
import { computeScreenState, isScreenOnline, mediaStatusFromXibo, parseXiboLastAccessed } from "./status";

const now = new Date("2026-11-19T10:00:00Z");
const plusMinutes = (m: number, from = now) => new Date(from.getTime() + m * 60_000);

describe("QA T05a — lastAccessed : valeurs bizarres", () => {
  it("absent, nul, vide, texte libre, ISO, objet, booléen : null (jamais une date invalide)", () => {
    for (const v of [undefined, null, "", "abc", "2026-11-19T10:00:00Z", {}, [], true, false, Number.NaN, -5, "-5", "  "]) {
      const d = parseXiboLastAccessed(v);
      expect(d === null || !Number.isNaN(d.getTime()), `valeur ${String(v)}`).toBe(true);
    }
    expect(parseXiboLastAccessed(undefined)).toBeNull();
    expect(parseXiboLastAccessed("abc")).toBeNull();
    expect(parseXiboLastAccessed(-5)).toBeNull();
  });

  it("nombre démesuré (horodatage hors limites) : null, pas une « Invalid Date »", () => {
    // 1e13 secondes = au-delà de la date maximale de JavaScript.
    for (const v of [1e13, "10000000000000", Number.MAX_SAFE_INTEGER, Infinity]) {
      const d = parseXiboLastAccessed(v);
      expect(d === null || !Number.isNaN(d.getTime()), `valeur ${String(v)}`).toBe(true);
    }
  });

  it("minuit et changement de jour en texte heure de Paris", () => {
    expect(parseXiboLastAccessed("2026-11-19 00:00:00")).toEqual(new Date("2026-11-18T23:00:00Z"));
    expect(parseXiboLastAccessed("2026-12-31 23:59:59")).toEqual(new Date("2026-12-31T22:59:59Z"));
    expect(parseXiboLastAccessed("2026-13-01 00:00:00")).toBeNull();
    expect(parseXiboLastAccessed("2026-11-19 24:00:00")).toBeNull();
  });
});

describe("QA T05a — seuil des 10 minutes", () => {
  it("10 min pile en ligne ; 10 min + 1 ms hors ligne", () => {
    const lastSeenAt = plusMinutes(-10);
    expect(isScreenOnline({ loggedIn: true, lastSeenAt }, now)).toBe(true);
    expect(isScreenOnline({ loggedIn: true, lastSeenAt }, new Date(now.getTime() + 1))).toBe(false);
  });

  it("dernier contact dans le futur lointain (horloge du CMS déréglée) : pas une preuve de présence", () => {
    // Le commentaire de isScreenOnline annonce : « Un dernier contact inconnu ou dans
    // le futur lointain (horloge du CMS déréglée) n'est pas considéré comme une
    // preuve de présence au-delà du seuil ». Sinon, si le worker s'arrête, l'écran
    // reste affiché « en ligne » jusqu'à cette date future + 10 min.
    const future = plusMinutes(24 * 60);
    expect(isScreenOnline({ loggedIn: true, lastSeenAt: future }, now)).toBe(false);
    expect(computeScreenState({ online: true, mediaStatus: "up_to_date", lastSeenAt: future }, plusMinutes(60))).toBe(
      "offline",
    );
  });

  it("léger décalage d'horloge (quelques secondes dans le futur) : toujours en ligne", () => {
    expect(isScreenOnline({ loggedIn: true, lastSeenAt: new Date(now.getTime() + 5_000) }, now)).toBe(true);
  });

  it("nuit du changement d'heure de mars : 01:58 (hiver) → 03:07 (été) = 9 min réelles = en ligne", () => {
    const lastSeenAt = parseXiboLastAccessed("2026-03-29 01:58:00")!;
    const at = parseXiboLastAccessed("2026-03-29 03:07:00")!;
    expect(at.getTime() - lastSeenAt.getTime()).toBe(9 * 60_000);
    expect(isScreenOnline({ loggedIn: true, lastSeenAt }, at)).toBe(true);
  });

  it("nuit du changement d'heure d'octobre : contact à 02:50 (2e passage, hiver) relu à 03:01 = 11 min = hors ligne", () => {
    const lastSeenAt = new Date("2026-10-25T01:50:00Z"); // 02:50 heure d'hiver
    const at = parseXiboLastAccessed("2026-10-25 03:01:00")!;
    expect(isScreenOnline({ loggedIn: true, lastSeenAt }, at)).toBe(false);
  });
});

describe("QA T05a — mediaInventoryStatus inconnu", () => {
  it("valeurs inconnues : null, jamais « à jour »", () => {
    for (const v of [0, 4, -1, "abc", null, {}, "1.5"]) {
      expect(mediaStatusFromXibo(v), `valeur ${String(v)}`).not.toBe("up_to_date");
    }
    expect(
      computeScreenState({ online: true, mediaStatus: mediaStatusFromXibo(9), lastSeenAt: now }, now),
    ).toBe("downloading");
  });
});
