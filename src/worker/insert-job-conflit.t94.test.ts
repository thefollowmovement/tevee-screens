// T94 : `insertJob(..., { skipIfTaken })` ne tolère plus qu'un seul refus :
// celui de l'index de la tâche active d'une diffusion express
// (`jobs_express_active_idx`, T92). Avant, `onConflictDoNothing()` sans cible
// avalait un conflit sur n'importe quel index unique (la tâche n'était pas
// créée, sans erreur).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { insertJob } from "@/server/auth/repositories/jobs";
import { jobs } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const db = () => b.handle.db;
const express = () => ({ type: "sync_express" as const, clientId: b.ids.A, payload: { broadcastId: "diffusion-t94", syncRequests: 0 } });
const capture = () => ({ type: "screenshot" as const, clientId: b.ids.A, payload: { screenId: b.ids.screen1 } });
const count = async (type: "sync_express" | "screenshot") => (await db().select().from(jobs).where(eq(jobs.type, type))).length;

describe("T94 : insertJob, skipIfTaken limité à la tâche active d'une diffusion express", () => {
  it("tâche express active déjà là : rien créé, la transaction de l'appelant continue", async () => {
    await db().transaction(async (tx) => insertJob(tx, b.ctx.admin, express()));
    const result = await db().transaction(async (tx) => {
      const skipped = await insertJob(tx, b.ctx.admin, express(), { skipIfTaken: true });
      // La transaction n'est pas abîmée : une écriture suivante passe.
      const after = await insertJob(tx, b.ctx.admin, capture());
      return { skipped, after };
    });
    expect(result.skipped).toBeUndefined();
    expect(result.after).toMatchObject({ type: "screenshot", status: "pending" });
    expect(await count("sync_express")).toBe(1);
    expect(await count("screenshot")).toBe(1);
  });

  it("conflit sur un autre index unique (capture active) : erreur, plus avalé en silence", async () => {
    await db().transaction(async (tx) => insertJob(tx, b.ctx.admin, capture()));
    let caught: unknown;
    try {
      await db().transaction(async (tx) => insertJob(tx, b.ctx.admin, capture(), { skipIfTaken: true }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeDefined();
    const text = (e: unknown): string => (e instanceof Error ? `${e.message} ${text(e.cause)}` : "");
    expect(text(caught)).toMatch(/jobs_screenshot_active_idx/);
    expect(await count("screenshot")).toBe(1);
  });

  it("sans l'option : le conflit express fait toujours échouer (inchangé)", async () => {
    await db().transaction(async (tx) => insertJob(tx, b.ctx.admin, express()));
    await expect(db().transaction(async (tx) => insertJob(tx, b.ctx.admin, express()))).rejects.toThrow();
    expect(await count("sync_express")).toBe(1);
  });
});

