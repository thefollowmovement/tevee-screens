// T13b — QA : cas limites de la page « Écarts avec Xibo » (fonctions pures).
// Plusieurs écrans et clients mêlés (ordre, groupement), alertes anciennes
// sans nom de média, détails forgés, minuit et changements d'heure (29 mars,
// 25 octobre 2026), résultats de revérification forgés. Horloge figée.
import { describe, expect, it } from "vitest";
import { reconcileDriftText } from "@/server/alerts/types";
import type { Alert, Job } from "@/server/auth";
import { buildDriftGroups, type DriftsInput } from "./drifts";
import { reconcileCheckView } from "./reconcile-check";

const HOUR = 3_600_000;
let seq = 0;

function alert(over: Partial<Alert> & { screenId: unknown; kind?: unknown; at: Date }): Alert {
  const { screenId, kind = "orphan_event", at, ...rest } = over;
  seq++;
  return {
    id: `al-${String(seq).padStart(3, "0")}`,
    clientId: "cA",
    type: "reconcile_drift",
    message: "Écran : détail technique",
    level: "warning",
    adminOnly: true,
    targetType: "reconcile",
    targetId: `${String(screenId)}:${String(kind)}:${seq}`,
    details: { screenId, kind, key: String(kind), scope: "widgets" },
    resolved: false,
    resolvedAt: null,
    createdAt: at,
    ...rest,
  } as Alert;
}

function job(over: Partial<Job> & { screenId: unknown }): Job {
  const { screenId, ...rest } = over;
  const created = rest.createdAt ?? new Date("2026-11-27T13:00:00Z");
  return {
    id: `job-${String(screenId)}`,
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
    { id: "s5", name: "Bar", clientId: "cC", restaurantId: "rC" },
    { id: "s6", name: "Entrée", clientId: "cC", restaurantId: "rC" },
  ],
  clients: [
    { id: "cA", name: "Le Comptoir" },
    { id: "cB", name: "Boulangerie Martin" },
    { id: "cC", name: "Chez Paul" },
  ],
  restaurants: [
    { id: "rA1", clientId: "cA", name: "Bastille" },
    { id: "rA2", clientId: "cA", name: "Opéra" },
    { id: "rB", clientId: "cB", name: "Boulangerie Martin" },
    { id: "rC", clientId: "cC", name: "Chez Paul" },
  ],
};

const now = new Date("2026-11-27T13:32:00Z");
const ago = (h: number) => new Date(now.getTime() - h * HOUR);

describe("QA T13b — plusieurs écrans et clients mêlés", () => {
  it("critiques (du plus ancien au plus récent), puis avertissements (idem), puis revérifiés sans écart ; un groupe par écran", () => {
    const alerts = [
      // Entrées volontairement dans le désordre.
      alert({ screenId: "s5", clientId: "cC", at: ago(1) }),
      alert({ screenId: "s3", clientId: "cB", kind: "playlist_missing", level: "critical", at: ago(2) }),
      alert({ screenId: "s1", clientId: "cA", at: ago(30) }),
      alert({ screenId: "s4", clientId: "cB", kind: "layout_missing", level: "critical", at: ago(3) }),
      alert({ screenId: "s3", clientId: "cB", at: ago(50) }), // l'avertissement ancien rend s3 « plus ancien »
      alert({ screenId: "s2", clientId: "cA", at: ago(10) }),
      alert({ screenId: "s1", clientId: "cA", kind: "widget_extra", at: ago(5) }),
    ];
    const checks = [job({ screenId: "s6", clientId: "cC", status: "succeeded", payload: { screenId: "s6", result: { outcome: "checked", drifts: 0 } }, finishedAt: ago(1), createdAt: ago(1) })];
    const groups = buildDriftGroups({ ...base, alerts, checks }, now);
    expect(groups.map((g) => g.screenId)).toEqual(["s3", "s4", "s1", "s2", "s5", "s6"]);
    expect(groups.map((g) => g.hasCritical)).toEqual([true, true, false, false, false, false]);
    expect(groups.map((g) => g.clientName)).toEqual([
      "Boulangerie Martin",
      "Boulangerie Martin",
      "Le Comptoir",
      "Le Comptoir",
      "Chez Paul",
      "Chez Paul",
    ]);
    // Restaurant seulement pour le client qui en a plusieurs.
    expect(groups.map((g) => g.restaurantName)).toEqual([null, null, "Bastille", "Opéra", null, null]);
    // Dans une carte : le critique d'abord, puis par ancienneté.
    expect(groups[0]!.drifts.map((d) => d.levelLabel)).toEqual(["Critique", "Avertissement"]);
    expect(groups[2]!.drifts.map((d) => d.since)).toEqual(["1 jour", "5 h"]);
    expect(groups.reduce((n, g) => n + g.drifts.length, 0)).toBe(7);
    expect(groups[5]!.drifts).toEqual([]);
    expect(groups[5]!.check?.state).toBe("clean");
  });

  it("même ancienneté : ordre stable par nom d'écran (français)", () => {
    const at = ago(2);
    const alerts = [
      alert({ screenId: "s6", clientId: "cC", at }), // « Entrée »
      alert({ screenId: "s5", clientId: "cC", at }), // « Bar »
    ];
    const groups = buildDriftGroups({ ...base, alerts, checks: [] }, now);
    expect(groups.map((g) => g.screenName)).toEqual(["Bar", "Entrée"]);
  });

  it("alertes résolues, autres types, screenId absent ou forgé : ignorées sans erreur", () => {
    const alerts = [
      alert({ screenId: "s1", at: ago(1), resolved: true, resolvedAt: ago(0.5) }),
      alert({ screenId: "s1", at: ago(1), type: "screen_offline" }),
      alert({ screenId: undefined, at: ago(1) }),
      alert({ screenId: 42, at: ago(1) }),
      alert({ screenId: { id: "s1" }, at: ago(1) }),
      alert({ screenId: "s1\u0007", at: ago(1) }),
      alert({ screenId: "x".repeat(500), at: ago(1) }),
    ];
    expect(buildDriftGroups({ ...base, alerts, checks: [] }, now)).toEqual([]);
  });

  it("tâches de revérification forgées (screenId illisible) : aucune carte inventée", () => {
    const checks = [
      job({ screenId: 42 }),
      job({ screenId: undefined }),
      job({ screenId: "" }),
      job({ screenId: "s1\u0007" }),
    ];
    expect(buildDriftGroups({ ...base, alerts: [], checks }, now)).toEqual([]);
  });

  it("deux écarts du même écran rattachés à deux clients (écran réattribué) : une seule carte", () => {
    const alerts = [
      alert({ screenId: "s1", clientId: "cB", at: ago(4) }), // ancien client, pas encore fermée
      alert({ screenId: "s1", clientId: "cA", kind: "layout_missing", level: "critical", at: ago(1) }),
    ];
    const groups = buildDriftGroups({ ...base, alerts, checks: [] }, now);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.drifts).toHaveLength(2);
    expect(groups[0]!.href).toBe("/admin/ecrans/s1");
  });

  it("identifiant d'écran à caractères spéciaux : lien encodé", () => {
    const screens = [...base.screens, { id: "s/../7?x=1#y", name: "Écran", clientId: "cA", restaurantId: "rA1" }];
    const groups = buildDriftGroups({ ...base, screens, alerts: [alert({ screenId: "s/../7?x=1#y", at: ago(1) })], checks: [] }, now);
    expect(groups[0]!.href).toBe(`/admin/ecrans/${encodeURIComponent("s/../7?x=1#y")}`);
    expect(groups[0]!.href).not.toMatch(/\/\.\.\/|\?x=/);
  });
});

describe("QA T13b — alertes créées avant T13b et détails forgés", () => {
  it("sans nom de média / campagne : phrase correcte, sans guillemets vides ni double espace", () => {
    const texts = [
      reconcileDriftText({ kind: "widget_missing" }),
      reconcileDriftText({ kind: "widget_missing", missing: 2 }),
      reconcileDriftText({ kind: "campaign_event_missing", campaignId: "c1" }),
      reconcileDriftText({ kind: "express_event_missing", broadcastId: "b1", eventId: 7 }),
    ];
    expect(texts).toEqual([
      "Le média publié manque dans la playlist.",
      "Le média publié manque dans la playlist.",
      "La campagne est active mais son passage sur l'écran manque dans le planning.",
      "La diffusion express est en cours mais manque dans le planning de l'écran.",
    ]);
    for (const t of texts) {
      expect(t).not.toMatch(/ {2}|« »|«\s*»|undefined|null/);
    }
  });

  it("noms illisibles (non texte, vides, trop longs, multi-lignes) : ignorés", () => {
    for (const mediaName of [42, "", "   ", "a".repeat(201), "ligne1\nligne2", { toString: () => "x" }, ["a"]]) {
      expect(reconcileDriftText({ kind: "widget_missing", mediaName })).toBe("Le média publié manque dans la playlist.");
    }
  });

  it("nom avec HTML ou guillemets : repris tel quel en texte (l'échappement est fait au rendu)", () => {
    expect(reconcileDriftText({ kind: "widget_missing", mediaName: "<script>alert(1)</script>.jpg" })).toBe(
      "Le média «\u00a0<script>alert(1)</script>.jpg\u00a0» publié manque dans la playlist.",
    );
    expect(reconcileDriftText({ kind: "campaign_event_missing", campaignName: "Soldes « été » & co" })).toBe(
      "La campagne «\u00a0Soldes « été » & co\u00a0» est active mais son passage sur l'écran manque dans le planning.",
    );
  });

  it("compte partiel incohérent ou forgé : pas de « (x sur y) » absurde", () => {
    expect(reconcileDriftText({ kind: "widget_missing", mediaName: "A.jpg", missing: 2, expectedCount: 3 })).toBe(
      "Le média «\u00a0A.jpg\u00a0» publié manque dans la playlist (2 sur 3).",
    );
    expect(reconcileDriftText({ kind: "widget_missing", mediaName: "A.jpg", missing: "2", expectedCount: "3" })).toBe(
      "Le média «\u00a0A.jpg\u00a0» publié manque dans la playlist.",
    );
    expect(reconcileDriftText({ kind: "widget_missing", mediaName: "A.jpg", missing: 1, expectedCount: 1 })).toBe(
      "Le média «\u00a0A.jpg\u00a0» publié manque dans la playlist.",
    );
  });

  it("type d'écart inconnu, absent ou forgé : phrase générique", () => {
    for (const kind of [undefined, null, "", "toString", "__proto__", { a: 1 }, 3]) {
      expect(reconcileDriftText({ kind })).toBe("Un écart avec Xibo a été trouvé sur l'écran.");
    }
  });
});

describe("QA T13b — « depuis » : minuit et changements d'heure (Europe/Paris)", () => {
  const one = (at: Date, nowAt: Date) =>
    buildDriftGroups({ ...base, alerts: [alert({ screenId: "s1", at })], checks: [] }, nowAt)[0]!.drifts[0]!;

  it("ouverte à 23:59, vue à 00:01 le lendemain", () => {
    const d = one(new Date("2026-11-26T22:59:00Z"), new Date("2026-11-26T23:01:00Z"));
    expect(d.openedAt).toBe("26/11/2026 23:59");
    expect(d.since).toBe("2 min");
  });

  it("29 mars 2026 : ouverte à 01:30, vue à 03:30 (heure de Paris) → 1 h réelle", () => {
    const d = one(new Date("2026-03-29T00:30:00Z"), new Date("2026-03-29T01:30:00Z"));
    expect(d.openedAt).toBe("29/03/2026 01:30");
    expect(d.since).toBe("1 h");
  });

  it("29 mars 2026 : veille 23:00 → lendemain 23:00 = 23 h réelles (pas « 1 jour »)", () => {
    const d = one(new Date("2026-03-28T22:00:00Z"), new Date("2026-03-29T21:00:00Z"));
    expect(d.openedAt).toBe("28/03/2026 23:00");
    expect(d.since).toBe("23 h");
  });

  it("25 octobre 2026 : 02:30 (été) → 02:30 (hiver) = 1 h", () => {
    const d = one(new Date("2026-10-25T00:30:00Z"), new Date("2026-10-25T01:30:00Z"));
    expect(d.openedAt).toBe("25/10/2026 02:30");
    expect(d.since).toBe("1 h");
  });

  it("25 octobre 2026 : 24 h d'horloge font 25 h réelles → « 1 jour »", () => {
    const d = one(new Date("2026-10-24T22:00:00Z"), new Date("2026-10-25T23:00:00Z"));
    expect(d.openedAt).toBe("25/10/2026 00:00");
    expect(d.since).toBe("1 jour");
  });

  it("horloge en retard (alerte « dans le futur ») : pas de durée négative", () => {
    const d = one(new Date(now.getTime() + 10 * 60_000), now);
    expect(d.since).toBe("moins d'une minute");
  });
});

describe("QA T13b — résultat de revérification jamais annoncé avant la fin", () => {
  it.each(["pending", "running", "waiting"] as const)("tâche %s avec un résultat déjà présent dans le payload : « demandée/en cours »", (status) => {
    const v = reconcileCheckView(
      job({ screenId: "s1", status, payload: { screenId: "s1", result: { outcome: "checked", drifts: 0 } } }),
      now,
      "fr",
      { showCampaigns: true },
    );
    expect(v.active).toBe(true);
    expect(v.text).not.toMatch(/Revérifié|aucun écart|reportée|non faite/);
  });

  it("résultat forgé (nombre négatif, décimal, texte) : « terminée » sans nombre inventé", () => {
    for (const result of [
      { outcome: "checked", drifts: -1 },
      { outcome: "checked", drifts: 1.5 },
      { outcome: "checked", drifts: "3" },
      { outcome: "checked" },
      { outcome: "autre" },
      "checked",
    ]) {
      const v = reconcileCheckView(
        job({ screenId: "s1", status: "succeeded", payload: { screenId: "s1", result }, finishedAt: ago(1) }),
        now,
        "fr",
        { showCampaigns: true },
      );
      expect(v.state).toBe("done");
      // Fin à 12:32 UTC = 13:32 à Paris.
      expect(v.text).toBe("Vérification terminée à 13:32.");
    }
  });
});
