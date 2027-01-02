// QA T15c2 (tour 1) : remplacement express partiel par un gérant, contre le
// Xibo simulé, avec pannes injectées. Une diffusion du franchisé passe sur la
// Vitrine (Bastille) et la Salle (Montmartre) ; le gérant de Bastille lance la
// sienne sur sa Vitrine. Si Xibo refuse la mise à jour de l'ancienne (500), le
// gérant ne doit voir ni la tâche ni l'alerte de l'ancienne (elle ne passe
// plus chez lui), le franchisé si ; l'événement de Montmartre n'est jamais
// supprimé ; la nouvelle diffusion du gérant est bien lancée.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, media, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { loadClientAlerts } from "@/server/alerts/view";
import { expressOverview } from "@/server/express/overview";
import { createExpressBroadcast, createExpressUntilClosing } from "@/server/express/service";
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

async function runAll(maxRuns = 60) {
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

describe("QA T15c2 — remplacement express partiel d'un gérant, Xibo simulé en panne", () => {
  let vitrine: typeof screens.$inferSelect;
  let salle: typeof screens.$inferSelect;
  let montmartreId: string;
  let gerant: AccessContext;

  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, "Vitrine");
    salle = await prepare(b.ids.screen3, "Salle Montmartre");
    const { db } = b.handle;
    const [montmartre] = await db.insert(restaurants).values({ clientId: b.ids.A, name: "Montmartre" }).returning();
    montmartreId = montmartre!.id;
    await db.update(screens).set({ restaurantId: b.ids.restaurantA }).where(eq(screens.id, vitrine.id));
    await db.update(screens).set({ restaurantId: montmartreId }).where(eq(screens.id, salle.id));
    const [user] = await db
      .insert(users)
      .values({ email: "bastille-qa@example.com", name: "Gérant Bastille", role: "client", clientId: b.ids.A, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values({ userId: user!.id, restaurantId: b.ids.restaurantA, clientId: b.ids.A });
    gerant = { userId: user!.id, role: "client", clientId: b.ids.A, restaurantIds: [b.ids.restaurantA] };
  });

  it("mise à jour de l'ancienne refusée par Xibo (500) : Montmartre garde son événement, tâche et alerte cachées au gérant, vues du franchisé", async () => {
    const promo = await makeMedia("Promo");
    const menu = await makeMedia("Menu");
    const t0 = new Date();
    const old = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: promo.id, screenIds: [vitrine.id, salle.id], endsAt: new Date(t0.getTime() + 2 * HOUR) },
      { data, now: t0 },
    );
    await runAll();
    const oldEventId = (await row(old.broadcast.id)).xiboEventId!;
    expect(oldEventId).not.toBeNull();

    b.mock.control({ type: "http", path: `/api/schedule/${oldEventId}`, status: 500 });
    const t1 = new Date(t0.getTime() + 60_000);
    b.shift(t1.getTime() - Date.now());
    const mine = await createExpressBroadcast(
      gerant,
      { mediaId: menu.id, screenIds: [vitrine.id], endsAt: new Date(t1.getTime() + HOUR) },
      { data, now: t1 },
    );
    await runAll();

    // La nouvelle diffusion du gérant est lancée sur sa Vitrine.
    expect((await row(mine.broadcast.id)).status).toBe("active");
    expect((await eventOf(mine.broadcast.id))?.displayGroupIds).toEqual([vitrine.xiboDisplayGroupId]);
    // L'ancienne n'est jamais supprimée de Xibo : Montmartre continue (l'événement garde la Salle).
    expect((await row(old.broadcast.id)).status).toBe("active");
    expect((await eventOf(old.broadcast.id))?.displayGroupIds).toContain(salle.xiboDisplayGroupId);

    const oldJobs = (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"))).filter(
      (j) => j.payload.broadcastId === old.broadcast.id,
    );
    const failed = oldJobs.filter((j) => j.status === "failed");
    expect(failed.length).toBeGreaterThan(0);

    // Gérant : ni la tâche ni l'alerte de l'ancienne ; rien de Montmartre dans ses pages.
    const myJobs = (await data.jobs.list(gerant, { type: "sync_express" })).map((j) => j.id);
    for (const j of oldJobs) expect(myJobs).not.toContain(j.id);
    const myAlerts = await data.alerts.list(gerant);
    expect(myAlerts.filter((a) => oldJobs.some((j) => j.id === a.targetId))).toEqual([]);
    const view = await loadClientAlerts(gerant, new Date(), { data, emailConfigured: false });
    expect(JSON.stringify(view)).not.toMatch(/Salle Montmartre|Montmartre/);
    const overview = await expressOverview(gerant, { data, now: new Date() });
    expect(JSON.stringify(overview)).not.toMatch(/Salle Montmartre/);
    expect([...overview.current, ...overview.upcoming, ...overview.recent].map((v) => v.id)).toEqual([mine.broadcast.id]);

    // Franchisé : l'alerte de l'ancienne tâche est visible (inchangé).
    const theirAlerts = await data.alerts.list(b.ctx.a);
    expect(theirAlerts.some((a) => failed.some((j) => j.id === a.targetId))).toBe(true);
  });

  it("parcours « Jusqu'à la fermeture » du gérant : seulement sa Vitrine, l'ancienne du franchisé continue à Montmartre dans Xibo", async () => {
    // Heure figée en pleine journée (12:00 à Paris), T14a : sinon, entre 23:54
    // et 06:00, Bastille (fermeture 23:59) serait vue « déjà fermée » et le
    // parcours ne vérifierait plus rien. Seule la date est simulée.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T11:00:00Z"));
    try {
      const promo = await makeMedia("Promo");
      const menu = await makeMedia("Menu");
      await b.handle.db.update(restaurants).set({ closingTime: "23:59" }).where(eq(restaurants.id, b.ids.restaurantA));
      const t0 = new Date();
      const old = await createExpressBroadcast(
        b.ctx.a,
        { mediaId: promo.id, screenIds: [vitrine.id, salle.id], endsAt: new Date(t0.getTime() + 2 * HOUR) },
        { data, now: t0 },
      );
      await runAll();
      const t1 = new Date(t0.getTime() + 60_000);
      b.shift(t1.getTime() - Date.now());
      // À 12:01, Bastille est ouverte : la création doit réussir (plus d'échappatoire « déjà fermée »).
      const created = await createExpressUntilClosing(gerant, { mediaId: menu.id, screenIds: [vitrine.id] }, { data, now: t1 });
      expect(created).toHaveLength(1);
      // Fin à la fermeture de Bastille : 23:59 heure de Paris le jour même.
      expect(created[0]!.broadcast.endsAt).toEqual(new Date("2026-11-26T22:59:00Z"));
      await runAll();
      expect((await eventOf(created[0]!.broadcast.id))?.displayGroupIds).toEqual([vitrine.xiboDisplayGroupId]);
      expect((await row(old.broadcast.id)).status).toBe("active");
      expect((await eventOf(old.broadcast.id))?.displayGroupIds).toEqual([salle.xiboDisplayGroupId]);
    } finally {
      vi.useRealTimers();
    }
  });
});
