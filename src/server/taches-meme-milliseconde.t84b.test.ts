// T84b : deux tâches de la même milliseconde. La base connaît la microseconde :
// l'app garde son ordre, jamais celui des identifiants (tirés au sort). Ici, la
// tâche la plus récente a toujours le plus petit identifiant.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { reglerHorlogeBase } from "@/server/auth/horloge-test-helpers";
import { campaignSync, latestCampaignJobs } from "@/server/campaigns/sync-state";
import { jobs, restaurants, screens } from "@/server/db/schema";
import { loadScreenCard } from "@/server/screens/overview";

const INSTANT = Date.UTC(2026, 9, 25, 0, 30); // première heure répétée d'octobre
let f: AuthFixture;
let ctx: { a: AccessContext; b: AccessContext };

beforeAll(async () => {
  f = await createAuthFixture();
  ctx = {
    a: { userId: f.ids.userA, role: "client", clientId: f.ids.A },
    b: { userId: f.ids.userB, role: "client", clientId: f.ids.B },
  };
});
afterAll(() => f.close());
beforeEach(async () => {
  await f.handle.db.delete(jobs);
});

type Ligne = Pick<typeof jobs.$inferInsert, "id" | "type" | "status" | "payload" | "error">;
/** Tâches de A écrites une par une, toutes dans la même milliseconde. */
async function creer(lignes: Ligne[]) {
  const horloge = vi.spyOn(Date, "now").mockReturnValue(INSTANT);
  try {
    for (const l of lignes) await f.handle.db.insert(jobs).values({ clientId: f.ids.A, ...l });
  } finally {
    horloge.mockRestore();
  }
}

describe("T84b : tâches créées dans la même milliseconde", () => {
  it("base des tests de pages (`createAuthFixture`) : ordre de création, même horloge que le banc du worker", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `t-${String(30 - i).padStart(3, "0")}`);
    await creer(ids.map((id) => ({ id, type: "publish", payload: {} })));
    const lues = await createDataAccess(f.handle.db).jobs.list(ctx.a);
    expect(new Set(lues.map((j) => j.createdAt.getTime()))).toEqual(new Set([INSTANT]));
    expect(lues.map((j) => j.id)).toEqual(ids.toReversed());
    expect(await createDataAccess(f.handle.db).jobs.list(ctx.b)).toEqual([]);
  });

  it("un test peut régler lui-même l'heure de cette base : seul le dernier réglage compte", async () => {
    const lue = async () => (await f.handle.db.insert(jobs).values({ type: "publish", payload: {} }).returning())[0]!.createdAt.getTime();
    reglerHorlogeBase(f.handle.db, () => INSTANT);
    reglerHorlogeBase(f.handle.db, () => INSTANT + 5_000);
    expect(await lue()).toBe(INSTANT + 5_000);
    reglerHorlogeBase(f.handle.db, () => Date.now());
    expect(Math.abs((await lue()) - Date.now())).toBeLessThan(60_000);
  });

  it("campagne : l'échec le plus récent, jamais « en cours » à cause d'une tâche plus ancienne", async () => {
    await creer([
      { id: "z", type: "sync_campaign", status: "running", payload: { campaignId: "c1" } },
      { id: "a", type: "sync_campaign", status: "failed", payload: { campaignId: "c1" } },
    ]);
    const derniere = latestCampaignJobs(await createDataAccess(f.handle.db).jobs.list(ctx.a, { type: "sync_campaign" })).get("c1");
    expect(derniere?.id).toBe("a");
    expect(campaignSync(derniere)?.kind).toBe("failed");
  });

  it("campagne, dates vraiment égales : l'identifiant départage, quel que soit l'ordre d'écriture", async () => {
    const createdAt = new Date(INSTANT);
    const lignes = (["a", "b"] as const).map((id) => ({
      id,
      clientId: f.ids.A,
      type: "sync_campaign" as const,
      status: id === "a" ? ("failed" as const) : ("running" as const),
      payload: { campaignId: "c1" },
      createdAt,
    }));
    for (const ordre of [lignes, lignes.toReversed()]) {
      await f.handle.db.delete(jobs);
      for (const l of ordre) await f.handle.db.insert(jobs).values(l);
      const lues = await createDataAccess(f.handle.db).jobs.list(ctx.a, { type: "sync_campaign" });
      expect(latestCampaignJobs(lues).get("c1")?.id).toBe("b");
    }
  });

  it("média : la dernière tâche avant la tâche active plus ancienne", async () => {
    await creer([
      { id: "z", type: "upload_media", status: "waiting", payload: { mediaId: "m1" } },
      { id: "a", type: "delete_media", status: "failed", payload: { mediaId: "m1" } },
    ]);
    expect((await createDataAccess(f.handle.db).jobs.latestMediaJobs(ctx.a, ["m1"])).map((j) => j.id)).toEqual(["a", "z"]);
    expect(await createDataAccess(f.handle.db).jobs.latestMediaJobs(ctx.b, ["m1"])).toEqual([]);
  });

  it("capture : l'échec le plus récent est affiché, même après une capture réussie de la même milliseconde", async () => {
    const [restaurant] = await f.handle.db.select().from(restaurants);
    const [ecran] = await f.handle.db
      .insert(screens)
      .values({ clientId: f.ids.A, restaurantId: restaurant!.clientId === f.ids.A ? restaurant!.id : null, name: "Vitrine", xiboDisplayId: 1 })
      .returning();
    await creer([
      { id: "z", type: "screenshot", status: "succeeded", payload: { screenId: ecran!.id } },
      { id: "a", type: "screenshot", status: "failed", payload: { screenId: ecran!.id } },
    ]);
    const carte = await loadScreenCard(ctx.a, ecran!.id, new Date(INSTANT + 1000), { data: createDataAccess(f.handle.db) });
    expect(carte.captureFailureId).toBe("a");
  });
});
