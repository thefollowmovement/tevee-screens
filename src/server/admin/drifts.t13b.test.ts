// T13b : page « Écarts avec Xibo » — regroupement par écran, ordre, niveau en
// toutes lettres, heure de Paris (changements d'heure), durée lisible, et
// texte de la dernière revérification. Horloge figée : aucun test ne dépend
// de l'heure réelle.
import { describe, expect, it } from "vitest";
import { reconcileDriftText } from "@/server/alerts/types";
import type { Alert, Job } from "@/server/auth";
import { buildDriftGroups, RECENT_CHECK_WINDOW_MS, type DriftsInput } from "./drifts";
import { RECONCILE_XIBO_FAILED, parseReconcileResult, reconcileCheckView } from "./reconcile-check";

const HOUR = 3_600_000;

function alert(over: Partial<Alert> & { screenId: string; kind: string; at: Date }): Alert {
  const { screenId, kind, at, ...rest } = over;
  return {
    id: `al-${screenId}-${kind}-${at.getTime()}`,
    clientId: "cA",
    type: "reconcile_drift",
    message: `Écran : détail technique ${kind}`,
    level: "warning",
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${screenId}:${kind}`,
    details: { screenId, kind, key: kind, scope: "widgets" },
    resolved: false,
    resolvedAt: null,
    createdAt: at,
    ...rest,
  } as Alert;
}

function job(over: Partial<Job> & { screenId: string }): Job {
  const { screenId, ...rest } = over;
  const created = rest.createdAt ?? new Date("2026-11-27T13:00:00Z");
  return {
    id: `job-${screenId}`,
    clientId: "cA",
    type: "reconcile",
    payload: { screenId },
    status: "pending",
    currentStep: null,
    steps: [],
    attempts: 0,
    error: null,
    createdByRole: "admin",
    runAfter: null,
    resultUncertain: false,
    createdAt: created,
    updatedAt: created,
    startedAt: null,
    finishedAt: null,
    ...rest,
  } as Job;
}

const base: Omit<DriftsInput, "alerts" | "checks"> = {
  screens: [
    { id: "s1", name: "Vitrine", clientId: "cA", restaurantId: "rA1" },
    { id: "s2", name: "Comptoir", clientId: "cA", restaurantId: "rA2" },
    { id: "s3", name: "Caisse", clientId: "cB", restaurantId: "rB" },
    { id: "s4", name: "Terrasse", clientId: "cB", restaurantId: "rB" },
  ],
  clients: [
    { id: "cA", name: "Le Comptoir" },
    { id: "cB", name: "Boulangerie Martin" },
  ],
  restaurants: [
    { id: "rA1", clientId: "cA", name: "Bastille" },
    { id: "rA2", clientId: "cA", name: "Opéra" },
    { id: "rB", clientId: "cB", name: "Boulangerie Martin" },
  ],
};

describe("buildDriftGroups", () => {
  const now = new Date("2026-11-27T13:32:00Z"); // 14:32 à Paris

  it("regroupe par écran ; critiques d'abord, puis le plus ancien ; niveau en toutes lettres", () => {
    const groups = buildDriftGroups(
      {
        ...base,
        alerts: [
          alert({ screenId: "s1", kind: "widget_extra", at: new Date(now.getTime() - 5 * HOUR) }),
          alert({ screenId: "s2", kind: "orphan_event", at: new Date(now.getTime() - 9 * HOUR) }),
          alert({ screenId: "s3", kind: "layout_missing", level: "critical", clientId: "cB", at: new Date(now.getTime() - HOUR) }),
          alert({ screenId: "s1", kind: "always_event_missing", level: "critical", at: new Date(now.getTime() - 2 * HOUR) }),
          // Déjà résolue : ignorée.
          alert({ screenId: "s4", kind: "orphan_event", clientId: "cB", resolved: true, at: new Date(now.getTime() - 20 * HOUR) }),
        ],
        checks: [],
      },
      now,
    );
    // s1 (critique, plus ancien écart 5 h) avant s3 (critique, 1 h) ; puis s2 (avertissement).
    expect(groups.map((g) => g.screenId)).toEqual(["s1", "s3", "s2"]);
    const [s1, s3, s2] = groups;
    expect(s1).toMatchObject({
      screenName: "Vitrine",
      clientName: "Le Comptoir",
      restaurantName: "Bastille",
      href: "/admin/ecrans/s1",
      hasCritical: true,
    });
    // Dans un écran : critique d'abord.
    expect(s1!.drifts.map((d) => d.levelLabel)).toEqual(["Critique", "Avertissement"]);
    expect(s1!.drifts[0]).toMatchObject({
      text: "L'événement « toujours » de l'écran a disparu\u00a0: l'écran n'affiche plus sa liste.",
      openedAt: "27/11/2026 12:32",
      openedAtIso: "2026-11-27T11:32:00.000Z",
      since: "2 h",
      technical: "Écran : détail technique always_event_missing",
    });
    // Client à un seul restaurant : pas de restaurant affiché.
    expect(s3).toMatchObject({ clientName: "Boulangerie Martin", restaurantName: null });
    expect(s2!.drifts[0]).toMatchObject({ levelLabel: "Avertissement", since: "9 h" });
  });

  it("heure de Paris de part et d'autre des changements d'heure ; durée en heures réelles", () => {
    // Dernier dimanche d'octobre 2026 (25/10) : 02:30 existe deux fois (UTC+2 puis UTC+1).
    const first = new Date("2026-10-25T00:30:00Z");
    const second = new Date("2026-10-25T01:30:00Z");
    // Dernier dimanche de mars 2026 (29/03) : de 01:59 on passe à 03:00.
    const spring = new Date("2026-03-29T01:30:00Z");
    const groups = buildDriftGroups(
      {
        ...base,
        alerts: [
          alert({ screenId: "s1", kind: "widget_extra", at: first }),
          alert({ screenId: "s2", kind: "widget_extra", at: second }),
          alert({ screenId: "s3", kind: "widget_extra", clientId: "cB", at: spring }),
        ],
        checks: [],
      },
      new Date("2026-10-25T03:30:00Z"),
    );
    const byScreen = new Map(groups.map((g) => [g.screenId, g.drifts[0]!]));
    expect(byScreen.get("s1")).toMatchObject({ openedAt: "25/10/2026 02:30", since: "3 h" });
    expect(byScreen.get("s2")).toMatchObject({ openedAt: "25/10/2026 02:30", since: "2 h" });
    expect(byScreen.get("s3")!.openedAt).toBe("29/03/2026 03:30");
  });

  it("écran revérifié récemment sans écart ouvert : affiché en dernier, avec son résultat ; ancien : non", () => {
    const now2 = new Date("2026-11-27T13:32:00Z");
    const groups = buildDriftGroups(
      {
        ...base,
        alerts: [alert({ screenId: "s2", kind: "orphan_event", at: new Date(now2.getTime() - HOUR) })],
        checks: [
          job({
            screenId: "s1",
            status: "succeeded",
            payload: { screenId: "s1", result: { outcome: "checked", drifts: 0 } },
            createdAt: new Date(now2.getTime() - 60_000),
            finishedAt: new Date(now2.getTime() - 30_000),
          }),
          job({
            screenId: "s4",
            clientId: "cB",
            status: "succeeded",
            payload: { screenId: "s4", result: { outcome: "checked", drifts: 0 } },
            createdAt: new Date(now2.getTime() - RECENT_CHECK_WINDOW_MS - 60_000),
            finishedAt: new Date(now2.getTime() - RECENT_CHECK_WINDOW_MS),
          }),
        ],
      },
      now2,
    );
    expect(groups.map((g) => g.screenId)).toEqual(["s2", "s1"]);
    expect(groups[1]).toMatchObject({ drifts: [], check: { state: "clean", text: "Revérifié à 14:31\u00a0: aucun écart." } });
  });

  it("aucun écart ni vérification : aucune carte", () => {
    expect(buildDriftGroups({ ...base, alerts: [], checks: [] }, new Date("2026-11-27T13:32:00Z"))).toEqual([]);
  });

  it("écran supprimé : carte sans lien, client de l'alerte", () => {
    const [g] = buildDriftGroups(
      { ...base, alerts: [alert({ screenId: "disparu", kind: "orphan_event", at: new Date("2026-11-27T10:00:00Z") })], checks: [] },
      new Date("2026-11-27T13:32:00Z"),
    );
    expect(g).toMatchObject({ screenName: "Écran introuvable", clientName: "Le Comptoir", href: null });
  });
});

describe("reconcileCheckView", () => {
  const now = new Date("2026-11-27T13:32:00Z");
  const finished = (result: unknown, finishedAt = new Date("2026-11-27T13:31:00Z")) =>
    reconcileCheckView(job({ screenId: "s1", status: "succeeded", payload: { screenId: "s1", result }, finishedAt }), now, "fr", { showCampaigns: true });

  it("tâche pas terminée : jamais de résultat annoncé", () => {
    expect(reconcileCheckView(job({ screenId: "s1", status: "pending" }), now, "fr", { showCampaigns: true })).toMatchObject({
      active: true,
      text: "Vérification demandée…",
    });
    for (const status of ["running", "waiting"] as const) {
      // Même si un résultat traîne dans le payload, il n'est pas lu avant la fin.
      const view = reconcileCheckView(
        job({ screenId: "s1", status, payload: { screenId: "s1", result: { outcome: "checked", drifts: 0 } } }),
        now,
        "fr",
        { showCampaigns: true },
      );
      expect(view).toMatchObject({ active: true, text: "Vérification en cours…" });
    }
  });

  it("résultats terminés", () => {
    expect(finished({ outcome: "checked", drifts: 0 }).text).toBe("Revérifié à 14:31\u00a0: aucun écart.");
    expect(finished({ outcome: "checked", drifts: 1 }).text).toBe("Revérifié à 14:31\u00a0: 1 écart toujours présent.");
    expect(finished({ outcome: "checked", drifts: 3 }).text).toBe("Revérifié à 14:31\u00a0: 3 écarts toujours présents.");
    expect(finished({ outcome: "busy" })).toMatchObject({
      state: "postponed",
      text: "Vérification reportée\u00a0: une publication ou une mise à jour est en cours sur cet écran.",
    });
    expect(finished({ outcome: "not_ready" }).state).toBe("not_ready");
    // Résultat illisible (payload non fiable) : pas de faux « aucun écart ».
    expect(finished({ outcome: "checked", drifts: -1 })).toMatchObject({ state: "done", text: "Vérification terminée à 14:31." });
    expect(finished("n'importe quoi").state).toBe("done");
  });

  it("veille, jour plus ancien, nuit du changement d'heure", () => {
    expect(finished({ outcome: "checked", drifts: 0 }, new Date("2026-11-26T22:59:00Z")).text).toBe(
      "Revérifié hier à 23:59\u00a0: aucun écart.",
    );
    expect(finished({ outcome: "checked", drifts: 0 }, new Date("2026-11-20T08:05:00Z")).text).toBe(
      "Revérifié le 20 nov. à 09:05\u00a0: aucun écart.",
    );
    const dst = reconcileCheckView(
      job({
        screenId: "s1",
        status: "succeeded",
        payload: { screenId: "s1", result: { outcome: "checked", drifts: 0 } },
        finishedAt: new Date("2026-10-25T01:30:00Z"),
      }),
      new Date("2026-10-25T02:00:00Z"),
      "fr",
      { showCampaigns: true },
    );
    expect(dst.text).toBe("Revérifié à 02:30\u00a0: aucun écart.");
  });

  it("échec : « Xibo n'a pas répondu » ; autre raison reprise", () => {
    const failed = (error: string | null) =>
      reconcileCheckView(job({ screenId: "s1", status: "failed", error, finishedAt: now }), now, "fr", { showCampaigns: true });
    expect(failed(RECONCILE_XIBO_FAILED)).toMatchObject({
      state: "failed",
      active: false,
      text: "Vérification impossible\u00a0: Xibo n'a pas répondu, réessayez dans quelques minutes.",
    });
    expect(failed(null).text).toBe(RECONCILE_XIBO_FAILED);
    expect(failed("Erreur interne\u00a0: l'équipe Tevee a été alertée.").text).toBe(
      "Vérification impossible\u00a0: Erreur interne\u00a0: l'équipe Tevee a été alertée.",
    );
  });

  it("parseReconcileResult refuse un résultat mal formé", () => {
    expect(parseReconcileResult(null)).toBeNull();
    expect(parseReconcileResult({ result: { outcome: "checked", drifts: 1.5 } })).toBeNull();
    expect(parseReconcileResult({ result: { outcome: "checked", drifts: "2" } })).toBeNull();
    expect(parseReconcileResult({ result: { outcome: "autre" } })).toBeNull();
    expect(parseReconcileResult({ result: { outcome: "busy", extra: 1 } })).toEqual({ outcome: "busy" });
  });
});

describe("reconcileDriftText", () => {
  it("une phrase lisible par type d'écart, avec les noms enregistrés", () => {
    expect(reconcileDriftText({ kind: "widget_missing", mediaName: "Promo.jpg", missing: 1, expectedCount: 1 })).toBe(
      "Le média «\u00a0Promo.jpg\u00a0» publié manque dans la playlist.",
    );
    expect(reconcileDriftText({ kind: "widget_missing", mediaName: "Promo.jpg", missing: 1, expectedCount: 2 })).toBe(
      "Le média «\u00a0Promo.jpg\u00a0» publié manque dans la playlist (1 sur 2).",
    );
    // Alerte créée avant T13b : pas de nom enregistré.
    expect(reconcileDriftText({ kind: "widget_missing" })).toBe("Le média publié manque dans la playlist.");
    expect(reconcileDriftText({ kind: "orphan_event" })).toBe("Un événement inconnu de Tevee est programmé sur l'écran.");
    expect(reconcileDriftText({ kind: "always_event_missing" })).toBe(
      "L'événement « toujours » de l'écran a disparu\u00a0: l'écran n'affiche plus sa liste.",
    );
    expect(reconcileDriftText({ kind: "campaign_event_missing", campaignName: "Soldes" })).toContain("La campagne «\u00a0Soldes\u00a0»");
    expect(reconcileDriftText({ kind: "express_event_missing", mediaName: "Happy hour" })).toContain(
      "La diffusion express «\u00a0Happy hour\u00a0»",
    );
    for (const kind of ["display_group_missing", "display_not_in_group", "playlist_missing", "layout_missing", "widget_extra"]) {
      expect(reconcileDriftText({ kind })).not.toBe(reconcileDriftText({ kind: "inconnu" }));
    }
    expect(reconcileDriftText({ kind: "inconnu" })).toBe("Un écart avec Xibo a été trouvé sur l'écran.");
    // Nom illisible (contrôle, trop long) : ignoré.
    expect(reconcileDriftText({ kind: "widget_missing", mediaName: "a\u0000b" })).toBe("Le média publié manque dans la playlist.");
  });
});
