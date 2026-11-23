// T12 : textes des alertes côté commerçant (liste fermée) et dates en heure de Paris.
import { describe, expect, it } from "vitest";
import { formatParisDateTime } from "@/server/screens/format";
import { alertTypeLabel, clientAlertText, safeId } from "./types";

const JARGON = /xibo|layout|display ?group|widget|daypart|playlist|api|http|500|erreur interne|undefined|<|>/i;

describe("texte d'une alerte pour le commerçant", () => {
  it("chaque type de tâche a un texte de la liste fermée, sans jargon", () => {
    for (const jobType of ["upload_media", "delete_media", "publish", "sync_campaign", "express_broadcast", "prepare_screen", "screenshot", "<script>", 42, undefined]) {
      const text = clientAlertText({ type: "job_failed", details: { jobType } }, { mediaName: "Promo", screenName: "Vitrine" });
      expect(text).not.toMatch(JARGON);
      expect(text.length).toBeGreaterThan(20);
    }
  });

  it("type inconnu ou piégé : texte générique", () => {
    const text = clientAlertText({ type: "Xibo <b>500</b>", details: { message: "layout widget" } });
    expect(text).toBe("Un problème a été détecté sur vos écrans. Si cela continue, contactez l'équipe Tevee.");
  });

  it("écran hors ligne : nom et durée si connus", () => {
    expect(clientAlertText({ type: "screen_offline", details: {} }, { screenName: "Terrasse", offlineFor: "2 h" })).toBe(
      "L'écran « Terrasse » ne répond plus depuis 2 h — vérifiez qu'il est allumé et connecté.",
    );
    expect(clientAlertText({ type: "screen_offline", details: {} })).toBe(
      "L'écran ne répond plus — vérifiez qu'il est allumé et connecté.",
    );
  });

  it("libellés admin et identifiants lus dans un payload", () => {
    expect(alertTypeLabel("screen_offline")).toBe("Écran hors ligne");
    expect(alertTypeLabel("toString")).toBe("Autre alerte");
    expect(safeId("abc")).toBe("abc");
    expect(safeId("a\u0000b")).toBeUndefined();
    expect(safeId(12)).toBeUndefined();
    expect(safeId("x".repeat(129))).toBeUndefined();
  });
});

describe("dates en heure de Paris autour des changements d'heure (2026)", () => {
  it("29 mars : 01:59 puis 03:00 (l'heure de 02:00 n'existe pas)", () => {
    expect(formatParisDateTime(new Date("2026-03-29T00:59:00Z"))).toBe("29/03/2026 01:59");
    expect(formatParisDateTime(new Date("2026-03-29T01:00:00Z"))).toBe("29/03/2026 03:00");
    expect(formatParisDateTime(new Date("2026-03-29T01:00:05Z"), { seconds: true })).toBe("29/03/2026 03:00:05");
  });

  it("25 octobre : 02:30 deux fois (été puis hiver), puis 03:30", () => {
    expect(formatParisDateTime(new Date("2026-10-25T00:30:00Z"))).toBe("25/10/2026 02:30");
    expect(formatParisDateTime(new Date("2026-10-25T01:30:00Z"))).toBe("25/10/2026 02:30");
    expect(formatParisDateTime(new Date("2026-10-25T02:30:00Z"))).toBe("25/10/2026 03:30");
  });
});
