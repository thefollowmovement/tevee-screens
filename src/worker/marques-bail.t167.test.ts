// T167 : `clearLoopMark` (marque « à fabriquer » périmée d'une diffusion
// express ou d'une campagne, vue par la file générale) n'efface la marque que
// si ce worker détient encore le bail de la tâche, comme `clearStaleBuildMark`
// depuis T125 (`run.writePayloadKey`). Bail repris par un autre worker avant
// l'effacement (`run_after` changé en base) → marque intacte, une ligne de
// journal, la tâche s'arrête sans rien demander à Xibo ; bail détenu → marque
// effacée comme avant ; après un renouvellement réussi du bail → effacée.
// Vrai worker, Xibo simulé, aucune date fixe (dates relatives au banc).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign } from "@/server/campaigns/service";
import { campaigns, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { CAMPAIGN_VIDEO_KEY, EXPRESS_VIDEO_KEY } from "./jobs/queues";
import { runNextJob, type JobHandler, type JobRun, type JobWriteDb } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const HOUR = 3_600_000;

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, offlineAfterMinutes: 7 * 24 * 60 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null });
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  b.mock.control({ type: "displayOnline", displayId: 1 });
  b.logs.length = 0;
});
afterEach(() => b?.close());
afterAll(closeSharedDatabase);

const row = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const STOLEN = () => new Date(Date.now() + HOUR);

/** Image du client A, déjà dans Xibo (aucune version longue : la liste n'est pas une vidéo seule). */
async function makeImage(name: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-image-${xiboMediaId}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.jpg`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/jpeg",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return m!;
}

/**
 * Pose sur la tâche une marque « à fabriquer » PÉRIMÉE (ses demandes ne sont
 * plus celles de la tâche : une demande est arrivée pendant l'attente) ; la
 * tâche est alors dans la file générale.
 */
async function markStale(id: string, key: string, mediaId: string) {
  const mark = { step: "build", mediaId, requests: -1 };
  await b.handle.db
    .update(jobs)
    .set({ payload: sql`${jobs.payload} || jsonb_build_object(${key}::text, ${JSON.stringify(mark)}::jsonb)` })
    .where(eq(jobs.id, id));
  return (await row(id)).payload;
}

async function expressJob() {
  const img = await makeImage("promo");
  const now = b.deps.now();
  const { broadcast, job } = await createExpressBroadcast(
    b.ctx.a,
    { mediaId: img.id, screenIds: [b.ids.screen1], endsAt: new Date(now.getTime() + HOUR) },
    { data, now },
  );
  return { id: job.id, ownerId: broadcast.id, before: await markStale(job.id, EXPRESS_VIDEO_KEY, img.id) };
}

async function campaignJob() {
  const img = await makeImage("affiche");
  const today = parisDayOf(b.deps.now());
  const { campaign, job } = await createCampaign(
    b.ctx.a,
    {
      name: "Promo",
      frequency: "daily",
      allDay: true,
      startTime: null,
      endTime: null,
      startDate: today,
      endDate: addDays(today, 30),
      mode: "replace",
      mediaIds: [img.id],
      screenIds: [b.ids.screen1],
    },
    { data, now: b.deps.now() },
  );
  return { id: job.id, ownerId: campaign.id, before: await markStale(job.id, CAMPAIGN_VIDEO_KEY, img.id) };
}

type Variant = "repris" | "détenu" | "renouvelé";
const VARIANTS: Variant[] = ["repris", "détenu", "renouvelé"];

/**
 * Fait tourner la tâche `type` dans la file générale avec le vrai handler.
 * « repris » : un autre worker reprend la tâche dès le début du passage (avant
 * l'effacement : rien n'est écrit dans la tâche avant lui) ; « renouvelé » :
 * le bail est renouvelé au début du passage. Renvoie le payload lu juste après
 * le retrait de la clé `key` (undefined s'il n'a pas eu lieu par l'aide du runner).
 * T217 : aucun `expect` dans le handler enveloppé (le runner attraperait
 * l'échec et la tâche passerait simplement en erreur) : le renouvellement est
 * noté pendant le passage et vérifié juste après `runNextJob`.
 */
async function runWith(type: "sync_express" | "sync_campaign", key: string, variant: Variant) {
  const handler = JOB_HANDLERS[type]!;
  let after: Record<string, unknown> | undefined;
  let lease: { extended: boolean; before: number; after: number } | undefined;
  const wrapped: JobHandler = {
    verifyUncertain: handler.verifyUncertain,
    run: async (run) => {
      if (variant === "repris") {
        await b.handle.db.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, run.job.id));
      } else if (variant === "renouvelé") {
        const before = (await row(run.job.id)).runAfter!.getTime();
        b.shift(5_000);
        const extended = await run.extendLease();
        lease = { extended, before, after: (await row(run.job.id)).runAfter!.getTime() };
      }
      return handler.run({
        ...run,
        async writePayloadKey(k: string, value: unknown, tx?: JobWriteDb) {
          await run.writePayloadKey(k, value, tx);
          if (k === key && value === undefined && after === undefined) after = (await row(run.job.id)).payload;
        },
      } satisfies JobRun);
    },
  };
  const ran = await runNextJob(b.deps, { ...JOB_HANDLERS, [type]: wrapped }, { queue: "general" });
  if (variant === "renouvelé") {
    expect(lease, "variante « renouvelé » : le handler enveloppé n'a pas tourné").toBeDefined();
    expect(lease!.extended, "variante « renouvelé » : run.extendLease() n'a pas renouvelé le bail").toBe(true);
    expect(lease!.after, "variante « renouvelé » : bail non prolongé en base (run_after inchangé)").toBeGreaterThan(
      lease!.before,
    );
  }
  expect(ran).toBe(true);
  return after;
}

/** Bail repris : payload inchangé (marque comprise), tâche laissée à l'autre worker, rien demandé à Xibo. */
async function expectUntouched(id: string, payloadBefore: Record<string, unknown>, key: string, xiboCallsBefore: number) {
  const job = await row(id);
  expect(job.payload).toEqual(payloadBefore);
  expect(job.payload[key]).toMatchObject({ step: "build", requests: -1 });
  expect(job.status).toBe("running");
  const lines = b.logs.map((l) => l.message).filter((m) => m.startsWith(`Tâche ${id}`));
  expect(lines).toEqual([`Tâche ${id}\u00a0: reprise par un autre worker, marque « ${key} » non écrite.`]);
  expect(b.logs.some((l) => l.message.includes("en erreur"))).toBe(false);
  expect(b.mock.requests()).toHaveLength(xiboCallsBefore);
}

const CASES = [
  { label: "diffusion express", type: "sync_express" as const, key: EXPRESS_VIDEO_KEY, make: expressJob },
  { label: "campagne", type: "sync_campaign" as const, key: CAMPAIGN_VIDEO_KEY, make: campaignJob },
];

describe.each(CASES)("clearLoopMark — $label (marque « à fabriquer » périmée, file générale)", ({ type, key, make }) => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const { id, before } = await make();
    const calls = b.mock.requests().length;
    const after = await runWith(type, key, variant);
    if (variant === "repris") {
      await expectUntouched(id, before, key, calls);
      return;
    }
    // Effacée par l'aide du runner, dès le début du passage, puis le passage continue comme avant.
    expect(after).toBeDefined();
    expect(after).not.toHaveProperty(key);
    const done = await row(id);
    expect(done.status).toBe("succeeded");
    expect(done.payload).not.toHaveProperty(key);
  });
});

describe("clearLoopMark — bail perdu au dernier essai permis", () => {
  it("diffusion express : la diffusion n'est pas marquée « échouée » (la tâche est à l'autre worker)", async () => {
    const { id, ownerId, before } = await expressJob();
    await b.handle.db.update(jobs).set({ attempts: b.deps.config.jobMaxAttempts - 1 }).where(eq(jobs.id, id));
    const calls = b.mock.requests().length;
    await runWith("sync_express", EXPRESS_VIDEO_KEY, "repris");
    await expectUntouched(id, before, EXPRESS_VIDEO_KEY, calls);
    const [broadcast] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, ownerId));
    expect(broadcast!.status).toBe("pending");
  });

  it("campagne : la campagne reste telle quelle", async () => {
    const { id, ownerId, before } = await campaignJob();
    const [was] = await b.handle.db.select().from(campaigns).where(eq(campaigns.id, ownerId));
    await b.handle.db.update(jobs).set({ attempts: b.deps.config.jobMaxAttempts - 1 }).where(eq(jobs.id, id));
    const calls = b.mock.requests().length;
    await runWith("sync_campaign", CAMPAIGN_VIDEO_KEY, "repris");
    await expectUntouched(id, before, CAMPAIGN_VIDEO_KEY, calls);
    const [now] = await b.handle.db.select().from(campaigns).where(eq(campaigns.id, ownerId));
    expect(now).toEqual(was);
  });
});

describe("clearLoopMark — forme du code (garde-fou T125)", () => {
  it("video-loop-pass.ts efface la marque par run.writePayloadKey, sans mise à jour directe de jobs", () => {
    const source = readFileSync(path.join(DIR, "jobs", "video-loop-pass.ts"), "utf8");
    const writes = source.match(/run\.writePayloadKey\(/g)?.length ?? 0;
    expect(writes, "video-loop-pass.ts : aucun run.writePayloadKey(").toBeGreaterThanOrEqual(1);
    expect(source, "video-loop-pass.ts : mise à jour directe de jobs interdite").not.toMatch(/\.update\(\s*jobs\s*\)/);
  });
});
