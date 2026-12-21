// QA T88 : retrait d'une diffusion express refusé sans fin. Fin naturelle,
// e-mail réellement renvoyé, deux workers à la fois, alerte d'un autre client
// ou sur une autre diffusion, relance à la main entre-temps, fermeture seule
// puis nouveau silence. Et `scheduleExpressCleanups` : ordre entre clients.
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { alerts, expressBroadcasts, expressBroadcastScreens, jobs, media, screens } from "@/server/db/schema";
import { cancelExpressBroadcast } from "@/server/express/service";
import { EXPRESS_ALERT_REOPEN_AFTER_MS, openJobFailedAlert } from "./alerts";
import { EXPRESS_RETRY_DELAY_MS, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { createAlertNotifier, type AlertMail } from "./notify";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;
const STEP = EXPRESS_RETRY_DELAY_MS + 1_000;
const DAY = EXPRESS_ALERT_REOPEN_AFTER_MS;

let b: Bench;
let data: DataAccess;
let offset = 0;
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();
const advance = (ms: number) => b.shift((offset += ms));

beforeEach(async () => {
  offset = 0;
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(db());
  await db().update(screens).set({ xiboDisplayGroupId: 901 }).where(eq(screens.id, b.ids.screen1));
  await db().update(screens).set({ xiboDisplayGroupId: 902 }).where(eq(screens.id, b.ids.screen2));
  for (const key of ["A", "B"] as const) {
    const [row] = await db()
      .insert(media)
      .values({ clientId: b.ids[key], name: "Promo", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: key === "A" ? 950 : 951 })
      .returning();
    visuel[key] = row!.id;
  }
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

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
  await db().update(alerts).set({ resolvedAt: now() }).where(eq(alerts.id, id));
}
async function handleAll() {
  for (const a of await open()) await handle(a.id);
}
async function broadcast(status: "active" | "cancelled" | "failed", key: "A" | "B" = "A", endsIn = 30 * MIN) {
  const at = now().getTime();
  const [e] = await db()
    .insert(expressBroadcasts)
    .values({
      clientId: b.ids[key],
      mediaId: visuel[key],
      status,
      startsAt: new Date(at - HOUR),
      endsAt: new Date(at + endsIn),
      xiboEventId: key === "A" ? 40 : 41,
    })
    .returning();
  await db().insert(expressBroadcastScreens).values({ broadcastId: e!.id, screenId: key === "A" ? b.ids.screen1 : b.ids.screen2 });
  return e!.id;
}
/** Retrait raté une première fois, puis un essai automatique : une alerte ouverte. */
async function refused(id: string) {
  xiboRefuses();
  await cycle();
  advance(STEP);
  await cycle();
  const mine = (await open()).filter((a) => a.details.broadcastId === id);
  expect(mine.length).toBeGreaterThan(0);
  return mine;
}

describe("QA T88 : l'alerte d'un retrait toujours refusé revient", () => {
  it("fin naturelle (pas une annulation) : e-mail au premier échec, puis un seul nouvel e-mail 24 h après « traitée »", async () => {
    const id = await broadcast("active", "A", -MIN);
    const mails: AlertMail[] = [];
    const notifier = createAlertNotifier({
      config: readAlertEmailConfig({
        ALERT_SMTP_URL: "smtp://localhost:2525",
        ALERT_EMAIL_TO: "equipe@example.com",
        ALERT_EMAIL_FROM: "tevee@example.com",
      }),
      mailer: { send: async (mail) => void mails.push(mail) },
    });
    const first = await refused(id);
    await notifier.run(b.deps);
    expect(mails).toHaveLength(1);
    await handleAll();
    for (let i = 0; i < 3; i++) {
      advance(STEP);
      await cycle();
      await notifier.run(b.deps);
    }
    expect(mails).toHaveLength(1);
    advance(DAY);
    for (let i = 0; i < 4; i++) {
      await cycle();
      await notifier.run(b.deps);
      advance(STEP);
    }
    const back = await open();
    expect(back).toHaveLength(1);
    expect(back[0]).toMatchObject({ clientId: b.ids.A, level: first[0]!.level, adminOnly: first[0]!.adminOnly, handledByUserId: null });
    expect(back[0]!.notifiedAt).not.toBeNull();
    expect(mails).toHaveLength(2);

    b.mock.clearFaults();
    await cycle();
    expect(await open()).toEqual([]);
    const [row] = await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id));
    expect(row).toMatchObject({ status: "ended", xiboEventId: null });
    const known = (await all()).length;
    advance(2 * DAY);
    await cycle();
    await notifier.run(b.deps);
    expect(await all()).toHaveLength(known);
    expect(mails).toHaveLength(2);
  });

  it("deux workers voient l'échec en même temps : une seule alerte ouverte", async () => {
    const id = await broadcast("cancelled");
    await refused(id);
    await handleAll();
    const known = (await all()).length;
    advance(DAY + MIN);
    const job = { id: "essai", type: "sync_express" as const, clientId: b.ids.A, payload: { broadcastId: id, afterFailure: true, autoRetry: true } };
    await Promise.all(Array.from({ length: 5 }, () => openJobFailedAlert(b.deps, job, "Panne.")));
    expect(await open()).toHaveLength(1);
    expect(await all()).toHaveLength(known + 1);
    expect(b.logs.filter((l) => l.level === "error" && l.message.includes("alerte"))).toEqual([]);
  });

  it("chaque client a sa propre alerte : traiter celle de A ne fait revenir que celle de A, même si une alerte de B cite sa diffusion", async () => {
    const [idA, idB] = [await broadcast("cancelled"), await broadcast("cancelled", "B")];
    xiboRefuses();
    await cycle();
    advance(STEP);
    await cycle();
    const ofB = (await open()).filter((a) => a.clientId === b.ids.B);
    expect(ofB.length).toBeGreaterThan(0);
    for (const a of (await open()).filter((x) => x.clientId === b.ids.A)) await handle(a.id);
    advance(DAY + MIN);
    // Alertes trompeuses de B sur la diffusion de A : une ouverte, une traitée à l'instant.
    const trap = { clientId: b.ids.B, type: "job_failed", message: "texte de B", targetType: "job", details: { jobType: "sync_express", broadcastId: idA } };
    await db().insert(alerts).values([
      { ...trap, targetId: "piege-1" },
      { ...trap, targetId: "piege-2", resolved: true, resolvedAt: now(), handledByUserId: b.ids.admin },
    ]);
    await cycle();
    const ofA = (await open()).filter((a) => a.clientId === b.ids.A);
    expect(ofA).toHaveLength(1);
    expect(ofA[0]!.details.broadcastId).toBe(idA);
    expect(ofA[0]!.message).not.toContain("texte de B");
    expect((await open()).filter((a) => a.details.broadcastId === idB).map((a) => a.id)).toEqual(ofB.map((a) => a.id));
  });

  it("arrêt redemandé à la main après « traitée » : son échec alerte tout de suite, et le délai repart de ce dernier traitement", async () => {
    const id = await broadcast("cancelled");
    await refused(id);
    await handleAll();
    advance(HOUR);
    await cancelExpressBroadcast(b.ctx.admin, id, { data, now: now() });
    await cycle();
    expect(await open()).toHaveLength(1);
    advance(20 * HOUR);
    await handleAll();
    // Plus de 24 h après le premier traitement, moins de 24 h après le second.
    advance(10 * HOUR);
    await cycle();
    expect(await open()).toEqual([]);
    advance(15 * HOUR);
    await cycle();
    expect(await open()).toHaveLength(1);
  });

  it("alerte fermée seule par la réussite, jamais traitée : aucun retour, même bien plus tard", async () => {
    const id = await broadcast("cancelled");
    await refused(id);
    b.mock.clearFaults();
    advance(STEP);
    await cycle();
    expect(await open()).toEqual([]);
    const known = await all();
    expect(known.every((a) => a.handledByUserId === null)).toBe(true);
    xiboRefuses();
    advance(3 * DAY);
    await cycle();
    expect(await all()).toHaveLength(known.length);
  });

  it("alerte ouverte d'une autre diffusion du même client : n'empêche pas le retour", async () => {
    const id = await broadcast("cancelled");
    await refused(id);
    await handleAll();
    await db().insert(alerts).values({
      clientId: b.ids.A, type: "job_failed", message: "autre", targetType: "job", targetId: "autre", details: { jobType: "sync_express", broadcastId: "autre" },
    });
    advance(DAY + MIN);
    await cycle();
    expect((await open()).filter((a) => a.details.broadcastId === id)).toHaveLength(1);
  });
});

it("QA T88 : plus de 100 fins chez deux clients : ordre commun par date de fin, aucun client ne passe devant", async () => {
  const at = now().getTime();
  // Pairs chez A, impairs chez B ; annulées et finies mêlées ; insérées dans le désordre.
  const rows = Array.from({ length: 130 }, (_, i) => ({
    id: `qa88-${String((i * 37) % 130).padStart(3, "0")}`,
    rank: (i * 37) % 130,
  }));
  await db().insert(expressBroadcasts).values(
    rows.map(({ id, rank }) => ({
      id,
      clientId: rank % 2 ? b.ids.B : b.ids.A,
      mediaId: rank % 2 ? visuel.B : visuel.A,
      status: rank % 3 ? ("active" as const) : ("failed" as const),
      startsAt: new Date(at - 5 * HOUR),
      endsAt: new Date(at - 3 * HOUR + rank * 1_000),
    })),
  );
  expect(await scheduleExpressCleanups(b.deps)).toBe(100);
  const planned = async () => (await db().select().from(jobs).where(eq(jobs.type, "sync_express"))).map((j) => String(j.payload.broadcastId)).toSorted();
  const expected = rows.map((r) => r.id).toSorted();
  expect(await planned()).toEqual(expected.slice(0, 100));
  expect(await scheduleExpressCleanups(b.deps)).toBe(30);
  expect(await planned()).toEqual(expected);
  expect(await scheduleExpressCleanups(b.deps)).toBe(0);
});
