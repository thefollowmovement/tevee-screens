// T10b2b : diffusion express « Jusqu'à la fermeture ». Chaque écran s'arrête à
// la prochaine fermeture de SON restaurant ; une diffusion par heure de fin,
// toutes créées dans une seule transaction (tout ou rien), avec la règle « la
// plus récente remplace ». Refus nommant le(s) restaurant(s) sans heure ou déjà
// fermés ; isolation entre clients ; nuit du changement d'heure.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { expressBroadcastScreens, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast, createExpressUntilClosing, ExpressFormError } from "@/server/express/service";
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
const screensOf = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcastScreens).where(eq(expressBroadcastScreens.broadcastId, id)))
    .filter((l) => l.releasedAt === null)
    .map((l) => l.screenId)
    .sort();

/** Erreur de saisie levée par le service (message sous le champ de fin). */
async function formError(p: Promise<unknown>): Promise<ExpressFormError> {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ExpressFormError);
  return error as ExpressFormError;
}

describe("diffusion express « Jusqu'à la fermeture »", () => {
  let montmartre: string;
  let promo: typeof media.$inferSelect;
  let painB: typeof media.$inferSelect;

  beforeEach(async () => {
    await data.restaurants.rename(b.ctx.admin, b.ids.restaurantA, "Bastille");
    await prepare(b.ids.screen1, b.ids.A, "Vitrine", b.ids.restaurantA);
    montmartre = (await data.restaurants.create(b.ctx.admin, b.ids.A, "Montmartre")).id;
    await prepare(b.ids.screen3, b.ids.A, "Caisse", montmartre);
    await prepare(b.ids.screen2, b.ids.B, "Comptoir", b.ids.restaurantB);
    promo = await makeMedia("Promo", b.ids.A);
    painB = await makeMedia("Pain", b.ids.B);
  });

  // Jeudi 26 novembre 2026, 18:00 à Paris (UTC+1).
  const now = new Date("2026-11-26T17:00:00Z");
  const both = () => [b.ids.screen1, b.ids.screen3];

  it("fermetures différentes → une diffusion par restaurant, chacune à sa fermeture, une tâche chacune", async () => {
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "23:30");
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "01:30");
    const created = await createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now });
    expect(created).toHaveLength(2);
    const [first, second] = created;
    expect(first!.broadcast.endsAt.toISOString()).toBe("2026-11-26T22:30:00.000Z"); // Bastille 23:30
    expect(await screensOf(first!.broadcast.id)).toEqual([b.ids.screen1]);
    expect(second!.broadcast.endsAt.toISOString()).toBe("2026-11-27T00:30:00.000Z"); // Montmartre demain 01:30
    expect(await screensOf(second!.broadcast.id)).toEqual([b.ids.screen3]);
    for (const c of created) expect(c.broadcast.startsAt.toISOString()).toBe(now.toISOString());
    expect(await syncJobs()).toHaveLength(2);
  });

  it("même heure de fermeture → une seule diffusion sur tous les écrans", async () => {
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "22:00");
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "22:00");
    const created = await createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now });
    expect(created).toHaveLength(1);
    expect(created[0]!.broadcast.endsAt.toISOString()).toBe("2026-11-26T21:00:00.000Z");
    expect(await screensOf(created[0]!.broadcast.id)).toEqual(both().sort());
    expect(await syncJobs()).toHaveLength(1);
  });

  it("un restaurant sans heure de fermeture → tout est refusé, rien n'est créé, le restaurant est nommé", async () => {
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "23:30");
    const error = await formError(
      createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now }),
    );
    expect(error.errors.endsAt).toBe("Montmartre n'a pas d'heure de fermeture.");
    expect(await allBroadcasts()).toHaveLength(0);
    expect(await syncJobs()).toHaveLength(0);
  });

  it("un restaurant déjà fermé → tout est refusé, rien n'est créé", async () => {
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "18:03"); // dans 3 min : fermé
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "23:00");
    const error = await formError(
      createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now }),
    );
    expect(error.errors.endsAt).toBe("Bastille est déjà fermé.");
    expect(await allBroadcasts()).toHaveLength(0);
  });

  it("tout ou rien : un écran pas prêt dans un des groupes → aucune diffusion créée", async () => {
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "23:30");
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "01:30");
    await b.handle.db.update(screens).set({ xiboDisplayGroupId: null }).where(eq(screens.id, b.ids.screen3));
    const error = await formError(
      createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now }),
    );
    expect(error.errors.screenIds).toContain("Caisse");
    expect(await allBroadcasts()).toHaveLength(0);
    expect(await syncJobs()).toHaveLength(0);
  });

  it("la plus récente remplace : une diffusion en cours sur ces écrans les perd", async () => {
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "23:30");
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "01:30");
    const old = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: both(), endsAt: new Date(now.getTime() + 3_600_000) },
      { data, now: new Date(now.getTime() - 60_000) },
    );
    await createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: both() }, { data, now });
    expect(await screensOf(old.broadcast.id)).toEqual([]);
  });

  it("client à un seul restaurant : jamais le mot « restaurant »", async () => {
    const error = await formError(
      createExpressUntilClosing(b.ctx.b, { mediaId: painB.id, screenIds: [b.ids.screen2] }, { data, now }),
    );
    expect(error.errors.endsAt).toBe("Indiquez d'abord l'heure de fermeture de votre commerce.");
    await data.restaurants.setClosingTime(b.ctx.b, b.ids.restaurantB, "17:00");
    const closed = await formError(
      createExpressUntilClosing(b.ctx.b, { mediaId: painB.id, screenIds: [b.ids.screen2] }, { data, now }),
    );
    expect(closed.errors.endsAt).toBe("Le commerce est déjà fermé.");
  });

  it("isolation : l'écran ou le visuel d'un autre client est introuvable, rien n'est créé", async () => {
    await data.restaurants.setClosingTime(b.ctx.b, b.ids.restaurantB, "23:00");
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "23:00");
    await expect(
      createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: [b.ids.screen2] }, { data, now }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      createExpressUntilClosing(b.ctx.a, { mediaId: promo.id, screenIds: [b.ids.screen1, b.ids.screen2] }, { data, now }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      createExpressUntilClosing(b.ctx.a, { mediaId: painB.id, screenIds: [b.ids.screen1] }, { data, now }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await allBroadcasts()).toHaveLength(0);
  });

  it("nuit du retour à l'heure d'hiver (25 octobre 2026) : 02:30 répétée → la première, 03:30 après le changement", async () => {
    // Samedi 24 octobre 2026, 20:00 à Paris (UTC+2).
    const saturday = new Date("2026-10-24T18:00:00Z");
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "02:30");
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "03:30");
    const created = await createExpressUntilClosing(
      b.ctx.a,
      { mediaId: promo.id, screenIds: both() },
      { data, now: saturday },
    );
    expect(created.map((c) => c.broadcast.endsAt.toISOString())).toEqual([
      "2026-10-25T00:30:00.000Z", // 02:30 heure d'été (première occurrence)
      "2026-10-25T02:30:00.000Z", // 03:30 heure d'hiver
    ]);
  });

  it("nuit du passage à l'heure d'été (29 mars 2026) : 02:30 n'existe pas → 03:00", async () => {
    const saturday = new Date("2026-03-28T19:00:00Z"); // samedi 20:00 à Paris (UTC+1)
    await data.restaurants.setClosingTime(b.ctx.a, b.ids.restaurantA, "02:30");
    await data.restaurants.setClosingTime(b.ctx.a, montmartre, "03:00");
    const created = await createExpressUntilClosing(
      b.ctx.a,
      { mediaId: promo.id, screenIds: both() },
      { data, now: saturday },
    );
    // Les deux tombent à 03:00 heure d'été (01:00Z) → une seule diffusion.
    expect(created).toHaveLength(1);
    expect(created[0]!.broadcast.endsAt.toISOString()).toBe("2026-03-29T01:00:00.000Z");
  });
});
