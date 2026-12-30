// T175 (QA) : cas limites de `writePayloadKey(clé, valeur, tx)` (comparaison du bail
// APRÈS l'UPDATE, sous le verrou de la ligne) : publication de bout en bout contre
// le Xibo simulé avec une reprise validée juste avant la transaction de l'instantané,
// deux écritures dans la même transaction, écriture `tx` après une écriture hors
// transaction, renouvellement qui attend le verrou, tâche close / retirée / sans bail,
// bail déjà perdu (aucun UPDATE tenté), valeurs variées, branche hors transaction.
// Vrai runner, base PGlite, aucune date fixe (vert avec TEST_AVANCE_JOURS=366).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { PUBLISH_SENT_KEY } from "./jobs/queues";
import { claimNextJob, JobLeaseLostError, runNextJob, type JobHandler, type JobRun, type JobWriteDb } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
afterEach(() => b?.close());
afterAll(closeSharedDatabase);

const row = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0];
const screenRow = async () => (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
const STOLEN = () => new Date(Date.now() + 3_600_000);
const linesOf = (id: string) => b.logs.map((l) => l.message).filter((m) => m.startsWith(`Tâche ${id}`));
const lostLine = (id: string, why: string, key: string) => `Tâche ${id}\u00a0: ${why}, marque « ${key} » non écrite.`;

/** `tx` qui compte ses UPDATE (pour vérifier qu'aucune écriture n'est tentée). */
function countingUpdates(tx: JobWriteDb): { db: JobWriteDb; updates: () => number } {
  let n = 0;
  const db = new Proxy(tx, {
    get(t, p) {
      if (p === "update") {
        return (...args: Parameters<JobWriteDb["update"]>) => {
          n++;
          return t.update(...args);
        };
      }
      return Reflect.get(t, p, t) as unknown;
    },
  });
  return { db, updates: () => n };
}

describe("writePayloadKey dans une transaction : cas limites (T175 QA)", () => {
  beforeEach(async () => {
    b = await createBench();
    b.logs.length = 0;
  });

  async function prepareJob(payload: Record<string, unknown> = {}) {
    const [job] = await b.handle.db
      .insert(jobs)
      .values({ clientId: b.ids.A, type: "prepare_screen", payload: { screenId: b.ids.screen1, ...payload }, createdByRole: "admin" })
      .returning();
    return job!.id;
  }

  /** Exécute la tâche ; le handler fait `work` (une erreur levée remonte au runner). */
  async function runJob(work: (run: JobRun) => Promise<void>) {
    const handler: JobHandler = {
      async run(run) {
        await work(run);
        return { status: "succeeded" };
      },
    };
    expect(await runNextJob(b.deps, { prepare_screen: handler })).toBe(true);
  }

  const rename = (tx: JobWriteDb, name: string) => tx.update(screens).set({ name }).where(eq(screens.id, b.ids.screen1));

  it("deux écritures `tx` de suite dans la même transaction : les deux validées ensemble", async () => {
    const id = await prepareJob({ garde: "oui" });
    await runJob(async (run) => {
      await b.deps.db.transaction(async (tx) => {
        await run.writePayloadKey("premiere", 1, tx);
        await run.writePayloadKey("seconde", { n: 2 }, tx);
        await run.writePayloadKey("premiere", "remplacée", tx);
      });
    });
    const job = (await row(id))!;
    expect(job.payload).toEqual({ screenId: b.ids.screen1, garde: "oui", premiere: "remplacée", seconde: { n: 2 } });
    expect(job.status).toBe("succeeded");
    expect(linesOf(id)).toEqual([]);
  });

  it("deux écritures `tx`, reprise entre les deux : la seconde lève, la première est annulée aussi, plus rien ensuite", async () => {
    const id = await prepareJob();
    const before = (await row(id))!;
    let thrown: unknown;
    let afterLost: unknown;
    let lease = 0;
    await runJob(async (run) => {
      lease = (await row(id))!.runAfter!.getTime();
      try {
        await b.deps.db.transaction(async (tx) => {
          await run.writePayloadKey("premiere", 1, tx);
          // L'autre worker reprend (simulé dans la transaction : une écriture hors d'elle attendrait sa fin).
          await tx.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, id));
          await run.writePayloadKey("seconde", 2, tx);
        });
      } catch (error) {
        thrown = error;
      }
      // Bail vu perdu : une écriture hors transaction est refusée sans rien écrire.
      try {
        await run.writePayloadKey("troisieme", 3);
      } catch (error) {
        afterLost = error;
      }
      throw thrown;
    });
    expect(thrown).toBeInstanceOf(JobLeaseLostError);
    expect(afterLost).toBeInstanceOf(JobLeaseLostError);
    const job = (await row(id))!;
    expect(job.payload).toEqual(before.payload);
    expect(job.status).toBe("running");
    // La reprise simulée est annulée avec la transaction : le bail en base est revenu au nôtre.
    expect(job.runAfter!.getTime()).toBe(lease);
    expect(linesOf(id)).toEqual([
      lostLine(id, "reprise par un autre worker", "seconde"),
      lostLine(id, "reprise par un autre worker", "troisieme"),
    ]);
    expect(b.logs.some((l) => l.message.includes("en erreur"))).toBe(false);
  });

  it("écriture `tx` après une écriture hors transaction (file `serial`) et un renouvellement : tout est écrit", async () => {
    const id = await prepareJob();
    await runJob(async (run) => {
      await run.writePayloadKey("horsTx", "a");
      b.shift(5_000);
      expect(await run.extendLease()).toBe(true);
      await run.writePayloadKey("horsTx2", "b");
      await b.deps.db.transaction(async (tx) => {
        await run.writePayloadKey("dansTx", "c", tx);
      });
      await run.writePayloadKey("horsTx3", "d");
    });
    const job = (await row(id))!;
    expect(job.payload).toEqual({ screenId: b.ids.screen1, horsTx: "a", horsTx2: "b", dansTx: "c", horsTx3: "d" });
    expect(job.status).toBe("succeeded");
    expect(linesOf(id)).toEqual([]);
  });

  it("renouvellement lancé avant l'appel mais bloqué par la transaction : marque écrite, bail renouvelé ensuite", async () => {
    const id = await prepareJob();
    let renewal: Promise<boolean> | undefined;
    let lease = 0;
    await runJob(async (run) => {
      lease = (await row(id))!.runAfter!.getTime();
      await b.deps.db.transaction(async (tx) => {
        await rename(tx, "Verrou tenu");
        b.shift(5_000);
        // `renewing` est rangé tout de suite ; la requête attend la fin de la transaction.
        renewal = run.extendLease();
        await new Promise((resolve) => setTimeout(resolve, 0));
        await run.writePayloadKey("marque", "ok", tx);
      });
      expect(await renewal!).toBe(true);
      expect((await row(id))!.runAfter!.getTime()).toBeGreaterThan(lease);
    });
    const job = (await row(id))!;
    expect(job.payload.marque).toBe("ok");
    expect(job.status).toBe("succeeded");
    expect((await screenRow()).name).toBe("Verrou tenu");
    expect(linesOf(id)).toEqual([]);
  });

  it("tâche close « réussie » entre-temps : rien d'écrit, journal « déjà close entre-temps »", async () => {
    const id = await prepareJob();
    const nameBefore = (await screenRow()).name;
    await runJob(async (run) => {
      await b.handle.db.update(jobs).set({ status: "succeeded", runAfter: null }).where(eq(jobs.id, id));
      await b.deps.db.transaction(async (tx) => {
        await rename(tx, "Ne doit pas rester");
        await run.writePayloadKey("marque", 1, tx);
      });
    });
    expect((await row(id))!.payload).not.toHaveProperty("marque");
    expect((await screenRow()).name).toBe(nameBefore);
    expect(linesOf(id)).toEqual([lostLine(id, "déjà close entre-temps", "marque")]);
  });

  it("tâche retirée entre-temps : rien d'écrit, journal « retirée entre-temps »", async () => {
    const id = await prepareJob();
    const nameBefore = (await screenRow()).name;
    await runJob(async (run) => {
      await b.handle.db.delete(jobs).where(eq(jobs.id, id));
      await b.deps.db.transaction(async (tx) => {
        await rename(tx, "Ne doit pas rester");
        await run.writePayloadKey("marque", 1, tx);
      });
    });
    expect(await row(id)).toBeUndefined();
    expect((await screenRow()).name).toBe(nameBefore);
    expect(linesOf(id)).toEqual([lostLine(id, "retirée entre-temps", "marque")]);
  });

  it("tâche « en cours » sans bail en base (run_after nul) : bail perdu, rien gardé", async () => {
    const id = await prepareJob();
    let thrown: unknown;
    await runJob(async (run) => {
      await b.handle.db.update(jobs).set({ runAfter: null }).where(eq(jobs.id, id));
      try {
        await b.deps.db.transaction(async (tx) => {
          await run.writePayloadKey("marque", 1, tx);
        });
      } catch (error) {
        thrown = error;
        throw error;
      }
    });
    expect(thrown).toBeInstanceOf(JobLeaseLostError);
    const job = (await row(id))!;
    expect(job.payload).not.toHaveProperty("marque");
    expect(job.runAfter).toBeNull();
    expect(linesOf(id)).toEqual([lostLine(id, "reprise par un autre worker", "marque")]);
  });

  it("bail déjà marqué perdu avant l'appel : aucun UPDATE tenté dans la transaction, erreur levée", async () => {
    const id = await prepareJob();
    let updates = -1;
    let thrown: unknown;
    await runJob(async (run) => {
      await b.handle.db.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, id));
      expect(await run.extendLease()).toBe(false);
      try {
        await b.deps.db.transaction(async (tx) => {
          const counted = countingUpdates(tx);
          try {
            await run.writePayloadKey("marque", 1, counted.db);
          } finally {
            updates = counted.updates();
          }
        });
      } catch (error) {
        thrown = error;
        throw error;
      }
    });
    expect(thrown).toBeInstanceOf(JobLeaseLostError);
    expect(updates).toBe(0);
    expect(linesOf(id)).toEqual([
      `Tâche ${id}\u00a0: bail perdu (reprise par un autre worker).`,
      lostLine(id, "reprise par un autre worker", "marque"),
    ]);
  });

  it("valeurs variées (imbriquées, null dedans, tableau, chaînes spéciales, 0, false, vide) et clé à apostrophe", async () => {
    const id = await prepareJob({ existant: { garde: true } });
    const values: Record<string, unknown> = {
      imbrique: { a: { b: [1, null, { c: "d" }] }, nul: null },
      tableau: [1, "deux", false, null],
      texte: "guillemets \" et ' apostrophe \\ barre, insécable\u00a0: ok, 🙂",
      zero: 0,
      faux: false,
      vide: "",
      objetVide: {},
      "clé'spéciale \"x\"": "valeur",
    };
    await runJob(async (run) => {
      await b.deps.db.transaction(async (tx) => {
        for (const [key, value] of Object.entries(values)) await run.writePayloadKey(key, value, tx);
        // Retirer une clé absente : rien ne casse.
        await run.writePayloadKey("absente", undefined, tx);
      });
    });
    const job = (await row(id))!;
    expect(job.payload).toEqual({ screenId: b.ids.screen1, existant: { garde: true }, ...values });
    expect(linesOf(id)).toEqual([]);
  });

  it("branche hors transaction inchangée : bail repris → rien d'écrit, même ligne ; bail détenu → écrite", async () => {
    const stolenId = await prepareJob();
    await runJob(async (run) => {
      await b.handle.db.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, stolenId));
      await run.writePayloadKey("marque", 1);
    });
    expect((await row(stolenId))!.payload).not.toHaveProperty("marque");
    expect(linesOf(stolenId)).toEqual([lostLine(stolenId, "reprise par un autre worker", "marque")]);

    const heldId = await prepareJob();
    await runJob(async (run) => {
      await run.writePayloadKey("marque", { n: 1 });
      await run.writePayloadKey("marque", undefined);
      await run.writePayloadKey("autre", null);
    });
    const held = (await row(heldId))!;
    expect(held.payload).toEqual({ screenId: b.ids.screen1, autre: null });
    expect(held.status).toBe("succeeded");
    expect(linesOf(heldId)).toEqual([]);
  });
});

describe("publication de bout en bout : reprise validée juste avant la transaction de l'instantané (T175 QA)", () => {
  beforeEach(async () => {
    b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, offlineAfterMinutes: 7 * 24 * 60 });
    const data = createDataAccess(b.handle.db);
    await b.handle.db.update(screens).set({ clientId: null });
    await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
    for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
    b.mock.control({ type: "displayOnline", displayId: 1 });
    b.logs.length = 0;
  });

  it("ni instantané ni marque gardés, tâche laissée à l'autre worker, puis menée à bien après la fin de son bail", async () => {
    const [inserted] = await b.handle.db
      .insert(jobs)
      .values({
        clientId: b.ids.A,
        type: "publish",
        payload: { screenId: b.ids.screen1 },
        createdByRole: "client",
        requestedByUserId: b.ids.userA,
      })
      .returning();
    const id = inserted!.id;
    expect((await screenRow()).publishedAt).toBeNull();

    let offset = 0;
    let stolenLease: number | undefined;
    let transactions = 0;
    let markInTx = 0;
    const publish = createPublishHandler();
    const wrapped: JobHandler = {
      verifyUncertain: publish.verifyUncertain,
      run: (run) => {
        const db = new Proxy(run.deps.db, {
          get(t, p) {
            const v: unknown = Reflect.get(t, p, t);
            if (p !== "transaction" || typeof v !== "function") return typeof v === "function" ? (v as () => unknown).bind(t) : v;
            return async (...args: unknown[]) => {
              if (++transactions === 1) {
                // Un autre worker reprend la tâche (bail expiré de son point de vue) et le
                // valide AVANT que la transaction de l'instantané ne commence.
                offset += 2_000;
                b.shift(offset);
                await b.handle.db.update(jobs).set({ runAfter: new Date(Date.now() + offset - 1) }).where(eq(jobs.id, id));
                const thief = await claimNextJob(b.deps, "general");
                expect(thief?.id).toBe(id);
                stolenLease = thief!.runAfter!.getTime();
              }
              return (v as (...a: unknown[]) => Promise<unknown>).apply(t, args);
            };
          },
        });
        return publish.run({
          ...run,
          deps: { ...run.deps, db },
          async writePayloadKey(key: string, value: unknown, tx?: JobWriteDb) {
            if (key === PUBLISH_SENT_KEY && tx) markInTx++;
            return run.writePayloadKey(key, value, tx);
          },
        } satisfies JobRun);
      },
    };
    expect(await runNextJob(b.deps, { ...JOB_HANDLERS, publish: wrapped }, { queue: "general" })).toBe(true);

    expect(transactions).toBe(1);
    expect(markInTx).toBe(1);
    const stopped = (await row(id))!;
    expect(stopped.status).toBe("running");
    expect(stopped.runAfter!.getTime()).toBe(stolenLease);
    expect(stopped.payload).not.toHaveProperty(PUBLISH_SENT_KEY);
    const snapshot = await screenRow();
    expect(snapshot.publishedAt).toBeNull();
    expect(snapshot.publishedByUserId).toBeNull();
    expect(linesOf(id)).toEqual([lostLine(id, "reprise par un autre worker", PUBLISH_SENT_KEY)]);
    expect(b.logs.some((l) => l.level === "error" || l.message.includes("en erreur"))).toBe(false);

    // L'autre worker s'arrête sans finir : son bail expire, la tâche est reprise et menée à bien.
    offset += b.deps.config.jobLeaseMs + 5_000;
    b.shift(offset);
    for (let i = 0; i < 20; i++) {
      const done = await row(id);
      if (done?.status === "succeeded" || done?.status === "failed") break;
      const ran = (await runNextJob(b.deps, JOB_HANDLERS, { queue: "general" })) || (await runNextJob(b.deps, JOB_HANDLERS, { queue: "video" }));
      if (!ran) {
        offset += 60_000;
        b.shift(offset);
      }
    }
    const finished = (await row(id))!;
    expect(finished.error).toBeNull();
    expect(finished.status).toBe("succeeded");
    const published = await screenRow();
    expect(published.publishedAt).not.toBeNull();
    expect(published.publishedByUserId).toBe(b.ids.userA);
    expect(b.logs.some((l) => l.level === "error")).toBe(false);
  });
});
