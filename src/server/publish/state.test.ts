import { describe, expect, it } from "vitest";
import { countPendingChanges, publicationState, toPublishedItem } from "./state";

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
