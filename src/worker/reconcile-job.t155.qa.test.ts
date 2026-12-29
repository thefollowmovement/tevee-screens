// QA T155 — « Revérifier » sur l'écran d'un client désactivé (T32) dont l'arrêt
// d'une campagne a échoué, à côté d'un autre client actif dont la pause d'une
// campagne a échoué (T103). Vérifie que rien ne passe d'un client à l'autre :
// ni le nom de campagne dans le résultat de « Revérifier », ni dans les écarts
// de la page « Écarts avec Xibo », en français et en anglais ; et que la
// carte du client actif cite bien son nom entre guillemets à insécables.
// Banc : PGlite + Xibo simulé. Aucune date fixe (règle T38).
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translateAdmin } from "@/i18n/admin";
import { loadDriftsPage } from "@/server/admin/drifts";
import { setClientActive } from "@/server/admin/management";
import { parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createCampaign, pauseCampaign } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const DAY = 86_400_000;
const NB = "\u00a0";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  await prepare(b.ids.screen2, b.ids.B, "Comptoir");
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(maxRuns = 120) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

const day = (d: number) => new Date(b.deps.now().getTime() + d * DAY).toISOString().slice(0, 10);

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
}

async function addCampaign(name: string, ctx: AccessContext, clientId: string, screenId: string) {
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "visuel",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name: "Visuel", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  const { campaign } = await createCampaign(
    ctx,
    {
      name,
      frequency: "daily",
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: day(0),
      endDate: day(30),
      mode: "replace",
      mediaIds: [row!.id],
      screenIds: [screenId],
    },
    { data, now: b.deps.now() },
  );
  await runAll();
  return campaign.id;
}

const syncJobs = (campaignId: string) =>
  b.handle.db
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "sync_campaign"), sql`${jobs.payload} ->> 'campaignId' = ${campaignId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id));

const markFailed = (jobId: string) =>
  b.handle.db
    .update(jobs)
    .set({ status: "failed", error: "Xibo injoignable.", finishedAt: b.deps.now() })
    .where(eq(jobs.id, jobId));

async function reverify(screenId: string) {
  const { job } = await data.jobs.requestReconcile(b.ctx.admin, screenId);
  await runAll();
  const [row] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
  return row!;
}

const openAlertsOf = async (screenId: string) =>
  (await b.handle.db.select().from(alerts).where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))).filter(
    (a) => a.details.screenId === screenId,
  );

/**
 * A (écran 1) : « Happy hour », puis A désactivé et la tâche d'arrêt échoue.
 * B (écran 2) : « Croissants B », pause demandée et sa tâche échoue.
 */
async function scenario() {
  const happy = await addCampaign("Happy hour", b.ctx.a, b.ids.A, b.ids.screen1);
  const croissants = await addCampaign("Croissants B", b.ctx.b, b.ids.B, b.ids.screen2);
  const { job } = await pauseCampaign(b.ctx.b, croissants, { data });
  await markFailed(job.id);

  await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
  const [stop] = await syncJobs(happy);
  expect(stop!.status).toBe("pending");
  await markFailed(stop!.id);
  await runAll();
  expect((await syncJobs(happy))[0]!.status).toBe("failed");
  expect((await syncJobs(croissants))[0]!.status).toBe("failed");
  return { happy, croissants };
}

describe("T155 QA — client désactivé à côté d'un client actif : rien ne passe de l'un à l'autre", () => {
  it("résultats : écran de A = 1 écart sans nom ; écran de B = partielle nommée « Croissants B » seulement", async () => {
    const { happy, croissants } = await scenario();
    const checkA = await reverify(b.ids.screen1);
    const checkB = await reverify(b.ids.screen2);
    expect(checkA.clientId).toBe(b.ids.A);
    expect(checkB.clientId).toBe(b.ids.B);
    expect(parseReconcileResult(checkA.payload)).toEqual({ outcome: "checked", drifts: 1 });
    expect(parseReconcileResult(checkB.payload)).toEqual({ outcome: "checked", drifts: 0, partial: true, campaigns: ["Croissants B"] });

    const alertsA = await openAlertsOf(b.ids.screen1);
    expect(alertsA.map((a) => a.details)).toEqual([
      expect.objectContaining({ kind: "inactive_client_still_showing", campaignId: happy, campaignName: "Happy hour" }),
    ]);
    expect(JSON.stringify(alertsA)).not.toContain("Croissants");
    expect(JSON.stringify(alertsA)).not.toContain(croissants);
    expect(alertsA.every((a) => a.clientId === b.ids.A)).toBe(true);
    const alertsB = await openAlertsOf(b.ids.screen2);
    expect(JSON.stringify(alertsB)).not.toContain("Happy hour");
    expect(JSON.stringify(alertsB)).not.toContain(happy);

    for (const locale of ["fr", "en"] as const) {
      for (const showCampaigns of [true, false]) {
        const a = reconcileCheckView(checkA, b.deps.now(), locale, { showCampaigns });
        expect(a.state).toBe("drifts");
        expect(a.text).not.toMatch(/Croissants|Happy hour|[«“]/);
      }
      const named = reconcileCheckView(checkB, b.deps.now(), locale, { showCampaigns: true });
      expect(named.state).toBe("partial");
      expect(named.text).toContain(locale === "fr" ? `«${NB}Croissants B${NB}»` : "“Croissants B”");
      expect(named.text).not.toContain("Happy hour");
      const hidden = reconcileCheckView(checkB, b.deps.now(), locale, { showCampaigns: false });
      expect(hidden.state).toBe("partial");
      expect(hidden.text).not.toMatch(/Croissants|Happy hour|[«“]/);
    }
  });

  it("page « Écarts avec Xibo » (FR et EN) : chaque carte ne montre que son client ; guillemets de la langue", async () => {
    await scenario();
    await reverify(b.ids.screen1);
    await reverify(b.ids.screen2);
    for (const locale of ["fr", "en"] as const) {
      const page = await loadDriftsPage(b.ctx.admin, b.deps.now(), { data, locale });
      const card = (id: string) => page.groups.find((g) => g.screenId === id)!;
      const a = card(b.ids.screen1);
      const bb = card(b.ids.screen2);
      // Carte de A : l'écart « client désactivé », le nom seulement dans le message technique ; rien de B.
      expect(a.drifts.map((d) => d.text)).toEqual([translateAdmin(locale, "admin.drift.inactive_client_still_showing")]);
      expect(a.drifts[0]!.technical).toContain("Happy hour");
      expect(JSON.stringify(a)).not.toContain("Croissants");
      expect(a.check!.text).not.toContain("Happy hour");
      // Carte de B : partielle nommée, jamais A.
      expect(bb.check!.text).toContain(locale === "fr" ? `«${NB}Croissants B${NB}»` : "“Croissants B”");
      if (locale === "fr") expect(bb.check!.text).not.toMatch(/« | »/);
      else expect(bb.check!.text).not.toContain(NB + "“");
      expect(JSON.stringify(bb)).not.toContain("Happy hour");
    }
  });

  it("données incohérentes : passage de B enregistré sur le groupe de l'écran de A désactivé → jamais cité pour A", async () => {
    const { croissants } = await scenario();
    const [screen1] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
    // Une copie du passage de B, posée dans Xibo sur le groupe de l'écran de A et
    // enregistrée par erreur au nom de la campagne de B sur ce groupe.
    const [recordedB] = await b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, croissants));
    const original = b.mock.state.events.get(recordedB!.xiboEventId)!;
    expect(original).toBeDefined();
    const copyId = nextId(b.mock.state, "event");
    b.mock.state.events.set(copyId, { ...original, eventId: copyId, displayGroupIds: [screen1!.xiboDisplayGroupId!] });
    await b.handle.db
      .insert(campaignXiboEvents)
      .values({ campaignId: croissants, displayGroupId: screen1!.xiboDisplayGroupId!, xiboEventId: copyId });

    const checkA = await reverify(b.ids.screen1);
    const result = parseReconcileResult(checkA.payload);
    expect(result?.outcome).toBe("checked");
    expect(JSON.stringify(result)).not.toContain("Croissants");
    expect(JSON.stringify(await openAlertsOf(b.ids.screen1))).not.toContain("Croissants");
    for (const locale of ["fr", "en"] as const) {
      const page = await loadDriftsPage(b.ctx.admin, b.deps.now(), { data, locale });
      const a = page.groups.find((g) => g.screenId === b.ids.screen1)!;
      expect(JSON.stringify(a)).not.toContain("Croissants");
    }
  });
});
