// T88 : retrait d'une diffusion express que Xibo refuse toujours. Alerte
// marquée « traitée » : elle revient si le retrait échoue encore 24 h après,
// une seule à la fois, et se ferme seule quand le retrait réussit. Et retraits
// à prévoir au-delà de 100 : les plus anciens d'abord. Banc de
// express-reessai.t53.test.ts, horloge partant de la vraie date.
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, expressBroadcasts, expressBroadcastScreens, jobs, media, screens } from "@/server/db/schema";
import { EXPRESS_ALERT_REOPEN_AFTER_MS } from "./alerts";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;
const STEP = EXPRESS_RETRY_DELAY_MS + 1_000;

let b: Bench;
let data: DataAccess;
let offset = 0;
let visuel = "";
beforeEach(async () => {
  offset = 0;
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  await db().update(screens).set({ xiboDisplayGroupId: 901 }).where(eq(screens.id, b.ids.screen1));
  visuel = (
    await db().insert(media).values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: 950 }).returning()
  )[0]!.id;
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const db = () => b.handle.db;
const advance = (ms: number) => b.shift((offset += ms));
const xiboRefuses = () => b.mock.control({ type: "http", path: "/api/*", status: 500, times: 1_000_000 });
const all = () => db().select().from(alerts).orderBy(asc(alerts.createdAt), asc(alerts.id));
const open = async () => (await all()).filter((a) => !a.resolved);
async function cycle() {
  await scheduleExpressCleanups(b.deps);
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > 100) throw new Error("boucle ?");
}
/** « Marquer comme traitée », à l'heure du banc. */
async function handle(id: string) {
  await data.alerts.markHandled(b.ctx.admin, id);
  await db().update(alerts).set({ resolvedAt: b.deps.now() }).where(eq(alerts.id, id));
}
async function broadcast(status: "cancelled" | "failed", clientId = b.ids.A) {
  const now = b.deps.now().getTime();
  const [e] = await db()
    .insert(expressBroadcasts)
    .values({ clientId, mediaId: visuel, status, startsAt: new Date(now - 30 * MIN), endsAt: new Date(now + 30 * MIN), xiboEventId: 40 })
    .returning();
  await db().insert(expressBroadcastScreens).values({ broadcastId: e!.id, screenId: b.ids.screen1 });
  return e!.id;
}

it("traitée puis toujours en échec : rien avant 24 h, une seule alerte ensuite, de nouveau 24 h après un second traitement ; fermée seule au retour", async () => {
  const id = await broadcast("cancelled");
  xiboRefuses();
  await cycle();
  await cycle();
  const first = await open();
  expect(first.length).toBeGreaterThan(0);
  // Alerte encore ouverte : les essais n'en ajoutent pas, même après des jours.
  advance(3 * EXPRESS_ALERT_REOPEN_AFTER_MS);
  await cycle();
  expect((await open()).map((a) => a.id)).toEqual(first.map((a) => a.id));

  let known = first.length;
  for (let round = 0; round < 2; round++) {
    for (const a of await open()) await handle(a.id);
    for (let i = 0; i < 3; i++) {
      advance(STEP);
      await cycle();
      expect(await open(), `tour ${round}, essai ${i}`).toEqual([]);
    }
    advance(EXPRESS_ALERT_REOPEN_AFTER_MS - 3 * STEP - MIN);
    await cycle();
    expect(await open(), `tour ${round}, juste avant 24 h`).toEqual([]);
    for (let i = 0; i < 3; i++) {
      advance(STEP);
      await cycle();
      const now = await open();
      expect(now, `tour ${round}, après 24 h, essai ${i}`).toHaveLength(1);
      // Même contenu que l'alerte traitée, e-mail à envoyer.
      expect(now[0]).toMatchObject({
        clientId: b.ids.A,
        type: "job_failed",
        details: { jobType: "sync_express", broadcastId: id },
        notifiedAt: null,
        notifyClaimedAt: null,
        handledByUserId: null,
      });
      expect(now[0]!.message).toBe(first.find((a) => a.targetId === now[0]!.targetId)!.message);
    }
    expect(await all()).toHaveLength(++known);
  }

  b.mock.clearFaults();
  advance(STEP);
  await cycle();
  expect(await open()).toEqual([]);
  expect((await all()).at(-1)).toMatchObject({ resolved: true, handledByUserId: null });
  advance(2 * EXPRESS_ALERT_REOPEN_AFTER_MS);
  await cycle();
  expect(await all()).toHaveLength(known);
});

it("diffusion « en échec » : c'est l'alerte du retrait qui revient (elle se ferme au retour), pas celle du lancement ; une alerte ouverte suffit", async () => {
  const id = await broadcast("failed");
  const at = new Date(b.deps.now().getTime() - 2 * HOUR);
  const [launch] = await db()
    .insert(jobs)
    .values({ type: "sync_express", clientId: b.ids.A, status: "failed", error: "Panne.", payload: { broadcastId: id }, createdAt: at, finishedAt: at })
    .returning();
  await db().insert(alerts).values({ clientId: b.ids.A, type: "job_failed", message: "lancement", targetType: "job", targetId: launch!.id, details: { jobId: launch!.id, jobType: "sync_express", broadcastId: id } });
  xiboRefuses();
  await cycle();
  const removal = (await open()).find((a) => a.targetId !== launch!.id)!;
  await handle(removal.id);
  // Alerte du lancement encore ouverte : pas de deuxième.
  advance(EXPRESS_ALERT_REOPEN_AFTER_MS + STEP);
  await cycle();
  expect((await open()).map((a) => a.targetId)).toEqual([launch!.id]);
  // Traitée elle aussi (après celle du retrait) : au prochain essai, celle du retrait revient.
  for (const a of await open()) await handle(a.id);
  advance(STEP);
  await cycle();
  expect((await open()).map((a) => a.targetId)).toEqual([removal.targetId]);
  b.mock.clearFaults();
  advance(STEP);
  await cycle();
  expect(await open()).toEqual([]);
});

it("fermée sans être traitée, ou traitée pour une autre diffusion ou un autre client : rien ne revient", async () => {
  const id = await broadcast("cancelled");
  xiboRefuses();
  await cycle();
  await cycle();
  const [mine] = await open();
  await db().update(alerts).set({ resolved: true, resolvedAt: b.deps.now() });
  const values = { type: "job_failed", message: "x", targetType: "job", resolved: true, resolvedAt: b.deps.now(), handledByUserId: b.ids.admin };
  await db().insert(alerts).values([
    { ...values, clientId: b.ids.A, targetId: "autre", details: { jobId: "autre", jobType: "sync_express", broadcastId: "autre" } },
    { ...values, clientId: b.ids.B, targetId: mine!.targetId, details: { ...mine!.details, broadcastId: id } },
  ]);
  advance(2 * EXPRESS_ALERT_REOPEN_AFTER_MS);
  await cycle();
  expect(await open()).toEqual([]);
});

it("plus de 100 fins à traiter : les plus anciennes d'abord (puis par identifiant), le reste au passage suivant", async () => {
  const now = b.deps.now().getTime();
  // Insérées de la plus récente à la plus ancienne ; les trois dernières finissent au même instant.
  const ends = Array.from({ length: 103 }, (_, i) => ({ id: `t88-${String(i).padStart(3, "0")}`, endsAt: new Date(now - HOUR + Math.min(i, 100) * 1_000) }));
  await db().insert(expressBroadcasts).values(
    ends.toReversed().map(({ id, endsAt }) => ({ id, clientId: b.ids.A, mediaId: visuel, status: "active" as const, startsAt: new Date(endsAt.getTime() - HOUR), endsAt })),
  );
  const planned = async () => new Set((await db().select().from(jobs).where(eq(jobs.type, "sync_express"))).map((j) => j.payload.broadcastId));
  expect(await scheduleExpressCleanups(b.deps)).toBe(100);
  const done = await planned();
  expect(ends.filter((e) => !done.has(e.id)).map((e) => e.id)).toEqual(["t88-100", "t88-101", "t88-102"]);
  expect(await scheduleExpressCleanups(b.deps)).toBe(3);
  expect((await planned()).size).toBe(103);
});
