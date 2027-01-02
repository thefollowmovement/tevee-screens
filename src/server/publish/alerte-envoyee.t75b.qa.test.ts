// QA T75b : publication ratée, « l'équipe Tevee est prévenue ». Anciennes alertes du
// même écran, e-mail regroupé, envoi qui traîne, alerte trop vieille, gérant, client voisin.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createDataAccess, NotFoundError, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { getPublicationState } from "@/server/publish";
import { openJobFailedAlert, resolveJobAlerts } from "@/worker/alerts";
import { createAlertNotifier, NOTIFY_MAX_AGE_MS } from "@/worker/notify";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";

const MIN = 60_000;
const TOLD = "l'équipe Tevee est prévenue";
const CONTACT = "si cela continue, contactez l'équipe Tevee";
let b: Bench;
let data: DataAccess;
let offset = 0;
beforeEach(async () => {
  offset = 0;
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const advance = (ms: number) => b.shift((offset += ms));
const config = readAlertEmailConfig({ ALERT_SMTP_URL: "smtp://127.0.0.1:2525", ALERT_EMAIL_TO: "equipe@example.com", ALERT_EMAIL_FROM: "tevee@example.com" });
const notifier = (send: () => Promise<{ rejected: string[] } | void>, sendTimeoutMs?: number) => createAlertNotifier({ config, mailer: { send }, sendTimeoutMs });
async function fail(screenId = b.ids.screen1, clientId = b.ids.A) {
  const [job] = await b.handle.db
    .insert(jobs)
    .values({ clientId, type: "publish", status: "failed", payload: { screenId }, error: "panne", createdAt: b.deps.now() })
    .returning();
  await openJobFailedAlert(b.deps, job!, "panne");
  return job!;
}
const said = async (ctx: AccessContext = b.ctx.a, screenId = b.ids.screen1) => (await getPublicationState(ctx, screenId, data)).message;

it("e-mail parti pour l'échec d'hier sur le même écran, pas pour celui-ci (trop vieux pour partir) : pas de promesse", async () => {
  await fail();
  await notifier(async () => undefined).run(b.deps);
  expect(await said()).toContain(TOLD);
  advance(60 * MIN);
  await fail();
  expect(await said()).toContain(CONTACT);
  // Worker arrêté plus d'un jour : cette alerte ne partira plus jamais.
  advance(NOTIFY_MAX_AGE_MS + MIN);
  expect(await notifier(async () => undefined).run(b.deps)).toEqual({ sent: 0 });
  expect(await said()).toContain(CONTACT);
});

it("e-mail regroupé de deux clients, une adresse sur deux refusée : chacun lit « prévenue » pour la sienne ; fermée ensuite, c'est toujours vrai", async () => {
  const mine = await fail();
  const theirs = await fail(b.ids.screen2, b.ids.B);
  expect(await notifier(async () => ({ rejected: ["absent@example.com"] })).run(b.deps)).toEqual({ sent: 2 });
  expect(await said()).toContain(TOLD);
  expect(await said(b.ctx.b, b.ids.screen2)).toContain(TOLD);
  expect([await data.alerts.jobAlertEmailed(b.ctx.a, theirs.id), await data.alerts.jobAlertEmailed(b.ctx.b, mine.id)]).toEqual([false, false]);
  await expect(said(b.ctx.a, b.ids.screen2)).rejects.toThrow(NotFoundError);
  await resolveJobAlerts(b.deps, mine);
  expect((await b.handle.db.select().from(alerts).where(eq(alerts.targetId, mine.id)))[0]!.resolved).toBe(true);
  expect(await said()).toContain(TOLD);
});

it("serveur d'e-mail trop lent : rien n'est promis tant que l'envoi n'a pas abouti", async () => {
  await fail();
  let accept: () => void = () => undefined;
  const slow = notifier(() => new Promise<void>((resolve) => {
    accept = resolve;
  }), 20);
  expect(await slow.run(b.deps)).toEqual({ sent: 0 });
  expect((await b.handle.db.select().from(alerts))[0]).toMatchObject({ notifiedAt: null });
  expect((await b.handle.db.select().from(alerts))[0]!.notifyClaimedAt).not.toBeNull();
  expect(await said()).toContain(CONTACT);
  accept();
  for (let i = 0; i < 200 && (await b.handle.db.select().from(alerts))[0]!.notifiedAt === null; i++) await new Promise((r) => setTimeout(r, 10));
  expect(await said()).toContain(TOLD);
});

it("gérant du restaurant de l'écran : même réponse que le franchisé ; gérant d'ailleurs : écran introuvable", async () => {
  await b.handle.db.update(screens).set({ restaurantId: b.ids.restaurantA }).where(eq(screens.id, b.ids.screen1));
  await fail();
  const manager: AccessContext = { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] };
  expect(await said(manager)).toContain(CONTACT);
  await notifier(async () => undefined).run(b.deps);
  expect(await said(manager)).toContain(TOLD);
  await expect(said({ ...b.ctx.a, restaurantIds: [b.ids.restaurantB] })).rejects.toThrow(NotFoundError);
});

it("identifiant de tâche vide ou bizarre : refus ou non, jamais oui ; une publication réussie ne parle pas de l'équipe", async () => {
  const job = await fail();
  await notifier(async () => undefined).run(b.deps);
  for (const id of ["", "' OR 1=1 --", "%", job.id.toUpperCase() + "x"]) {
    expect(await data.alerts.jobAlertEmailed(b.ctx.a, id).catch(() => false)).toBe(false);
  }
  advance(MIN);
  await b.handle.db.insert(jobs).values({ clientId: b.ids.A, type: "publish", status: "succeeded", payload: { screenId: b.ids.screen1 }, createdAt: b.deps.now() });
  expect((await said()) ?? "").not.toMatch(/équipe Tevee/);
});
