// T108b (QA tour 2) : `assignWithXiboJob` réutilise `jobTouchesScreen`
// (screen-deletion.ts). Vérifie que l'attribution annule toujours les tâches
// « à faire » / « en attente » qui visent l'écran sous les deux formes
// (`payload.screenId` et `payload.screenIds`), sans toucher celles des autres
// écrans, ni les synchronisations de campagne / diffusion express (T33c), ni
// les tâches terminées ; et qu'une tâche en cours (sous l'une ou l'autre forme)
// bloque l'attribution sans rien annuler. Base PGlite, aucun appel à Xibo.
// Aucune date fixe (règle T38).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { campaignScreens, expressBroadcastScreens, jobs, screens, type JobType } from "@/server/db/schema";
import { JOB_REPLACED_BY_ASSIGNMENT } from "./job-replaced";
import { ValidationError } from "./index";
import { createFixture, type Fixture } from "./test-fixtures";

let f: Fixture;
let other: string;
beforeEach(async () => {
  f = await createFixture();
  await f.handle.db.delete(jobs);
  // La campagne et la diffusion de la fixture bloqueraient la libération (T53, T108a) : hors sujet ici.
  await f.handle.db.delete(campaignScreens);
  await f.handle.db.delete(expressBroadcastScreens);
  const [row] = await f.handle.db
    .insert(screens)
    .values({ clientId: null, name: "Autre TV", xiboDisplayId: 4242 })
    .returning();
  other = row!.id;
});
afterEach(async () => {
  await f?.handle.close();
});

type Status = "pending" | "running" | "waiting" | "succeeded" | "failed";
let order = 0;
async function job(type: JobType, status: Status, payload: Record<string, unknown>, clientId: string | null = null) {
  const [row] = await f.handle.db
    .insert(jobs)
    .values({ type, status, payload, clientId, createdAt: new Date(Date.now() - 60_000 + ++order) })
    .returning();
  return row!.id;
}
const statusOf = async (id: string) => (await f.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

describe("T108b QA2 : l'attribution annule les tâches de l'écran sous les deux formes", () => {
  it("attribuer l'écran libre : annule screenId et screenIds de cet écran, garde les autres écrans, les synchronisations et les tâches finies", async () => {
    const free = f.ids.screenFree;
    const byId = await job("reconcile", "pending", { screenId: free });
    const byIds = await job("sync", "waiting", { screenIds: [other, free] });
    const byIdsAlone = await job("reconcile", "pending", { screenIds: [free] });
    const otherById = await job("reconcile", "pending", { screenId: other });
    const otherByIds = await job("sync", "waiting", { screenIds: [other] });
    const notArray = await job("sync", "pending", { screenIds: free });
    const campaign = await job("sync_campaign", "pending", { screenIds: [free] }, f.ids.A);
    const express = await job("sync_express", "waiting", { screenId: free }, f.ids.A);
    const done = await job("reconcile", "succeeded", { screenId: free });
    const doneIds = await job("sync", "failed", { screenIds: [free] });

    const result = await f.data.screens.assignWithXiboJob(f.ctx.admin, free, f.ids.A, { name: "Caisse" });
    expect(result.screen.clientId).toBe(f.ids.A);

    for (const id of [byId, byIds, byIdsAlone]) {
      const j = await statusOf(id);
      expect(j.status).toBe("failed");
      expect(j.error).toBe(JOB_REPLACED_BY_ASSIGNMENT);
      expect(j.finishedAt).not.toBeNull();
    }
    expect((await statusOf(otherById)).status).toBe("pending");
    expect((await statusOf(otherByIds)).status).toBe("waiting");
    expect((await statusOf(notArray)).status).toBe("pending");
    expect((await statusOf(campaign)).status).toBe("pending");
    expect((await statusOf(express)).status).toBe("waiting");
    expect((await statusOf(done)).status).toBe("succeeded");
    const failed = await statusOf(doneIds);
    expect(failed.status).toBe("failed");
    expect(failed.error).not.toBe(JOB_REPLACED_BY_ASSIGNMENT);
  });

  it("libérer un écran attribué : même règle (screenIds au milieu d'une liste)", async () => {
    const screenA = f.ids.screenA;
    const inList = await job("publish", "waiting", { screenIds: [f.ids.screenB, screenA, other] }, f.ids.A);
    const direct = await job("publish", "pending", { screenId: screenA }, f.ids.A);
    const neighbour = await job("publish", "pending", { screenIds: [f.ids.screenB] }, f.ids.B);

    await f.data.screens.assignWithXiboJob(f.ctx.admin, screenA, null);

    expect((await statusOf(inList)).error).toBe(JOB_REPLACED_BY_ASSIGNMENT);
    expect((await statusOf(direct)).error).toBe(JOB_REPLACED_BY_ASSIGNMENT);
    expect((await statusOf(neighbour)).status).toBe("pending");
  });

  for (const form of ["screenId", "screenIds"] as const) {
    it(`tâche en cours qui vise l'écran par ${form} : attribution refusée, aucune tâche annulée, écran inchangé`, async () => {
      const free = f.ids.screenFree;
      await job("sync", "running", form === "screenId" ? { screenId: free } : { screenIds: [other, free] });
      const waiting = await job("reconcile", "pending", { screenId: free });

      const error = await f.data.screens
        .assignWithXiboJob(f.ctx.admin, free, f.ids.A, { name: "Caisse" })
        .then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).message).toMatch(/en cours/);

      expect((await statusOf(waiting)).status).toBe("pending");
      const row = (await f.handle.db.select().from(screens).where(eq(screens.id, free)))[0]!;
      expect(row.clientId).toBeNull();
    });
  }

  it("tâche en cours d'un autre écran (screenIds) : n'empêche pas l'attribution", async () => {
    await job("sync", "running", { screenIds: [other] });
    await job("reconcile", "running", { screenId: other });
    const result = await f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenFree, f.ids.A, { name: "Caisse" });
    expect(result.screen.clientId).toBe(f.ids.A);
  });
});
