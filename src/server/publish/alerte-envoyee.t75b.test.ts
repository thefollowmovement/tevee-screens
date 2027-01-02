// T75b : publication ratée, « l'équipe Tevee est prévenue » seulement si
// l'e-mail de CETTE alerte est parti. Vraie alerte (worker), vrai notificateur,
// faux transport. Rien d'autre qu'un oui ou un non ne sort de la garde.
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createDataAccess, NotFoundError, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, restaurants } from "@/server/db/schema";
import { getPublicationState, getScreenContent } from "@/server/publish";
import { openJobFailedAlert } from "@/worker/alerts";
import { createAlertNotifier } from "@/worker/notify";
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
function notifier(send: () => Promise<void>) {
  const config = readAlertEmailConfig({ ALERT_SMTP_URL: "smtp://127.0.0.1:2525", ALERT_EMAIL_TO: "equipe@example.com", ALERT_EMAIL_FROM: "tevee@example.com" });
  return createAlertNotifier({ config, mailer: { send } });
}
/** Publication ratée et son alerte, comme le worker les écrit. */
async function fail(withAlert = true) {
  const [job] = await b.handle.db
    .insert(jobs)
    .values({ clientId: b.ids.A, type: "publish", status: "failed", payload: { screenId: b.ids.screen1 }, error: "panne", createdAt: b.deps.now() })
    .returning();
  if (withAlert) await openJobFailedAlert(b.deps, job!, "panne");
  return job!.id;
}
const said = async (ctx: AccessContext = b.ctx.a) => {
  const { message } = await getPublicationState(ctx, b.ids.screen1, data);
  expect((await getScreenContent(ctx, b.ids.screen1, data)).publication.message).toBe(message);
  return message;
};

it("pas encore envoyé, puis refusé, puis parti ; une panne d'e-mail plus tard n'y change rien", async () => {
  await fail();
  expect(await said()).toContain(CONTACT);
  let refuse = true;
  const mails = notifier(async () => {
    if (refuse) throw new Error("535 refus factice");
  });
  expect(await mails.run(b.deps)).toEqual({ sent: 0 });
  expect(await said()).toContain(CONTACT);
  refuse = false;
  advance(2 * MIN);
  expect(await mails.run(b.deps)).toEqual({ sent: 1 });
  expect(await said()).toContain(TOLD);

  // Publication suivante, ratée pendant que le serveur d'e-mail refuse : rien n'est parti pour ELLE.
  refuse = true;
  advance(MIN);
  await fail();
  await mails.run(b.deps);
  expect(await said()).toContain(CONTACT);
});

it("les e-mails marchent, mais aucune alerte pour cette publication (ou celle d'une autre tâche) : pas de promesse", async () => {
  const other = await fail();
  await notifier(async () => undefined).run(b.deps);
  expect(await data.alerts.jobAlertEmailed(b.ctx.a, other)).toBe(true);
  advance(MIN);
  await fail(false);
  expect(await said()).toContain(CONTACT);
});

it("isolation : un autre client, un gérant d'un autre restaurant et un contexte sans client n'apprennent rien", async () => {
  const id = await fail();
  await notifier(async () => undefined).run(b.deps);
  const [elsewhere] = await b.handle.db.insert(restaurants).values({ clientId: b.ids.A, name: "Annexe" }).returning();
  const ask = (ctx: AccessContext) => data.alerts.jobAlertEmailed(ctx, id);
  for (const ctx of [b.ctx.a, { ...b.ctx.admin, actingAsClientId: b.ids.A }, b.ctx.admin]) expect(await ask(ctx)).toBe(true);
  for (const ctx of [b.ctx.b, { ...b.ctx.admin, actingAsClientId: b.ids.B }, { ...b.ctx.a, restaurantIds: [elsewhere!.id] }]) {
    expect(await ask(ctx)).toBe(false);
  }
  await expect(ask({ ...b.ctx.a, clientId: null } as unknown as AccessContext)).rejects.toThrow();
  await expect(getPublicationState(b.ctx.b, b.ids.screen1, data)).rejects.toThrow(NotFoundError);
  // Alerte réservée à l'équipe Tevee : pas même un « oui ».
  await b.handle.db.update(alerts).set({ adminOnly: true });
  expect(await ask(b.ctx.a)).toBe(false);
});
