import { describe, expect, it } from "vitest";
import {
  computeScreenState,
  isScreenOnline,
  mediaStatusFromXibo,
  parseXiboLastAccessed,
  readOfflineAfterMinutes,
  SCREEN_STATE_LABELS,
} from "./status";

const now = new Date("2026-11-19T10:00:00Z");
const minutesAgo = (m: number, from = now) => new Date(from.getTime() - m * 60_000);

describe("état affiché d'un écran", () => {
  it("en ligne et à jour, téléchargement, hors ligne, introuvable", () => {
    const base = { online: true, lastSeenAt: minutesAgo(1) };
    expect(computeScreenState({ ...base, mediaStatus: "up_to_date" }, now)).toBe("online");
    expect(computeScreenState({ ...base, mediaStatus: "downloading" }, now)).toBe("downloading");
    // « Pas à jour » ou inconnu : on n'affiche jamais « à jour » sans confirmation de Xibo.
    expect(computeScreenState({ ...base, mediaStatus: "out_of_date" }, now)).toBe("downloading");
    expect(computeScreenState({ ...base, mediaStatus: null }, now)).toBe("downloading");
    expect(computeScreenState({ ...base, online: false, mediaStatus: "up_to_date" }, now)).toBe("offline");
    expect(
      computeScreenState({ ...base, mediaStatus: "up_to_date", xiboMissingAt: minutesAgo(5) }, now),
    ).toBe("missing");
    expect(SCREEN_STATE_LABELS.online).toBe("En ligne · à jour");
    expect(SCREEN_STATE_LABELS.offline).toBe("Hors ligne");
  });

  it("seuil de 10 minutes : 10 min pile = en ligne, au-delà = hors ligne", () => {
    const s = (lastSeenAt: Date | null) => computeScreenState({ online: true, mediaStatus: "up_to_date", lastSeenAt }, now);
    expect(s(minutesAgo(10))).toBe("online");
    expect(s(new Date(minutesAgo(10).getTime() - 1000))).toBe("offline");
    expect(s(null)).toBe("offline");
    // Seuil configurable.
    expect(computeScreenState({ online: true, mediaStatus: "up_to_date", lastSeenAt: minutesAgo(12) }, now, 15)).toBe(
      "online",
    );
  });

  it("loggedIn = 0 : hors ligne même avec un contact récent", () => {
    expect(isScreenOnline({ loggedIn: false, lastSeenAt: minutesAgo(0) }, now)).toBe(false);
    expect(isScreenOnline({ loggedIn: true, lastSeenAt: minutesAgo(0) }, now)).toBe(true);
  });

  it("changement d'heure d'octobre : 02:55 (heure d'été) → 02:05 (heure d'hiver) = 10 min réelles", () => {
    // 25/10/2026 : à 03:00 CEST on revient à 02:00 CET. À l'horloge murale, le
    // dernier contact (02:55) semble « dans le futur » ; en réalité 10 min ont passé.
    const lastSeenAt = new Date("2026-10-25T00:55:00Z"); // 02:55 heure d'été
    const at = new Date("2026-10-25T01:05:00Z"); // 02:05 heure d'hiver
    expect(isScreenOnline({ loggedIn: true, lastSeenAt }, at)).toBe(true);
    expect(isScreenOnline({ loggedIn: true, lastSeenAt }, new Date(at.getTime() + 1000))).toBe(false);
  });

  it("changement d'heure de mars : 01:55 → 03:05 = 10 min réelles, pas 70", () => {
    const lastSeenAt = new Date("2026-03-29T00:55:00Z"); // 01:55 heure d'hiver
    const at = new Date("2026-03-29T01:05:00Z"); // 03:05 heure d'été
    expect(isScreenOnline({ loggedIn: true, lastSeenAt }, at)).toBe(true);
  });
});

describe("conversion des valeurs Xibo", () => {
  it("mediaInventoryStatus", () => {
    expect(mediaStatusFromXibo(1)).toBe("up_to_date");
    expect(mediaStatusFromXibo(2)).toBe("downloading");
    expect(mediaStatusFromXibo("3")).toBe("out_of_date");
    expect(mediaStatusFromXibo(0)).toBeNull();
    expect(mediaStatusFromXibo(undefined)).toBeNull();
  });

  it("lastAccessed en secondes Unix (swagger)", () => {
    expect(parseXiboLastAccessed(1_795_000_000)).toEqual(new Date(1_795_000_000_000));
    expect(parseXiboLastAccessed("1795000000")).toEqual(new Date(1_795_000_000_000));
    expect(parseXiboLastAccessed(null)).toBeNull();
    expect(parseXiboLastAccessed(0)).toBeNull();
    expect(parseXiboLastAccessed("n'importe quoi")).toBeNull();
    expect(parseXiboLastAccessed({})).toBeNull();
  });

  it("lastAccessed en texte « heure de Paris », y compris aux changements d'heure", () => {
    expect(parseXiboLastAccessed("2026-11-19 11:00:00")).toEqual(new Date("2026-11-19T10:00:00Z"));
    expect(parseXiboLastAccessed("2026-07-01 12:00:00")).toEqual(new Date("2026-07-01T10:00:00Z"));
    // 02:30 existe deux fois le 25/10/2026 : première occurrence (heure d'été).
    expect(parseXiboLastAccessed("2026-10-25 02:30:00")).toEqual(new Date("2026-10-25T00:30:00Z"));
    expect(parseXiboLastAccessed("2026-10-25 03:30:00")).toEqual(new Date("2026-10-25T02:30:00Z"));
    // 02:30 n'existe pas le 29/03/2026 : on garde le décalage d'avant le saut.
    expect(parseXiboLastAccessed("2026-03-29 02:30:00")).toEqual(new Date("2026-03-29T01:30:00Z"));
    expect(parseXiboLastAccessed("2026-03-29 03:30:00")).toEqual(new Date("2026-03-29T01:30:00Z"));
    expect(parseXiboLastAccessed("2026-02-30 10:00:00")).toBeNull();
  });

  it("SCREEN_OFFLINE_AFTER_MIN", () => {
    expect(readOfflineAfterMinutes({})).toBe(10);
    expect(readOfflineAfterMinutes({ SCREEN_OFFLINE_AFTER_MIN: "15" })).toBe(15);
    expect(() => readOfflineAfterMinutes({ SCREEN_OFFLINE_AFTER_MIN: "0" })).toThrow(/SCREEN_OFFLINE_AFTER_MIN/);
    expect(() => readOfflineAfterMinutes({ SCREEN_OFFLINE_AFTER_MIN: "dix" })).toThrow(/SCREEN_OFFLINE_AFTER_MIN/);
  });
});
