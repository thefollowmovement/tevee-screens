// QA T103 (tour 2) — la carte d'un écran sur « Écarts avec Xibo » ne cite les
// noms de campagnes d'une revérification que si elle a été faite pour le
// client ACTUEL de l'écran. Cas : écran réattribué de A à B puis rendu à A,
// nouvelle revérification pour B, écran introuvable, tâche sans client.
// Banc : PGlite + Xibo simulé. Aucune date fixe : tout est calculé depuis
// l'horloge du banc (règle T38).
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { buildDriftGroups, loadDriftsPage } from "@/server/admin/drifts";
import { parseReconcileResult, reconcileCheckView } from "@/server/admin/reconcile-check";
import { createDataAccess, type AccessContext, type DataAccess, type Job } from "@/server/auth";
import { createCampaign, pauseCampaign } from "@/server/campaigns/service";
import { campaignScreens, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const DAY = 86_400_000;

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  await prepare(b.ids.screen1, b.ids.A, "Vitrine");
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

const day = (d: number) => new Date(b.deps.now().getTime() + d * DAY).toISOString().slice(0, 10);

/** Écran libéré puis attribué à `clientId` et préparé dans le Xibo simulé. */
async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
}

/** Réattribution : liens des campagnes de l'ancien client retirés d'abord (comme le test du développeur). */
async function reassign(screenId: string, clientId: string, name: string) {
  await b.handle.db.delete(campaignScreens).where(eq(campaignScreens.screenId, screenId));
  await prepare(screenId, clientId, name);
  const [screen] = await b.handle.db.select().from(screens).where(eq(screens.id, screenId));
  expect(screen!.clientId).toBe(clientId);
}

async function addMedia(clientId: string): Promise<string> {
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
  return row!.id;
}

async function addCampaign(name: string, ctx: AccessContext, clientId: string): Promise<string> {
  const mediaId = await addMedia(clientId);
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
      mediaIds: [mediaId],
      screenIds: [b.ids.screen1],
    },
    { data, now: b.deps.now() },
  );
  await runAll();
  return campaign.id;
}

/** Pause demandée, mais sa tâche `sync_campaign` échoue : le passage reste dans Xibo. */
async function pauseFails(campaignId: string, ctx: AccessContext) {
  const { job } = await pauseCampaign(ctx, campaignId, { data });
  await b.handle.db
    .update(jobs)
    .set({ status: "failed", error: "Xibo injoignable.", finishedAt: b.deps.now() })
    .where(eq(jobs.id, job.id));
}

async function reverify(): Promise<Job> {
  const { job } = await data.jobs.requestReconcile(b.ctx.admin, b.ids.screen1);
  await runAll();
  const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
  return done!;
}

const card = async (locale: "fr" | "en" = "fr") =>
  (await loadDriftsPage(b.ctx.admin, b.deps.now(), { data, locale })).groups.find((g) => g.screenId === b.ids.screen1);

const lastReconcile = async () =>
  (
    await b.handle.db
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "reconcile"), sql`${jobs.payload} ->> 'screenId' = ${b.ids.screen1}`))
      .orderBy(desc(jobs.createdAt), desc(jobs.id))
      .limit(1)
  )[0]!;

/** Tâche `reconcile` « partielle, Happy hour » faite pour A (point de départ de plusieurs cas). */
async function partialForA(): Promise<Job> {
  const id = await addCampaign("Happy hour", b.ctx.a, b.ids.A);
  await pauseFails(id, b.ctx.a);
  const job = await reverify();
  expect(job.clientId).toBe(b.ids.A);
  expect(parseReconcileResult(job.payload)).toMatchObject({ partial: true, campaigns: ["Happy hour"] });
  return job;
}

describe("écran réattribué de A à B puis rendu à A", () => {
  it("sans revérification entre-temps : l'ancienne vérification de A cite de nouveau « Happy hour » (même client, comportement documenté)", async () => {
    await partialForA();
    await reassign(b.ids.screen1, b.ids.B, "Comptoir B");
    expect((await card("fr"))!.check!.text).not.toContain("Happy hour");
    expect((await card("en"))!.check!.text).not.toContain("Happy hour");

    await reassign(b.ids.screen1, b.ids.A, "Vitrine");
    // La dernière tâche reconcile de l'écran est toujours celle de A : client de
    // l'écran = client de la tâche, les noms reviennent. Ce sont les campagnes
    // de A, montrées à l'équipe Tevee seulement, dans la fenêtre de 24 h.
    for (const locale of ["fr", "en"] as const) {
      const check = (await card(locale))!.check!;
      expect(check.state).toBe("partial");
      expect(check.text).toContain("Happy hour");
    }
  });

  it("avec une revérification faite pour B entre-temps : rendu à A, la carte suit la tâche de B (plus aucun nom de A)", async () => {
    await partialForA();
    await reassign(b.ids.screen1, b.ids.B, "Comptoir B");
    const forB = await reverify();
    expect(forB.clientId).toBe(b.ids.B);
    await reassign(b.ids.screen1, b.ids.A, "Vitrine");
    expect((await lastReconcile()).id).toBe(forB.id);
    for (const locale of ["fr", "en"] as const) expect((await card(locale))!.check!.text).not.toContain("Happy hour");
  });
});

describe("nouvelle revérification faite pour B après réattribution", () => {
  it("les noms de B s'affichent (FR et EN), jamais ceux de A", async () => {
    await partialForA();
    await reassign(b.ids.screen1, b.ids.B, "Comptoir B");
    const idB = await addCampaign("Brunch du dimanche", b.ctx.b, b.ids.B);
    await pauseFails(idB, b.ctx.b);
    const job = await reverify();
    expect(job.clientId).toBe(b.ids.B);
    expect(parseReconcileResult(job.payload)).toMatchObject({ partial: true, campaigns: ["Brunch du dimanche"] });

    const fr = (await card("fr"))!.check!;
    expect(fr.state).toBe("partial");
    expect(fr.text).toContain("«\u00a0Brunch du dimanche\u00a0»");
    expect(fr.text).not.toContain("Happy hour");
    const en = (await card("en"))!.check!;
    expect(en.text).toContain("“Brunch du dimanche”");
    expect(en.text).not.toContain("Happy hour");
  });
});

describe("cas aux limites de buildDriftGroups (fonction pure)", () => {
  const screenRow = (clientId: string | null) => ({ id: b.ids.screen1, name: "Vitrine", clientId, restaurantId: null });
  const clients = () => [
    { id: b.ids.A, name: "Client A" },
    { id: b.ids.B, name: "Client B" },
  ];
  const groupFor = (check: Job, screenList: ReturnType<typeof screenRow>[], locale: "fr" | "en" = "fr") =>
    buildDriftGroups({ alerts: [], screens: screenList, clients: clients(), restaurants: [], checks: [check] }, b.deps.now(), locale).find(
      (g) => g.screenId === b.ids.screen1,
    );

  it("référence : même client → nom cité", async () => {
    const job = await partialForA();
    expect(groupFor(job, [screenRow(b.ids.A)])!.check!.text).toContain("«\u00a0Happy hour\u00a0»");
  });

  it("écran introuvable (plus dans la liste) : carte « introuvable », vérification partielle sans nom", async () => {
    const job = await partialForA();
    for (const locale of ["fr", "en"] as const) {
      const group = groupFor(job, [], locale)!;
      expect(group.href).toBeNull();
      expect(group.check!.state).toBe("partial");
      expect(group.check!.text).not.toContain("Happy hour");
    }
    // Même texte que la vue sans noms : « vérification partielle » reste dit.
    expect(groupFor(job, [])!.check!.text).toBe(reconcileCheckView(job, b.deps.now(), "fr", { showCampaigns: false }).text);
    expect(groupFor(job, [])!.check!.text).toContain("vérification partielle");
  });

  it("tâche reconcile sans clientId, écran attribué à A : aucun nom", async () => {
    const job = { ...(await partialForA()), clientId: null };
    for (const locale of ["fr", "en"] as const) {
      const check = groupFor(job, [screenRow(b.ids.A)], locale)!.check!;
      expect(check.state).toBe("partial");
      expect(check.text).not.toContain("Happy hour");
    }
  });

  it("tâche reconcile sans clientId, écran libre (sans client) : aucun nom (null n'égale pas null)", async () => {
    const job = { ...(await partialForA()), clientId: null };
    for (const locale of ["fr", "en"] as const) {
      const check = groupFor(job, [screenRow(null)], locale)!.check!;
      expect(check.state).toBe("partial");
      expect(check.text).not.toContain("Happy hour");
    }
  });

  it("tâche de A, écran attribué à B : aucun nom", async () => {
    const job = await partialForA();
    expect(groupFor(job, [screenRow(b.ids.B)])!.check!.text).not.toContain("Happy hour");
  });
});

describe("tâche reconcile réelle sans client (écran libre au moment de la revérification)", () => {
  it("revérifier un écran libéré : tâche sans clientId, la carte ne cite aucune campagne", async () => {
    await partialForA();
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
    const job = await reverify();
    expect(job.clientId).toBeNull();
    for (const locale of ["fr", "en"] as const) {
      const check = (await card(locale))!.check!;
      expect(check.text).not.toContain("Happy hour");
    }
  });
});
