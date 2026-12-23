// T100a : suivi d'une préparation (pages de l'équipe Tevee). Les libellés des
// étapes « sautées » sont écrits en français par le worker, et reconnus pour
// être traduits en anglais. Une tâche déjà en base (espace ordinaire avant
// « : ») et une tâche écrite après T100b (espace insécable) donnent la même
// traduction ; en français, le libellé est montré tel qu'il a été écrit.
import { describe, expect, it } from "vitest";
import { translateAdmin, type AdminKey } from "@/i18n/admin";
import type { Job } from "@/server/auth";
import type { JobStep } from "@/server/db/schema";
import { spaceVariants } from "@/test-utils/espaces";
import { prepareJobView, SUSPEND_WORKER_LABELS } from "./prepare-status";

const SKIPPED: readonly { key: AdminKey; stepKey: string; kind: "prepare" | "release" | "suspend" }[] = [
  { key: "admin.prepare.skipped.collectOffline", stepKey: "collect", kind: "prepare" },
  { key: "admin.prepare.skipped.noPlaylist", stepKey: "playlist", kind: "release" },
  { key: "admin.prepare.skipped.noGroup", stepKey: "schedule", kind: "release" },
  { key: "admin.prepare.skipped.nothingToSync", stepKey: "collect", kind: "release" },
  { key: "admin.prepare.skipped.notConcerned", stepKey: "unschedule", kind: "suspend" },
  { key: "admin.prepare.skipped.notPrepared", stepKey: "unschedule", kind: "suspend" },
];

function job(kind: "prepare" | "release" | "suspend", steps: JobStep[]): Job {
  return {
    id: "tache-t100a",
    clientId: kind === "release" ? null : "client-a",
    type: "prepare_screen",
    payload: { screenId: "ecran-1" },
    status: "succeeded",
    currentStep: null,
    steps,
    attempts: 1,
    error: null,
    createdByRole: "admin",
    requestedByUserId: null,
    runAfter: null,
    resultUncertain: false,
    createdAt: new Date("2026-10-25T00:30:00Z"),
    updatedAt: new Date("2026-10-25T01:30:00Z"),
    startedAt: null,
    finishedAt: new Date("2026-10-25T01:30:00Z"),
  } as Job;
}

describe("étape « sautée » : même traduction quelle que soit l'espace avant « : »", () => {
  for (const { key, stepKey, kind } of SKIPPED) {
    it(key, () => {
      const variants = spaceVariants(translateAdmin("fr", key));
      for (const label of variants.all) {
        const steps: JobStep[] = [{ key: stepKey, label, status: "skipped" }];
        const en = prepareJobView(job(kind, steps), "en");
        expect(en.kind).toBe(kind);
        expect(en.steps[0]!.label, JSON.stringify(label)).toBe(translateAdmin("en", key));
        // Français : libellé du worker tel quel (jamais réécrit).
        expect(prepareJobView(job(kind, steps), "fr").steps[0]!.label).toBe(label);
      }
    });
  }

  it("libellés de l'arrêt fournis au worker : tirés du dictionnaire, reconnus sous les trois écritures", () => {
    for (const label of [...spaceVariants(SUSPEND_WORKER_LABELS.notConcerned).all, ...spaceVariants(SUSPEND_WORKER_LABELS.notPrepared).all]) {
      const en = prepareJobView(job("suspend", [{ key: "unschedule", label, status: "skipped" }]), "en");
      expect([
        translateAdmin("en", "admin.prepare.skipped.notConcerned"),
        translateAdmin("en", "admin.prepare.skipped.notPrepared"),
      ]).toContain(en.steps[0]!.label);
    }
  });

  it("libellé inconnu (voisin d'un libellé connu) : pas reconnu, l'anglais retombe sur le nom de l'étape", () => {
    const known = translateAdmin("fr", "admin.prepare.skipped.nothingToSync");
    const expected = translateAdmin("en", "admin.prepare.releaseStep.collect");
    for (const label of [
      known.replace(/\s:/, ":"),
      known.replace(/\s:/, " ;"),
      known.toUpperCase(),
      `${known}.`,
      known.replace(/\s:/, "\t:"),
      known.replace(/\s:/, "\u2009:"),
    ]) {
      const en = prepareJobView(job("release", [{ key: "collect", label, status: "skipped" }]), "en");
      expect(en.steps[0]!.label, JSON.stringify(label)).toBe(expected);
      expect(en.steps[0]!.label).not.toBe(translateAdmin("en", "admin.prepare.skipped.nothingToSync"));
    }
  });
});
