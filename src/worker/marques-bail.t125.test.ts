// T125 : les six marques d'une tâche (publication et vérification Xibo) ne sont
// écrites que si ce worker détient encore le bail. Pour chacune : bail repris
// par un autre worker juste avant l'écriture (`run_after` changé en base) →
// payload inchangé, une ligne de journal, la tâche s'arrête ; bail détenu →
// écrite comme avant ; après un renouvellement réussi du bail → écrite.
// Vrai worker, Xibo simulé, aucune date fixe.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { clients, jobs, media, screens } from "@/server/db/schema";
import { xiboMediaName } from "@/server/media/paths";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler, PUBLISH_WAIT_KEY } from "./jobs/publish";
import { PUBLISH_SENT_KEY, PUBLISH_VIDEO_KEY, type JobQueue } from "./jobs/queues";
import { reconcileHandler } from "./jobs/reconcile";
import { runNextJob, type JobHandler, type JobRun, type JobWriteDb } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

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
const screen = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
const STOLEN = () => new Date(Date.now() + 3_600_000);

async function insertJob(type: "publish" | "reconcile", payload: Record<string, unknown>) {
  const [job] = await b.handle.db
    .insert(jobs)
    .values({
      clientId: b.ids.A,
      type,
      payload: { screenId: b.ids.screen1, ...payload },
      createdByRole: type === "publish" ? "client" : "admin",
      requestedByUserId: type === "publish" ? b.ids.userA : b.ids.admin,
    })
    .returning();
  return job!.id;
}

type Variant = "repris" | "détenu" | "renouvelé";

/**
 * Exécute une tâche avec le vrai handler ; juste avant la `nth` écriture de la
 * clé `key` (`remove` : retrait), applique la variante. Renvoie le payload lu
 * juste après cette écriture (undefined si elle n'a pas eu lieu).
 * `renewBefore` : écriture (hors transaction) avant laquelle le bail est renouvelé
 * (variante « renouvelé ») quand la cible est écrite dans une transaction : rien
 * ne peut attendre la base hors de la transaction pendant qu'elle est ouverte.
 */
async function runWith(
  handler: JobHandler,
  variant: Variant,
  target: { key: string; remove: boolean; nth?: number; renewBefore?: { key: string; remove: boolean } },
  queue?: JobQueue,
) {
  const renew = async (run: JobRun) => {
    const before = (await row(run.job.id)).runAfter!.getTime();
    b.shift(5_000);
    expect(await run.extendLease()).toBe(true);
    expect((await row(run.job.id)).runAfter!.getTime()).toBeGreaterThan(before);
  };
  let renewed = false;
  let seen = 0;
  let reached = false;
  let after: Record<string, unknown> | undefined;
  const wrapped: JobHandler = {
    verifyUncertain: handler.verifyUncertain,
    run: (run) =>
      handler.run({
        ...run,
        async writePayloadKey(key: string, value: unknown, tx?: JobWriteDb) {
          const early = target.renewBefore;
          if (variant === "renouvelé" && early && !renewed && key === early.key && (value === undefined) === early.remove) {
            renewed = true;
            await renew(run);
          }
          const hit = key === target.key && (value === undefined) === target.remove && ++seen === (target.nth ?? 1);
          if (!hit) return run.writePayloadKey(key, value, tx);
          reached = true;
          if (variant === "repris") {
            // Un autre worker reprend la tâche. Dans une transaction, la reprise est faite
            // dans la même transaction (une écriture hors d'elle attendrait sa fin).
            // T175 : la reprise simulée est annulée avec la transaction (comme la marque).
            await (tx ?? b.handle.db).update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, run.job.id));
          } else if (variant === "renouvelé" && !target.renewBefore) {
            await renew(run);
          }
          await run.writePayloadKey(key, value, tx);
          after = tx ? (await tx.select({ p: jobs.payload }).from(jobs).where(eq(jobs.id, run.job.id)))[0]!.p : (await row(run.job.id)).payload;
        },
      } satisfies JobRun),
  };
  const handlers = handler === reconcileHandler ? { ...JOB_HANDLERS, reconcile: wrapped } : { ...JOB_HANDLERS, publish: wrapped };
  expect(await runNextJob(b.deps, handlers, queue ? { queue } : {})).toBe(true);
  expect(reached).toBe(true);
  if (variant === "renouvelé") expect(renewed || !target.renewBefore).toBe(true);
  return after;
}

/** Bail repris : payload inchangé, tâche laissée à l'autre worker, une seule ligne de journal. */
async function expectUntouched(id: string, payloadBefore: Record<string, unknown>, key: string) {
  const job = await row(id);
  expect(job.payload).toEqual(payloadBefore);
  expect(job.status).toBe("running");
  const lines = b.logs.map((l) => l.message).filter((m) => m.startsWith(`Tâche ${id}`));
  expect(lines).toEqual([`Tâche ${id}\u00a0: reprise par un autre worker, marque « ${key} » non écrite.`]);
  expect(b.logs.some((l) => l.message.includes("en erreur"))).toBe(false);
}

const VARIANTS: Variant[] = ["repris", "détenu", "renouvelé"];

describe("clearWait (attente effacée au début d'un envoi)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const wait = { since: new Date(Date.now() - 1_000).toISOString(), requests: 42 };
    const id = await insertJob("publish", { [PUBLISH_WAIT_KEY]: wait });
    const before = (await row(id)).payload;
    const after = await runWith(createPublishHandler(), variant, { key: PUBLISH_WAIT_KEY, remove: true });
    if (variant === "repris") {
      await expectUntouched(id, before, PUBLISH_WAIT_KEY);
      expect((await screen()).publishedAt).toBeNull();
      return;
    }
    expect(after).not.toHaveProperty(PUBLISH_WAIT_KEY);
    expect((await row(id)).status).toBe("succeeded");
  });
});

describe("startWait (attente écrite après l'envoi)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const id = await insertJob("publish", {});
    const before = (await row(id)).payload;
    const after = await runWith(createPublishHandler(), variant, { key: PUBLISH_WAIT_KEY, remove: false });
    if (variant === "repris") {
      await expectUntouched(id, before, PUBLISH_WAIT_KEY);
      return;
    }
    expect(after?.[PUBLISH_WAIT_KEY]).toMatchObject({ requests: null });
    expect((await row(id)).status).toBe("succeeded");
  });
});

describe("saveSentMark dans la transaction de l'instantané publié (deux files)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const id = await insertJob("publish", {});
    const before = (await row(id)).payload;
    const after = await runWith(
      createPublishHandler(),
      variant,
      { key: PUBLISH_SENT_KEY, remove: false, renewBefore: { key: PUBLISH_WAIT_KEY, remove: true } },
      "general",
    );
    if (variant === "repris") {
      await expectUntouched(id, before, PUBLISH_SENT_KEY);
      // Atomique : la transaction est annulée, l'instantané publié n'est pas écrit non plus.
      expect((await screen()).publishedAt).toBeNull();
      return;
    }
    expect(after?.[PUBLISH_SENT_KEY]).toEqual({ requests: null });
    expect((await row(id)).payload[PUBLISH_SENT_KEY]).toEqual({ requests: null });
    expect((await screen()).publishedAt).not.toBeNull();
  });
});

describe("saveSentMark hors transaction (client désactivé, liste déjà dans Xibo)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    await b.handle.db.update(screens).set({ publishedItems: [] }).where(eq(screens.id, b.ids.screen1));
    await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.A));
    const id = await insertJob("publish", { [PUBLISH_SENT_KEY]: { requests: 5 } });
    const before = (await row(id)).payload;
    const after = await runWith(createPublishHandler(), variant, { key: PUBLISH_SENT_KEY, remove: false });
    if (variant === "repris") {
      await expectUntouched(id, before, PUBLISH_SENT_KEY);
      return;
    }
    expect(after?.[PUBLISH_SENT_KEY]).toEqual({ requests: null });
  });
});

describe("clearSentMark avant la première écriture dans Xibo", () => {
  /** Un widget dans la playlist de l'écran que la liste (vide) ne demande pas : il sera retiré. */
  async function extraWidget() {
    const [m] = await b.handle.db
      .insert(media)
      .values({ clientId: b.ids.A, name: "Affiche", type: "image", sizeBytes: 10, mimeType: "image/png" })
      .returning();
    const xiboMediaId = nextId(b.mock.state, "media");
    b.mock.state.media.set(xiboMediaId, {
      mediaId: xiboMediaId,
      name: xiboMediaName(m!.id),
      mediaType: "image",
      storedAs: `${xiboMediaId}.bin`,
      fileName: "x",
      fileSize: 10,
      duration: 10,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "image/png",
      bytes: new Uint8Array([1]),
      released: 1,
    });
    const { xiboPlaylistId } = await screen();
    await b.xibo.assignMediaToPlaylist(xiboPlaylistId!, { mediaIds: [xiboMediaId] });
    return xiboPlaylistId!;
  }
  const widgetsOf = (playlistId: number) => [...b.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).length;

  it.each(VARIANTS)("bail %s", async (variant) => {
    const playlistId = await extraWidget();
    const id = await insertJob("publish", { [PUBLISH_SENT_KEY]: { requests: 5 } });
    const before = (await row(id)).payload;
    const after = await runWith(createPublishHandler(), variant, { key: PUBLISH_SENT_KEY, remove: true });
    if (variant === "repris") {
      await expectUntouched(id, before, PUBLISH_SENT_KEY);
      // Rien n'est écrit dans Xibo avec l'ancienne marque encore posée.
      expect(widgetsOf(playlistId)).toBe(1);
      return;
    }
    expect(after).not.toHaveProperty(PUBLISH_SENT_KEY);
    expect(widgetsOf(playlistId)).toBe(0);
  });
});

describe("clearStaleBuildMark (marque « à fabriquer » périmée, file générale)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const id = await insertJob("publish", { [PUBLISH_VIDEO_KEY]: { step: "build", requests: null }, publishRequests: 1 });
    const before = (await row(id)).payload;
    const after = await runWith(createPublishHandler(), variant, { key: PUBLISH_VIDEO_KEY, remove: true }, "general");
    if (variant === "repris") {
      await expectUntouched(id, before, PUBLISH_VIDEO_KEY);
      return;
    }
    expect(after).not.toHaveProperty(PUBLISH_VIDEO_KEY);
  });
});

describe("finish de la vérification Xibo (reconcile)", () => {
  it.each(VARIANTS)("bail %s", async (variant) => {
    const id = await insertJob("reconcile", {});
    const before = (await row(id)).payload;
    const after = await runWith(reconcileHandler, variant, { key: "result", remove: false });
    if (variant === "repris") {
      await expectUntouched(id, before, "result");
      return;
    }
    expect(after?.result).toMatchObject({ outcome: "checked" });
    expect((await row(id)).status).toBe("succeeded");
  });
});

describe("l'aide du runner elle-même", () => {
  const handlerDoing = (work: (run: JobRun) => Promise<void>): JobHandler => ({
    async run(run) {
      await work(run);
      return { status: "succeeded" };
    },
  });
  const runPrepare = (deps: Bench["deps"], work: (run: JobRun) => Promise<void>) =>
    runNextJob(deps, { prepare_screen: handlerDoing(work) });
  const prepareJob = async () => {
    const [job] = await b.handle.db
      .insert(jobs)
      .values({ clientId: b.ids.A, type: "prepare_screen", payload: { screenId: b.ids.screen1 }, createdByRole: "admin" })
      .returning();
    return job!.id;
  };

  it("horloge figée : extendLease ne renouvelle rien, la marque est écrite (et retirée)", async () => {
    const frozen = new Date();
    const id = await prepareJob();
    const deps = { ...b.deps, now: () => frozen };
    await runPrepare(deps, async (run) => {
      expect(await run.extendLease()).toBe(true);
      await run.writePayloadKey("marque", { n: 1 });
      expect((await row(id)).payload.marque).toEqual({ n: 1 });
      await run.writePayloadKey("marque", undefined);
      expect((await row(id)).payload).not.toHaveProperty("marque");
    });
    expect((await row(id)).status).toBe("succeeded");
  });

  it("dans une transaction : écrite avec le reste ; un renouvellement en vol ne la fait pas prendre pour perdue", async () => {
    const id = await prepareJob();
    let offset = 0;
    await runPrepare(b.deps, async (run) => {
      for (let i = 0; i < 5; i++) {
        b.shift((offset += 1_000));
        const renewal = run.extendLease();
        await b.deps.db.transaction(async (tx) => {
          await run.writePayloadKey("marque", i, tx);
        });
        expect(await renewal).toBe(true);
        expect((await row(id)).payload.marque).toBe(i);
      }
    });
    expect((await row(id)).status).toBe("succeeded");
    expect(b.logs.filter((l) => l.level === "warn")).toEqual([]);
  });

  it("bail déjà perdu (extendLease l'a vu) : rien n'est écrit, la tâche s'arrête sans « en erreur »", async () => {
    const id = await prepareJob();
    await runPrepare(b.deps, async (run) => {
      await b.handle.db.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, id));
      expect(await run.extendLease()).toBe(false);
      await run.writePayloadKey("marque", 1);
    });
    const job = await row(id);
    expect(job.payload).not.toHaveProperty("marque");
    expect(job.status).toBe("running");
    const lines = b.logs.map((l) => l.message);
    expect(lines).toEqual([
      `Tâche ${id}\u00a0: bail perdu (reprise par un autre worker).`,
      `Tâche ${id}\u00a0: reprise par un autre worker, marque « marque » non écrite.`,
    ]);
  });

  it("tâche close entre-temps : rien n'est écrit, journal « déjà close »", async () => {
    const id = await prepareJob();
    await runPrepare(b.deps, async (run) => {
      await b.handle.db.update(jobs).set({ status: "failed", runAfter: null }).where(eq(jobs.id, id));
      await run.writePayloadKey("marque", 1);
    });
    expect((await row(id)).payload).not.toHaveProperty("marque");
    expect(b.logs.map((l) => l.message)).toEqual([`Tâche ${id}\u00a0: déjà close entre-temps, marque « marque » non écrite.`]);
  });

  it("le compteur de demandes, écrit par l'application, n'est jamais écrasé", async () => {
    const id = await prepareJob();
    await runPrepare(b.deps, async (run) => {
      await b.handle.db.update(jobs).set({ payload: sql`${jobs.payload} || '{"publishRequests": 3}'::jsonb` }).where(eq(jobs.id, id));
      await run.writePayloadKey("marque", { requests: null });
    });
    expect((await row(id)).payload).toMatchObject({ publishRequests: 3, marque: { requests: null } });
  });
});
