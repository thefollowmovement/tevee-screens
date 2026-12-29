// T16c1 : textes des modules de l'équipe Tevee dans les deux langues — dates
// (heure de Paris, changements d'heure), suivi d'une préparation, résultat
// d'une revérification, phrase d'un écart, libellés d'alertes et du journal,
// accès d'un compte. Français par défaut et identique à avant.
import { describe, expect, it } from "vitest";
import { auditActionLabel } from "@/app/admin/journal/labels";
import { restaurantAccessLabel, restaurantAccessSentence } from "@/app/admin/clients/acces";
import type { Job } from "@/server/auth";
import { alertTypeLabel, ALERT_TYPE_LABELS, reconcileDriftText } from "@/server/alerts/types";
import { unassignedScreenName } from "@/server/auth";
import { adminDateTime, adminScreenName } from "./format";
import { prepareJobView, STEP_STATUS_LABELS } from "./prepare-status";
import { RECONCILE_XIBO_FAILED, reconcileCheckView } from "./reconcile-check";

const NBSP = " ";

describe("adminDateTime : heure de Paris, format de chaque langue, changements d'heure", () => {
  it("français d'avant inchangé ; anglais « Nov 26, 2026, 11:30 AM »", () => {
    const d = new Date("2026-11-26T10:30:05Z");
    expect(adminDateTime("fr", d)).toBe("26/11/2026 11:30");
    expect(adminDateTime("fr", d, { seconds: true })).toBe("26/11/2026 11:30:05");
    expect(adminDateTime("en", d)).toBe(`Nov 26, 2026, 11:30${NBSP}AM`);
    expect(adminDateTime("en", d, { seconds: true })).toBe(`Nov 26, 2026, 11:30:05${NBSP}AM`);
    expect(adminDateTime("en", new Date("invalid"), { seconds: true })).toBe("");
  });

  it("dernier dimanche d'octobre : 02:30 existe deux fois (instants différents, même heure affichée)", () => {
    const summer = new Date("2026-10-25T00:30:00Z");
    const winter = new Date("2026-10-25T01:30:00Z");
    for (const d of [summer, winter]) {
      expect(adminDateTime("fr", d)).toBe("25/10/2026 02:30");
      expect(adminDateTime("en", d)).toBe(`Oct 25, 2026, 2:30${NBSP}AM`);
    }
    expect(adminDateTime("en", new Date("2026-10-25T02:00:00Z"), { seconds: true })).toBe(
      `Oct 25, 2026, 3:00:00${NBSP}AM`,
    );
  });

  it("dernier dimanche de mars : 02:00 → 03:00 (l'heure sautée n'est jamais affichée)", () => {
    expect(adminDateTime("fr", new Date("2026-03-29T00:59:00Z"))).toBe("29/03/2026 01:59");
    expect(adminDateTime("fr", new Date("2026-03-29T01:00:00Z"))).toBe("29/03/2026 03:00");
    expect(adminDateTime("en", new Date("2026-03-29T01:00:00Z"))).toBe(`Mar 29, 2026, 3:00${NBSP}AM`);
    expect(adminDateTime("en", new Date("2026-03-29T11:15:30Z"), { seconds: true })).toBe(
      `Mar 29, 2026, 1:15:30${NBSP}PM`,
    );
  });
});

function job(overrides: Partial<Job>): Job {
  return {
    id: "tache-1",
    clientId: "client-a",
    type: "prepare_screen",
    payload: {},
    status: "pending",
    currentStep: null,
    steps: [],
    attempts: 0,
    error: null,
    resultUncertain: false,
    createdAt: new Date("2026-11-26T09:00:00Z"),
    updatedAt: new Date("2026-11-26T09:00:00Z"),
    finishedAt: null,
    runAfter: null,
    ...overrides,
  } as Job;
}

describe("prepareJobView : suivi d'une préparation dans chaque langue", () => {
  it("français par défaut : textes d'avant", () => {
    expect(STEP_STATUS_LABELS).toEqual({
      pending: "à faire",
      running: "en cours",
      succeeded: "fait",
      failed: "en échec",
      waiting: "en attente",
      skipped: "sautée",
    });
    const v = prepareJobView(job({ status: "running", currentStep: "playlist", steps: [{ key: "playlist", label: "Playlist dédiée", status: "running" }] }));
    expect(v.title).toBe("Préparation en cours");
    expect(v.message).toBe("Étape en cours\u00a0: Playlist dédiée.");
    expect(v.steps[0]).toMatchObject({ label: "Playlist dédiée", statusLabel: "en cours" });
    expect(prepareJobView(job({ status: "failed", error: "Remplacée par une nouvelle attribution de l'écran." })).message).toBe(
      "Cette demande a été remplacée par une plus récente.",
    );
    expect(prepareJobView(job({ status: "waiting", error: "Écran hors ligne." })).message).toBe("Écran hors ligne.");
  });

  it("anglais : titres, messages, étapes relues par leur clé, erreurs du worker renvoyées au détail technique", () => {
    const running = prepareJobView(
      job({
        status: "running",
        currentStep: "layout",
        steps: [
          { key: "folder", label: "Dossier du client dans Xibo", status: "succeeded" },
          { key: "layout", label: "Mise en page plein écran publiée", status: "running" },
          { key: "inconnue", label: "Étape inconnue", status: "pending" },
        ],
      }),
      "en",
    );
    expect(running.title).toBe("Setup in progress");
    expect(running.message).toBe("Current step: Full-screen layout published.");
    expect(running.steps.map((s) => `${s.label} — ${s.statusLabel}`)).toEqual([
      "Client folder in Xibo — done",
      "Full-screen layout published — in progress",
      "inconnue — to do",
    ]);
    const retrying = prepareJobView(
      job({ status: "pending", attempts: 1, error: "Xibo injoignable.", runAfter: new Date("2026-10-25T01:30:00Z") }),
      "en",
    );
    expect(retrying.state).toBe("retrying");
    expect(retrying.message).toBe(`An attempt didn't succeed: next attempt planned for Oct 25, 2026, 2:30${NBSP}AM (winter time, Paris time).`);
    expect(prepareJobView(job({ status: "pending" }), "en").message).toBe("Waiting: the task will start in a few moments.");
    const waiting = prepareJobView(job({ status: "waiting", error: "Écran hors ligne." }), "en");
    expect(waiting.title).toBe("Setup waiting");
    expect(waiting.message).toBe("See the technical details below.");
    expect(waiting.technical.error).toBe("Écran hors ligne.");
    const release = job({
      clientId: null,
      status: "succeeded",
      finishedAt: new Date("2026-11-26T09:05:00Z"),
      steps: [
        { key: "playlist", label: "Playlist de l'écran\u00a0: aucune dans Xibo, rien à vider", status: "skipped" },
        { key: "schedule", label: "Événements de l'ancien client retirés", status: "succeeded" },
      ],
    });
    const released = prepareJobView(release, "en");
    expect(released.title).toBe("Screen removed and cleaned up");
    expect(released.message).toBe("The previous client's content was removed from the screen.");
    expect(released.steps.map((s) => s.label)).toEqual([
      "Screen playlist: none in Xibo, nothing to clear",
      "Previous client's events removed",
    ]);
    expect(released.technical.finishedAt).toBe(`Nov 26, 2026, 10:05${NBSP}AM`);
    expect(prepareJobView(job({ status: "succeeded" }), "en")).toMatchObject({
      title: "Screen ready",
      message: "Everything is in place: the client can manage what plays on this screen.",
    });
    expect(prepareJobView(job({ status: "failed", error: "Remplacée par une nouvelle attribution de l'écran." }), "en")).toMatchObject({
      title: "Setup failed",
      message: "This request was replaced by a more recent one.",
    });
    expect(prepareJobView(job({ status: "failed" }), "en").message).toBe("Unknown reason.");
    expect(prepareJobView(job({ clientId: null, status: "failed", error: "x" }), "en").title).toBe("Removal failed");
  });
});

describe("reconcileCheckView : résultat d'une revérification dans chaque langue", () => {
  const NOW = new Date("2026-11-26T10:30:00Z");
  const done = (result: unknown, finishedAt = new Date("2026-11-26T09:32:00Z")) =>
    job({ type: "reconcile", status: "succeeded", payload: { result }, finishedAt, updatedAt: finishedAt });

  it("français d'avant inchangé", () => {
    expect(RECONCILE_XIBO_FAILED).toBe("Vérification impossible\u00a0: Xibo n'a pas répondu, réessayez dans quelques minutes.");
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 2 }), NOW, "fr", { showCampaigns: true }).text).toBe("Revérifié à 10:32\u00a0: 2 écarts toujours présents.");
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 1, partial: true }), NOW, "fr", { showCampaigns: true }).text).toBe(
      "Revérifié à 10:32\u00a0: vérification partielle, une partie de l'écran n'a pas pu être comparée (dernière publication ou mise à jour d'une campagne en échec, ou élément manquant). 1 écart toujours présent.",
    );
    expect(reconcileCheckView(done({ outcome: "checked", drifts: 0 }, new Date("2026-11-25T20:00:00Z")), NOW, "fr", { showCampaigns: true }).text).toBe(
      "Revérifié hier à 21:00\u00a0: aucun écart.",
    );
    expect(reconcileCheckView(done(null, new Date("2026-11-18T13:32:00Z")), NOW, "fr", { showCampaigns: true }).text).toBe(
      "Vérification terminée le 18 nov. à 14:32.",
    );
    expect(reconcileCheckView(job({ status: "failed", error: "Vérification impossible : écran absent." }), NOW, "fr", { showCampaigns: true }).text).toBe(
      "Vérification impossible\u00a0: écran absent.",
    );
  });

  it("anglais : à, hier, le …, partielle, reportée, pas faite, échec (jamais la raison française)", () => {
    const en = (j: Job) => reconcileCheckView(j, NOW, "en", { showCampaigns: true }).text;
    expect(en(job({ status: "pending" }))).toBe("Check requested…");
    expect(en(job({ status: "running" }))).toBe("Check in progress…");
    expect(en(job({ status: "failed", error: RECONCILE_XIBO_FAILED }))).toBe(
      "Check failed: Xibo didn't respond, try again in a few minutes.",
    );
    expect(en(job({ status: "failed", error: "Vérification impossible : écran absent." }))).toBe(
      "Check failed: try again in a few minutes.",
    );
    expect(en(done({ outcome: "busy" }))).toBe("Check postponed: a publish or an update is in progress on this screen.");
    expect(en(done({ outcome: "not_ready" }))).toBe(
      "Check not done: the screen isn't ready in Xibo or is no longer assigned to this client.",
    );
    expect(en(done({ outcome: "checked", drifts: 0 }))).toBe(`Checked again at 10:32${NBSP}AM: no differences.`);
    expect(en(done({ outcome: "checked", drifts: 1 }))).toBe(`Checked again at 10:32${NBSP}AM: 1 difference still there.`);
    expect(en(done({ outcome: "checked", drifts: 1234 }))).toBe(
      `Checked again at 10:32${NBSP}AM: 1,234 differences still there.`,
    );
    expect(en(done({ outcome: "checked", drifts: 0, partial: true }))).toBe(
      `Checked again at 10:32${NBSP}AM: partial check, part of the screen couldn't be compared (last publish or campaign update failed, or an item is missing). No differences on the compared part.`,
    );
    expect(en(done({ outcome: "checked", drifts: 0 }, new Date("2026-11-25T20:00:00Z")))).toBe(
      `Checked again yesterday at 9:00${NBSP}PM: no differences.`,
    );
    expect(en(done(null, new Date("2026-11-18T13:32:00Z")))).toBe(`Check finished on Nov 18 at 2:32${NBSP}PM.`);
  });
});

describe("écarts, alertes, journal, accès : libellés dans chaque langue", () => {
  it("phrase d'un écart : chaque sorte, noms entre guillemets anglais, valeur inconnue → phrase générique", () => {
    const kinds: [Record<string, unknown>, string, string][] = [
      [{ kind: "display_group_missing" }, "Le groupe d'écrans dédié a disparu de Xibo\u00a0: l'écran ne reçoit plus son planning.", "The dedicated display group is gone from Xibo: the screen no longer gets its schedule."],
      [{ kind: "playlist_missing" }, "La playlist de l'écran a disparu de Xibo.", "The screen's playlist is gone from Xibo."],
      [{ kind: "widget_missing", mediaName: "Promo", missing: 1, expectedCount: 3 }, "Le média «\u00a0Promo\u00a0» publié manque dans la playlist (1 sur 3).", "The published file “Promo” is missing from the playlist (1 of 3)."],
      [{ kind: "widget_missing" }, "Le média publié manque dans la playlist.", "The published file is missing from the playlist."],
      [{ kind: "campaign_event_missing", campaignName: "Soldes" }, "La campagne «\u00a0Soldes\u00a0» est active mais son passage sur l'écran manque dans le planning.", "The campaign “Soldes” is active but its slot on the screen is missing from the schedule."],
      [{ kind: "express_event_missing", mediaName: "Flash" }, "La diffusion express «\u00a0Flash\u00a0» est en cours mais manque dans le planning de l'écran.", "The express broadcast “Flash” is live but missing from the screen's schedule."],
      [{ kind: "orphan_event" }, "Un événement inconnu de Tevee est programmé sur l'écran.", "An event unknown to Tevee is scheduled on the screen."],
      [{ kind: "???" }, "Un écart avec Xibo a été trouvé sur l'écran.", "A difference with Xibo was found on the screen."],
    ];
    for (const [details, french, english] of kinds) {
      expect(reconcileDriftText(details)).toBe(french);
      expect(reconcileDriftText(details, "en")).toBe(english);
    }
  });

  it("types d'alertes : français par défaut (e-mails à l'équipe Tevee), anglais sur demande", () => {
    expect(ALERT_TYPE_LABELS.screen_offline).toBe("Écran hors ligne");
    expect(alertTypeLabel("screen_missing")).toBe("Écran introuvable dans Xibo");
    expect(alertTypeLabel("screen_missing", "en")).toBe("Screen not found in Xibo");
    expect(alertTypeLabel("job_internal_error", "en")).toBe("Internal task error");
    expect(alertTypeLabel("bizarre")).toBe("Autre alerte");
    expect(alertTypeLabel("bizarre", "en")).toBe("Other alert");
    // Clé d'objet héritée (« toString ») : jamais un libellé.
    expect(alertTypeLabel("toString", "en")).toBe("Other alert");
  });

  it("journal : libellé de chaque action, code inconnu gardé tel quel", () => {
    expect(auditActionLabel("space.open")).toBe("Ouverture de l'espace d'un client");
    expect(auditActionLabel("space.open", "en")).toBe("Opened a client's space");
    expect(auditActionLabel("restaurant.open_all_day", "en")).toBe("Restaurant “Open 24/7” changed");
    // T151a : changement d'adresse e-mail d'un compte.
    expect(auditActionLabel("user.email_change")).toBe("Adresse e-mail changée");
    expect(auditActionLabel("user.email_change", "en")).toBe("Email address changed");
    expect(auditActionLabel("x.inconnue", "en")).toBe("x.inconnue");
    expect(auditActionLabel("constructor", "en")).toBe("constructor");
  });

  it("accès d'un compte : étiquette et phrase", () => {
    const names = new Map([
      ["b", "Bastille"],
      ["m", "Montmartre"],
    ]);
    expect(restaurantAccessLabel(false, [], names)).toBe("Tous les restaurants");
    expect(restaurantAccessLabel(true, ["m", "b"], names, { locale: "en" })).toBe("Limited to: Bastille, Montmartre");
    expect(restaurantAccessLabel(true, [], names, { locale: "en" })).toBe("Limited to: no restaurants");
    expect(restaurantAccessLabel(true, [], names, { locale: "en", singleRestaurant: true })).toBe("Limited access: no screens");
    expect(restaurantAccessSentence(true, ["b"], names)).toBe("limité à Bastille");
    expect(restaurantAccessSentence(true, ["b"], names, { locale: "en" })).toBe("limited to Bastille");
    expect(restaurantAccessSentence(false, [], names, { locale: "en" })).toBe("all restaurants");
  });
});

describe("tour 2 : nom neutre d'un écran retiré, étapes illisibles", () => {
  it("nom neutre enregistré en français, traduit à l'affichage seulement s'il est exactement celui de l'application", () => {
    expect(unassignedScreenName(3)).toBe("Écran non attribué n° 3");
    const released = { name: unassignedScreenName(3), clientId: null, xiboDisplayId: 3 };
    expect(adminScreenName("en", released)).toBe("Unassigned screen #3");
    expect(adminScreenName("fr", released)).toBe("Écran non attribué n° 3");
    // Nom saisi par une personne, autre numéro, ou écran attribué : jamais traduit.
    expect(adminScreenName("en", { name: "Hall 7", clientId: null, xiboDisplayId: 7 })).toBe("Hall 7");
    expect(adminScreenName("en", { name: unassignedScreenName(4), clientId: null, xiboDisplayId: 3 })).toBe(
      "Écran non attribué n° 4",
    );
    expect(adminScreenName("en", { ...released, clientId: "client-a" })).toBe("Écran non attribué n° 3");
  });

  it("étape au statut hérité d'Object (« toString ») : ignorée, la page ne plante pas", () => {
    const v = prepareJobView(
      job({
        status: "running",
        steps: [
          { key: "folder", label: "Dossier du client dans Xibo", status: "toString" },
          { key: "playlist", label: "Playlist dédiée", status: "running" },
        ] as unknown as Job["steps"],
      }),
      "en",
    );
    expect(v.steps.map((s) => s.key)).toEqual(["playlist"]);
    expect(v.message).toBe("Current step: Dedicated playlist.");
  });
});
