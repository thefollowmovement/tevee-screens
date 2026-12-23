import { describe, expect, it } from "vitest";
import { translate, translateRef } from "@/i18n";
import { JOB_REPLACED_BY_ASSIGNMENT } from "@/server/auth/job-replaced";
import {
  countPendingChanges,
  PUBLISH_CLIENT_INACTIVE,
  PUBLISH_MEDIA_DELETING,
  PUBLISH_MEDIA_NOT_READY,
  publicationState,
  readableRefusal,
  SCREEN_NOT_READY,
  toPublishedItem,
} from "./state";

const item = (id: string, extra: Partial<{ durationSeconds: number | null; fromAt: Date | null; toAt: Date | null }> = {}) => ({
  id,
  mediaId: `m-${id}`,
  durationSeconds: null,
  fromAt: null,
  toAt: null,
  ...extra,
});

describe("countPendingChanges", () => {
  it("rien de publié : chaque élément compte", () => {
    expect(countPendingChanges([item("a"), item("b")], null)).toBe(2);
    expect(countPendingChanges([], null)).toBe(0);
  });

  it("ajout, retrait, durée, période et ordre", () => {
    const published = [item("a"), item("b"), item("c")].map(toPublishedItem);
    expect(countPendingChanges([item("a"), item("b"), item("c")], published)).toBe(0);
    expect(countPendingChanges([item("a"), item("b")], published)).toBe(1);
    expect(countPendingChanges([item("a"), item("b"), item("c"), item("d")], published)).toBe(1);
    expect(countPendingChanges([item("a", { durationSeconds: 5 }), item("b"), item("c")], published)).toBe(1);
    expect(countPendingChanges([item("a", { toAt: new Date("2026-10-25T02:30:00Z") }), item("b"), item("c")], published)).toBe(1);
    expect(countPendingChanges([item("c"), item("a"), item("b")], published)).toBe(1);
    // Retrait + nouvel ordre des restants + modification.
    expect(countPendingChanges([item("c", { durationSeconds: 8 }), item("a")], published)).toBe(3);
  });
});

describe("publicationState", () => {
  const base = { id: "j", createdAt: new Date(), finishedAt: null };
  it("jamais publié", () => {
    expect(publicationState(undefined)).toMatchObject({ status: "none", canRetry: false });
  });
  it("en attente (hors ligne), en échec, réussi", () => {
    expect(
      publicationState({
        ...base,
        status: "waiting",
        steps: [
          { key: "sent", label: "", status: "succeeded" },
          { key: "downloaded", label: "", status: "waiting" },
        ],
      }),
    ).toMatchObject({ status: "waiting", steps: [{ state: "done" }, { state: "waiting" }, { state: "todo" }] });
    const failed = publicationState({ ...base, status: "failed", steps: [] });
    expect(failed).toMatchObject({ status: "failed", canRetry: true });
    expect(failed.message).toMatch(/pas pu être envoyé/);
    expect(publicationState({ ...base, status: "succeeded", steps: [] }).steps.every((s) => s.state === "done")).toBe(true);
  });
  it("en pause pour une autre raison que l'écran hors ligne : « Publication en cours… », jamais « hors ligne »", () => {
    const pausedSteps: { key: string; label: string; status: "succeeded" | "running" }[][] = [
      [],
      [
        { key: "sent", label: "", status: "succeeded" },
        { key: "downloaded", label: "", status: "succeeded" },
        { key: "confirmed", label: "", status: "running" },
      ],
      [{ key: "sent", label: "", status: "running" }],
    ];
    for (const steps of pausedSteps) {
      const state = publicationState({ ...base, status: "waiting", steps });
      expect(state).toMatchObject({ status: "in_progress", message: "Publication en cours…", canRetry: false });
      expect(state.message).not.toMatch(/hors ligne/);
    }
    const offline = publicationState({
      ...base,
      status: "waiting",
      steps: [
        { key: "sent", label: "", status: "succeeded" },
        { key: "downloaded", label: "", status: "waiting" },
      ],
    });
    expect(offline.message).toMatch(/hors ligne/);
  });
});

describe("T08c : étapes et raison d'un refus", () => {
  const base = { id: "j", createdAt: new Date(), finishedAt: null };
  const steps = (a: "succeeded" | "failed" | "pending", b2: "succeeded" | "failed" | "pending", c: "succeeded" | "failed" | "pending") => [
    { key: "sent", label: "Envoyée au serveur", status: a },
    { key: "downloaded", label: "Téléchargée par l'écran", status: b2 },
    { key: "confirmed", label: "Affichage confirmé par capture", status: c },
  ];

  it("tâche « à faire » : aucune étape cochée ni en échec, même si l'essai précédent en avait", () => {
    for (const previous of [steps("succeeded", "succeeded", "succeeded"), steps("succeeded", "failed", "pending")]) {
      const state = publicationState({ ...base, status: "pending", steps: previous });
      expect(state.steps.map((s) => s.state)).toEqual(["todo", "todo", "todo"]);
      expect(state.status).toBe("in_progress");
    }
  });

  it("« démarrée » seulement si le worker l'a déjà prise (critère du texte d'« Annuler »)", () => {
    expect(publicationState({ ...base, status: "pending", steps: [], startedAt: null }).started).toBe(false);
    expect(publicationState({ ...base, status: "pending", steps: [] }).started).toBe(false);
    expect(publicationState({ ...base, status: "pending", steps: [], startedAt: new Date() }).started).toBe(true);
    expect(publicationState({ ...base, status: "running", steps: [], startedAt: new Date() }).started).toBe(true);
    expect(publicationState({ ...base, status: "running", steps: [] }).started).toBe(true);
    expect(publicationState({ ...base, status: "waiting", steps: [] }).started).toBe(true);
    expect(publicationState(null).started).toBe(false);
  });

  it("refus métier connu du worker : affiché tel quel ; toute autre erreur : message générique", () => {
    const failed = (error: string | null) => publicationState({ ...base, status: "failed", steps: steps("failed", "pending", "pending"), error });
    expect(failed(PUBLISH_MEDIA_DELETING("Menu")).message).toBe(
      "Le média « Menu » est en cours de suppression\u00a0: retirez-le de la liste puis publiez à nouveau.",
    );
    expect(failed(PUBLISH_MEDIA_NOT_READY("Menu")).message).toBe(PUBLISH_MEDIA_NOT_READY("Menu"));
    expect(failed(SCREEN_NOT_READY).message).toBe(SCREEN_NOT_READY);
    for (const technical of [null, "Xibo a répondu 500", "Erreur interne ; nouvel essai prévu.", "Erreur interne\u00a0; nouvel essai prévu.", "Le média «  » est en cours"]) {
      expect(failed(technical).message).toContain("n'a pas pu être envoyé");
    }
    expect(readableRefusal(PUBLISH_MEDIA_DELETING(""))).toBeNull();
  });

  // T59 : arrêts sans alerte (client désactivé, écran préparé de nouveau), à chaque étape.
  it.each([PUBLISH_CLIENT_INACTIVE, JOB_REPLACED_BY_ASSIGNMENT])("« %s » : jamais « l'équipe Tevee est prévenue », ni le texte brut", (error) => {
    for (const s of [
      [],
      steps("failed", "pending", "pending"),
      steps("succeeded", "failed", "pending"),
      steps("succeeded", "succeeded", "failed"),
    ]) {
      const stopped = publicationState({ ...base, status: "failed", steps: s, error });
      expect(stopped.canRetry).toBe(true);
      expect(stopped.message).toBe("La publication a été interrompue par une intervention de l'équipe Tevee. Vous pouvez réessayer avec « Publier sur l'écran ».");
      expect(translateRef("en", stopped.messageRef)).toBe(
        "Publishing was interrupted by a change the Tevee team made. You can try again with “Publish to screen”.",
      );
      // Le même échec pour une autre raison a ouvert une alerte : il le dit.
      const alerted = publicationState({ ...base, status: "failed", steps: s, error: "Xibo a répondu 500" }, true);
      expect(alerted.message).toContain("l'équipe Tevee est prévenue");
      expect(translateRef("en", alerted.messageRef)).toContain("the Tevee team has been notified");
      // T75b : sans savoir si l'e-mail est parti, rien n'est promis.
      expect(publicationState({ ...base, status: "failed", steps: s, error: "Xibo a répondu 500" }).message).not.toContain("prévenue");
    }
  });

  // T61 : pas de bouton « Réessayer » sur la page de l'écran, la phrase nomme le bouton qui existe.
  it.each(["publication.failed.sent", "publication.failed.downloaded", "publication.failed.confirmed", "publication.interrupted"] as const)(
    "%s : renvoie au bouton « Publier sur l'écran »",
    (key) => {
      expect(translate("fr", key)).toContain(`Vous pouvez réessayer avec « ${translate("fr", "editor.publish")} »`);
      expect(translate("en", key)).toContain(`You can try again with “${translate("en", "editor.publish")}”`);
    },
  );
});
