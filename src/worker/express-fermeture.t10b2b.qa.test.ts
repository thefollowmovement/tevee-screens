// QA T10b2b : « Jusqu'à la fermeture » contre le Xibo simulé (aides reprises
// de express-fermeture.t10b2b.test.ts).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_PRIORITY } from "@/server/express/rules";
import { createExpressUntilClosing, ExpressFormError } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string, restaurantId?: string) {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, {
    data,
    storageDir: b.deps.config.storageDir,
    ...(restaurantId ? { restaurantId } : {}),
  });
  await runAll();
}

async function makeMedia(name: string, clientId: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

const allBroadcasts = () => b.handle.db.select().from(expressBroadcasts);
const syncJobs = () => b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
/** Erreur de saisie levée par le service (message sous le champ de fin). */
async function formError(p: Promise<unknown>): Promise<ExpressFormError> {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ExpressFormError);
  return error as ExpressFormError;
}


// QA T10b2b : parcours « Jusqu'à la fermeture » contre le Xibo simulé — le
// worker exécute les tâches et les événements arrivent aux bonnes fins, sur
// les bons groupes d'écrans. T38 : le banc (worker et base) est à la même
// heure que la demande, sinon la diffusion est déjà finie pour le worker.
const clockAt = (at: Date) => b.shift(at.getTime() - Date.now());
const priorityEvents = () => [...b.mock.state.events.values()].filter((e) => e.isPriority === EXPRESS_PRIORITY);
const groupOf = async (screenId: string) =>
  (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboDisplayGroupId!;

describe("QA T10b2b — parcours contre le Xibo simulé", () => {
  let montmartre: string;
  let promo: typeof media.$inferSelect;
  // Jeudi 14 janvier 2027, 18:00 à Paris (UTC+1).
  const now = new Date("2027-01-14T17:00:00Z");
  const both = () => [b.ids.screen1, b.ids.screen3];

  beforeEach(async () => {
    clockAt(now);
    await data.restaurants.rename(b.ctx.admin, b.ids.restaurantA, "Bastille");
    await prepare(b.ids.screen1, b.ids.A, "Vitrine", b.ids.restaurantA);
    montmartre = (await data.restaurants.create(b.ctx.admin, b.ids.A, "Montmartre")).id;
    await prepare(b.ids.screen3, b.ids.A, "Caisse", montmartre);
    await prepare(b.ids.screen2, b.ids.B, "Comptoir", b.ids.restaurantB);
    promo = await makeMedia("Promo", b.ids.A);
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "23:30");
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "01:30");
  });

  it("2 restaurants (23:30, 01:30) : le worker exécute les 2 tâches → 2 événements aux bonnes fins, sur les bons groupes", async () => {
    const created = await createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now });
    expect(created).toHaveLength(2);
    expect(priorityEvents()).toHaveLength(0); // rien dans Xibo avant le passage du worker
    await runAll();
    const jobsDone = await syncJobs();
    expect(jobsDone.map((j) => j.status)).toEqual(["succeeded", "succeeded"]);
    const events = priorityEvents();
    expect(events).toHaveLength(2);
    const g1 = await groupOf(b.ids.screen1);
    const g3 = await groupOf(b.ids.screen3);
    const g2 = await groupOf(b.ids.screen2);
    const bastille = events.find((e) => e.displayGroupIds.includes(g1))!;
    const mont = events.find((e) => e.displayGroupIds.includes(g3))!;
    expect(bastille).toBeDefined();
    expect(mont).toBeDefined();
    expect(bastille.eventId).not.toBe(mont.eventId);
    expect(bastille.displayGroupIds).toEqual([g1]);
    expect(mont.displayGroupIds).toEqual([g3]);
    expect(bastille.toDt).toBe("2027-01-14 23:30:00");
    expect(mont.toDt).toBe("2027-01-15 01:30:00");
    for (const e of events) expect(e.displayGroupIds).not.toContain(g2); // jamais l'écran de B
    const rows = await allBroadcasts();
    expect(rows.map((r) => r.status).sort()).toEqual(["active", "active"]);
    expect(rows.every((r) => r.xiboEventId !== null)).toBe(true);
  });

  it("Xibo renvoie une erreur 500 à la première création d'événement : la tâche réessaie, les 2 diffusions finissent en place", async () => {
    await fetch(`${b.mock.url}/__control/fault`, {
      method: "POST",
      body: JSON.stringify({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 1 }),
    });
    await createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now });
    await runAll();
    const events = priorityEvents();
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.toDt).sort()).toEqual(["2027-01-14 23:30:00", "2027-01-15 01:30:00"]);
    expect((await allBroadcasts()).map((r) => r.status).sort()).toEqual(["active", "active"]);
  });

  it("relance « jusqu'à la fermeture » : la plus récente remplace, un seul événement par écran dans Xibo", async () => {
    await createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now });
    await runAll();
    await createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now: new Date(now.getTime() + 60_000) });
    await runAll();
    const g1 = await groupOf(b.ids.screen1);
    const g3 = await groupOf(b.ids.screen3);
    const events = priorityEvents();
    expect(events.filter((e) => e.displayGroupIds.includes(g1))).toHaveLength(1);
    expect(events.filter((e) => e.displayGroupIds.includes(g3))).toHaveLength(1);
  });

  it("fermeture à moins de 5 min : refus de tout l'envoi, aucune tâche, rien dans Xibo", async () => {
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "18:04");
    const error = await formError(createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now }));
    expect(error.errors.endsAt).toBe("Bastille est déjà fermé.");
    await runAll();
    expect(await syncJobs()).toHaveLength(0);
    expect(priorityEvents()).toHaveLength(0);
  });

  it("fermeture exactement à 06:00 (T15d) : le lendemain matin, événement envoyé à Xibo jusqu'à 06:00 heure de Paris", async () => {
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "06:00");
    const created = await createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now });
    // Bastille 23:30 ce soir ; Montmartre vendredi 15 janvier 2027 à 06:00 Paris (UTC+1) = 05:00Z.
    expect(created.map((c) => c.broadcast.endsAt.toISOString()).sort()).toEqual([
      "2027-01-14T22:30:00.000Z",
      "2027-01-15T05:00:00.000Z",
    ]);
    await runAll();
    expect((await syncJobs()).map((j) => j.status)).toEqual(["succeeded", "succeeded"]);
    const g1 = await groupOf(b.ids.screen1);
    const g3 = await groupOf(b.ids.screen3);
    const events = priorityEvents();
    expect(events).toHaveLength(2);
    const mont = events.find((e) => e.displayGroupIds.includes(g3))!;
    expect(mont.displayGroupIds).toEqual([g3]);
    expect(mont.toDt).toBe("2027-01-15 06:00:00");
    expect(events.find((e) => e.displayGroupIds.includes(g1))!.toDt).toBe("2027-01-14 23:30:00");
    expect((await allBroadcasts()).map((r) => r.status).sort()).toEqual(["active", "active"]);
  });

  it("deux restaurants fermés et un sans heure : un seul message qui les nomme tous", async () => {
    const nation = (await data.restaurants.create(b.ctx.admin, b.ids.A, "Nation")).id;
    await b.handle.db.update(screens).set({ restaurantId: nation }).where(eq(screens.id, b.ids.screen3));
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "17:00");
    const error = await formError(createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now }));
    expect(error.errors.endsAt).toBe("Nation n'a pas d'heure de fermeture. Bastille est déjà fermé.");
  });

  it("nuit du retour à l'heure d'hiver (samedi 30 oct. 2027) : 02:30 → première occurrence, envoyée à Xibo en heure de Paris", async () => {
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "02:30");
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "03:30");
    const saturday = new Date("2027-10-30T18:00:00Z"); // 20:00 heure d'été
    clockAt(saturday);
    const created = await createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now: saturday });
    expect(created.map((c) => c.broadcast.endsAt.toISOString())).toEqual(["2027-10-31T00:30:00.000Z", "2027-10-31T02:30:00.000Z"]);
    await runAll();
    const ends = priorityEvents().map((e) => e.toDt).sort();
    expect(ends).toHaveLength(2);
    expect(ends[1]).toBe("2027-10-31 03:30:00");
  });

  it("isolation : client B ne peut pas lancer « jusqu'à la fermeture » sur les écrans de A, même si A est ouvert", async () => {
    const painB = await makeMedia("Pain", b.ids.B);
    await data.restaurants.setClosingTime(b.ctx.b, b.ids.restaurantB, "23:00");
    await expect(
      createExpressUntilClosing(b.ctx.b, { mediaId: painB.id, screenIds: [b.ids.screen2, b.ids.screen1] }, { data, now }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await runAll();
    expect(priorityEvents()).toHaveLength(0);
    expect(await allBroadcasts()).toHaveLength(0);
  });
});
