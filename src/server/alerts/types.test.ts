// T12 : textes des alertes côté commerçant (liste fermée) et dates en heure de Paris.
import { describe, expect, it } from "vitest";
import { translate } from "@/i18n";
import { formatParisDateTime } from "@/server/screens/format";
import { alertTypeLabel, clientAlertText, safeId } from "./types";

const JARGON = /xibo|layout|display ?group|widget|daypart|playlist|api|http|500|erreur interne|undefined|<|>/i;

describe("texte d'une alerte pour le commerçant", () => {
  it("chaque type de tâche a un texte de la liste fermée, sans jargon", () => {
    for (const jobType of ["upload_media", "delete_media", "publish", "sync_campaign", "sync_express", "prepare_screen", "screenshot", "<script>", 42, undefined]) {
      const text = clientAlertText({ type: "job_failed", details: { jobType } }, { mediaName: "Promo", screenName: "Vitrine" });
      expect(text).not.toMatch(JARGON);
      expect(text.length).toBeGreaterThan(20);
    }
  });

  it("tâche en échec : dit où réessayer, et seulement là où c'est possible (T39)", () => {
    const text = (jobType: string, locale: "fr" | "en") => clientAlertText({ type: "job_failed", details: { jobType } }, {}, locale);
    expect(text("sync_campaign", "fr")).toBe(
      "Une campagne n'a pas pu être mise à jour sur vos écrans. Vous pouvez réessayer depuis la page « Campagnes ».",
    );
    expect(text("sync_campaign", "en")).toBe(
      "A campaign couldn't be updated on your screens. You can try again from the “Campaigns” page.",
    );
    // La même tâche lance ET arrête une diffusion : le texte ne dit pas « lancée » pour un arrêt raté.
    expect(text("sync_express", "fr")).toBe(
      "Une diffusion express n'a pas pu être lancée ou arrêtée. Ouvrez la page « Diffusion express » pour voir son état et réessayer.",
    );
    expect(text("sync_express", "en")).toBe(
      "An express broadcast couldn't be started or stopped. Open the “Express broadcast” page to see its status and try again.",
    );
    // Autre tâche : rien à relancer pour le commerçant.
    expect(text("autre", "fr")).toBe("Une opération sur vos écrans n'a pas abouti. Si cela continue, contactez l'équipe Tevee.");
    expect(text("autre", "en")).toBe("Something on your screens didn't work. If it keeps happening, contact the Tevee team.");
    // Les pages citées portent bien ce nom dans le menu.
    expect(text("sync_campaign", "fr")).toContain(translate("fr", "nav.client.campaigns"));
    expect(text("sync_express", "fr")).toContain(translate("fr", "nav.client.express"));
    expect(text("sync_campaign", "en")).toContain(translate("en", "nav.client.campaigns"));
    expect(text("sync_express", "en")).toContain(translate("en", "nav.client.express"));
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
