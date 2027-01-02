// QA T15a1 : parcours de bout en bout contre le Xibo simulé — nouveau client
// (restaurant par défaut), deuxième restaurant, attribution d'un écran à un
// restaurant précis puis préparation dans Xibo (y compris Xibo en panne),
// changement de restaurant sans aucun appel Xibo, heure de fermeture réglée
// depuis l'espace du client, carte « Mes écrans ».
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createClient } from "@/server/admin/management";
import {
  createDataAccess,
  NotFoundError,
  RESTAURANT_REQUIRED,
  ValidationError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { nextClosing } from "@/server/restaurants/closing";
import { assignScreen, moveScreenToRestaurant } from "@/server/screens/assignment";
import { loadScreensOverview } from "@/server/screens/overview";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;

async function runUntilDone(jobId: string, maxRuns = 15) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

describe("QA parcours T15a1 contre le Xibo simulé", () => {
  it("nouveau client → 2e restaurant → écran rangé dans « Gare » et préparé → déplacé sans Xibo → heure de fermeture → carte", async () => {
    const admin = b.ctx.admin;
    const client = await createClient(admin, { name: "  Pizzeria Nova  ", city: "Paris" }, { data });
    const [defaut] = await data.restaurants.list(admin, { clientId: client.id });
    expect(defaut).toMatchObject({ name: "Pizzeria Nova", screenCount: 0, closingTime: null });
    const gare = await data.restaurants.create(admin, client.id, "Nova Gare");

    // Plusieurs restaurants : il faut choisir.
    await expect(
      assignScreen(admin, b.ids.screen3, client.id, "Four", { data, storageDir: b.deps.config.storageDir }),
    ).rejects.toThrow(new ValidationError(RESTAURANT_REQUIRED));
    // Restaurant d'un autre client : introuvable.
    await expect(
      assignScreen(admin, b.ids.screen3, client.id, "Four", {
        data,
        storageDir: b.deps.config.storageDir,
        restaurantId: b.ids.restaurantA,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await screenRow(b.ids.screen3)).toMatchObject({ clientId: b.ids.A, restaurantId: b.ids.restaurantA });

    const { job: prep } = await assignScreen(admin, b.ids.screen3, client.id, "Four", {
      data,
      storageDir: b.deps.config.storageDir,
      restaurantId: gare.id,
    });
    expect((await runUntilDone(prep.id)).status).toBe("succeeded");
    expect(await screenRow(b.ids.screen3)).toMatchObject({ clientId: client.id, restaurantId: gare.id, name: "Four" });

    // Changer de restaurant : aucune tâche, aucun appel Xibo.
    const jobsBefore = (await b.handle.db.select().from(jobs)).length;
    const requestsBefore = b.mock.requests().length;
    const moved = await moveScreenToRestaurant(admin, b.ids.screen3, defaut!.id, { data });
    expect(moved.restaurantId).toBe(defaut!.id);
    expect((await b.handle.db.select().from(jobs)).length).toBe(jobsBefore);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBeFalsy();
    expect(b.mock.requests().length).toBe(requestsBefore);

    // Dans l'espace du client : heure de fermeture, carte « Mes écrans ».
    const inSpace: AccessContext = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: client.id };
    const r = await data.restaurants.setClosingTime(inSpace, defaut!.id, "01:30");
    expect(r.closingTime).toBe("01:30");
    expect(nextClosing(r.closingTime, new Date("2026-11-25T21:00:00Z"))).toEqual({
      kind: "open",
      endsAt: new Date("2026-11-26T00:30:00Z"),
    });
    const overview = await loadScreensOverview(inSpace, new Date(), { data });
    expect(overview.screens).toEqual([
      expect.objectContaining({ id: b.ids.screen3, restaurantId: defaut!.id, restaurantName: "Pizzeria Nova" }),
    ]);
    // Le commerçant A ne voit ni ces restaurants ni cet écran.
    expect((await data.restaurants.list(b.ctx.a)).map((x) => x.clientId)).toEqual([b.ids.A]);
    await expect(data.restaurants.setClosingTime(b.ctx.a, gare.id, "22:00")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("Xibo en panne (500) pendant la préparation : l'écran reste rangé dans le restaurant choisi, la tâche réessaie puis réussit", async () => {
    const admin = b.ctx.admin;
    const bastille = await data.restaurants.create(admin, b.ids.B, "Martin Bastille");
    b.mock.control({ type: "http", path: "/api/displaygroup*", status: 500, times: 2 });
    const { job: prep } = await assignScreen(admin, b.ids.screen3, b.ids.B, "Caisse B", {
      data,
      storageDir: b.deps.config.storageDir,
      restaurantId: bastille.id,
    });
    expect(await screenRow(b.ids.screen3)).toMatchObject({ clientId: b.ids.B, restaurantId: bastille.id });
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(prep.id)).status).not.toBe("succeeded");
    expect(await screenRow(b.ids.screen3)).toMatchObject({ clientId: b.ids.B, restaurantId: bastille.id });
    b.mock.clearFaults();
    expect((await runUntilDone(prep.id)).status).toBe("succeeded");
    expect(await screenRow(b.ids.screen3)).toMatchObject({ clientId: b.ids.B, restaurantId: bastille.id });
  });
});
