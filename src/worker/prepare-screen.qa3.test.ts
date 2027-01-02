// T06a — tests QA, tour 3 : message neutre côté client, détail technique
// seulement dans l'alerte admin (événement partagé, réponse Xibo sans
// `displayGroups`), en attribution comme en libération. Personne d'autre que
// l'équipe Tevee (hors « espace client ») ne voit le détail.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE, type XiboClient } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { EVENTS_WITHOUT_GROUPS, PREPARATION_BLOCKED, PREPARE_SCREEN_ALERT } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
}, 60_000);
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const opts = () => ({ data, storageDir: b.deps.config.storageDir });
const adminAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));

async function runUntilDone(jobId: string, maxRuns = 10) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepare(screenId: string, clientId: string, name: string) {
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, opts());
  const done = await runUntilDone(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return screen(screenId);
}

/** Écran 1 (A, nom « Vitrine Comptoir ») avec un événement de A ; écran 3 (A) préparé. */
async function setup() {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine Comptoir");
  const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  const event = await b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: s1.xiboCampaignId!,
    displayGroupIds: [s1.xiboDisplayGroupId!],
    isPriority: 1,
    fromDt: "2026-12-01 08:00:00",
    toDt: "2026-12-01 20:00:00",
  });
  return { s1, s3, event };
}

function share(eventId: number, groupId: number) {
  b.mock.state.events.get(eventId)!.displayGroupIds.push(groupId);
}

function dropDisplayGroups() {
  const real = b.deps.xibo;
  b.deps.xibo = new Proxy(real, {
    get(target, prop) {
      if (prop === "listScheduleEvents") {
        return (async (filter: Parameters<XiboClient["listScheduleEvents"]>[0]) =>
          (await real.listScheduleEvents(filter)).map((e) => ({ ...e, displayGroups: undefined }))) as XiboClient["listScheduleEvents"];
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Tout ce qu'un contexte non admin global peut lire sur la tâche et les alertes. */
async function visibleTo(ctx: AccessContext, jobId: string) {
  const own = await data.jobs.list(ctx);
  const theJob = own.find((j) => j.id === jobId);
  return { text: JSON.stringify({ jobs: own, alerts: await data.alerts.list(ctx) }), theJob, alertCount: (await data.alerts.list(ctx)).length };
}

const CASES = [
  ["événement partagé", "assign"],
  ["événement partagé", "release"],
  ["réponse sans displayGroups", "assign"],
  ["réponse sans displayGroups", "release"],
] as const;

describe("QA3 — message neutre pour le client, détail dans l'alerte admin", () => {
  it.each(CASES)("%s (%s)", async (kind, mode) => {
    const { s1, s3, event } = await setup();
    if (kind === "événement partagé") share(event.eventId, s3.xiboDisplayGroupId!);
    else dropDisplayGroups();

    const { job: j } =
      mode === "assign"
        ? await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Comptoir B", opts())
        : await unassignScreen(b.ctx.admin, s1.id, opts());
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(PREPARATION_BLOCKED);
    expect(done.attempts).toBe(0);
    expect(b.mock.state.events.has(event.eventId)).toBe(true);

    // Côté client (A, B) et admin « dans l'espace » d'un client : message neutre, aucun détail, aucune alerte.
    const actingAsA: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    const actingAsB: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.B };
    for (const ctx of [b.ctx.a, b.ctx.b, actingAsA, actingAsB]) {
      const v = await visibleTo(ctx, j.id);
      expect(v.alertCount).toBe(0);
      expect(v.text).not.toContain(EVENTS_WITHOUT_GROUPS);
      expect(v.text).not.toMatch(/n° \d/);
      expect(v.text).not.toContain(`${event.eventId},`);
      expect(v.text).not.toMatch(/displayGroups|groupe n°|retirez cet écran/);
    }
    // B voit sa tâche (attribution) avec le message neutre ; la libération n'est visible d'aucun client.
    const ofB = (await visibleTo(b.ctx.b, j.id)).theJob;
    if (mode === "assign") expect(ofB?.error).toBe(PREPARATION_BLOCKED);
    else expect(ofB).toBeUndefined();
    expect((await visibleTo(b.ctx.a, j.id)).theJob).toBeUndefined();

    // L'équipe Tevee : une alerte critique, sans client, avec le détail utile.
    const found = await adminAlerts();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ clientId: null, level: "critical", resolved: false });
    expect(found[0]!.message).toContain(`[tâche ${j.id}]`);
    expect(found[0]!.message).toContain(String(event.eventId));
    expect(found[0]!.message).toContain("écran Xibo n° 1");
    if (kind === "réponse sans displayGroups") expect(found[0]!.message).toContain(EVENTS_WITHOUT_GROUPS);
    else expect(found[0]!.message).toMatch(/retirez cet écran/);
    const listedForAdmin = await data.alerts.list(b.ctx.admin);
    expect(listedForAdmin.map((a) => a.id)).toContain(found[0]!.id);
  });

  it("deux préparations bloquées de suite : une alerte par tâche (pas de doublon, pas d'alerte perdue)", async () => {
    const { s1, s3, event } = await setup();
    share(event.eventId, s3.xiboDisplayGroupId!);
    const { job: j1 } = await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Comptoir B", opts());
    await runUntilDone(j1.id);
    const { job: j2 } = await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Comptoir B", opts());
    expect((await runUntilDone(j2.id)).error).toBe(PREPARATION_BLOCKED);
    const found = await adminAlerts();
    expect(found).toHaveLength(2);
    expect(found.map((a) => a.message.slice(0, a.message.indexOf("]") + 1)).sort()).toEqual([`[tâche ${j1.id}]`, `[tâche ${j2.id}]`].sort());
  });
});
