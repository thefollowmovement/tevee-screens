// T15c2, règle 10 : un gérant (Bastille) lance une diffusion sur SES écrans
// alors qu'une diffusion plus ancienne du franchisé passe sur Bastille ET
// Montmartre. Seuls ses écrans sont retirés de l'ancienne ; elle continue à
// Montmartre (jamais « Remplacée » tant qu'il lui reste un écran). Vérifié avec
// le vrai worker (contexte système) et le Xibo simulé : l'événement de
// l'ancienne garde le groupe d'écrans de Montmartre.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, EXPRESS_SHARED_DENIED, type AccessContext, type DataAccess } from "@/server/auth";
import { expressBroadcasts, media, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { expressOverview, expressReplacementPreview } from "@/server/express/overview";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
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

const HOUR = 3_600_000;

async function runAll(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const eventOf = async (id: string) => b.mock.state.events.get((await row(id)).xiboEventId ?? -1);

async function prepare(screenId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, b.ids.A, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string) {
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
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

describe("T15c2 — remplacement express partiel par un gérant (Xibo simulé)", () => {
  let vitrine: typeof screens.$inferSelect; // Bastille
  let salle: typeof screens.$inferSelect; // Montmartre
  let gerant: AccessContext;

  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, "Vitrine");
    salle = await prepare(b.ids.screen3, "Salle Montmartre");
    const { db } = b.handle;
    const [montmartre] = await db.insert(restaurants).values({ clientId: b.ids.A, name: "Montmartre" }).returning();
    await db.update(screens).set({ restaurantId: b.ids.restaurantA }).where(eq(screens.id, vitrine.id));
    await db.update(screens).set({ restaurantId: montmartre!.id }).where(eq(screens.id, salle.id));
    const [user] = await db
      .insert(users)
      .values({ email: "bastille@example.com", name: "Gérant Bastille", role: "client", clientId: b.ids.A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: user!.id, restaurantId: b.ids.restaurantA, clientId: b.ids.A });
    gerant = { userId: user!.id, role: "client", clientId: b.ids.A, restaurantIds: [b.ids.restaurantA] };
  });

  it("l'ancienne diffusion du franchisé garde Montmartre dans Xibo ; seul l'écran du gérant lui est retiré", async () => {
    const promo = await makeMedia("Promo");
    const menu = await makeMedia("Menu");
    const t0 = new Date();
    const old = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [vitrine.id, salle.id], endsAt: new Date(t0.getTime() + 2 * HOUR) },
      { data, now: t0 },
    );
    await runAll();
    expect((await eventOf(old.broadcast.id))?.displayGroupIds.sort()).toEqual(
      [vitrine.xiboDisplayGroupId, salle.xiboDisplayGroupId].sort(),
    );

    // Le gérant la voit (elle passe sur sa Vitrine) mais ne peut pas l'arrêter.
    const before = await expressOverview(gerant, { data, now: t0 });
    const seen = before.current.find((v) => v.id === old.broadcast.id)!;
    expect(seen).toMatchObject({ screenNames: ["Vitrine"], otherScreenCount: 1, canCancel: false, stopReservedToOwner: true });
    expect(JSON.stringify(before)).not.toContain("Salle Montmartre");
    await expect(cancelExpressBroadcast(gerant, old.broadcast.id, { data, now: t0 })).rejects.toThrow(EXPRESS_SHARED_DENIED);

    // Aperçu « Remplacera … » : seulement la Vitrine ; l'ancienne continue ailleurs (pas « remplacée »).
    const preview = await expressReplacementPreview(gerant, [vitrine.id, salle.id], { data, now: t0 });
    expect(preview).toEqual([
      { id: old.broadcast.id, mediaName: "Promo", screenIds: [vitrine.id], screenNames: ["Vitrine"], fullyReplaced: false },
    ]);

    // Lancement du gérant sur sa Vitrine.
    const t1 = new Date(t0.getTime() + 60_000);
    b.shift(t1.getTime() - Date.now());
    const mine = await createExpressBroadcast(
      gerant,
      { mediaId: menu.id, screenIds: [vitrine.id], endsAt: new Date(t1.getTime() + HOUR) },
      { data, now: t1 },
    );
    const oldRow = await row(old.broadcast.id);
    expect(oldRow.status).toBe("active");
    expect(oldRow.cancelReason).toBeNull();
    expect(await data.expressBroadcasts.listScreens(b.ctx.a, old.broadcast.id)).toEqual([salle.id]);
    // L'ancienne ne vise plus aucun de ses écrans : invisible pour le gérant.
    expect((await data.expressBroadcasts.list(gerant)).map((x) => x.id)).toEqual([mine.broadcast.id]);

    await runAll();
    // Xibo : l'événement de l'ancienne garde Montmartre, la nouvelle est sur la Vitrine.
    expect((await eventOf(old.broadcast.id))?.displayGroupIds).toEqual([salle.xiboDisplayGroupId]);
    expect((await eventOf(mine.broadcast.id))?.displayGroupIds).toEqual([vitrine.xiboDisplayGroupId]);
    expect((await row(old.broadcast.id)).status).toBe("active");
    expect((await row(mine.broadcast.id)).status).toBe("active");

    // Le gérant arrête la sienne : l'ancienne reste à Montmartre.
    await cancelExpressBroadcast(gerant, mine.broadcast.id, { data, now: t1 });
    await runAll();
    expect((await row(mine.broadcast.id)).xiboEventId).toBeNull();
    expect((await eventOf(old.broadcast.id))?.displayGroupIds).toEqual([salle.xiboDisplayGroupId]);
  });

  it("ancienne diffusion entièrement à Bastille : « Remplacée » comme avant", async () => {
    const promo = await makeMedia("Promo");
    const t0 = new Date();
    const old = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [vitrine.id], endsAt: new Date(t0.getTime() + 2 * HOUR) },
      { data, now: t0 },
    );
    await runAll();
    const t1 = new Date(t0.getTime() + 60_000);
    b.shift(t1.getTime() - Date.now());
    await createExpressBroadcast(gerant, { mediaId: promo.id, screenIds: [vitrine.id], endsAt: new Date(t1.getTime() + HOUR) }, { data, now: t1 });
    expect(await row(old.broadcast.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    await runAll();
    expect(await eventOf(old.broadcast.id)).toBeUndefined();
  });
});
