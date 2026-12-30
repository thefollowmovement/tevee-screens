// T175 : une marque écrite dans une transaction (`writePayloadKey(clé, valeur, tx)`)
// compare le bail APRÈS l'UPDATE, sous le verrou de la ligne : un renouvellement
// validé entre-temps ne la fait plus prendre pour perdue ; un bail vraiment perdu
// annule toute la transaction. Vrai runner, base PGlite, aucune date fixe.
//
// Limite : PGlite n'a qu'une connexion, et toute requête hors transaction attend la
// fin de celle en cours. Le renouvellement « validé sur une autre connexion » est
// donc simulé dans la transaction elle-même, juste avant que l'UPDATE parte (là où
// l'ancien code avait déjà figé la liste des bails acceptés).
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { jobs, screens } from "@/server/db/schema";
import { JobLeaseLostError, runNextJob, type JobRun, type JobWriteDb } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
  b.logs.length = 0;
});
afterEach(() => b?.close());
afterAll(closeSharedDatabase);

const row = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenName = async () =>
  (await b.handle.db.select({ name: screens.name }).from(screens).where(eq(screens.id, b.ids.screen1)))[0]!.name;
const STOLEN = () => new Date(Date.now() + 3_600_000);
const warnings = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);

async function prepareJob() {
  const [job] = await b.handle.db
    .insert(jobs)
    .values({ clientId: b.ids.A, type: "prepare_screen", payload: { screenId: b.ids.screen1 }, createdByRole: "admin" })
    .returning();
  return job!.id;
}

/** Exécute une tâche dont le handler fait `work` ; une erreur levée par `work` remonte au runner. */
async function runJob(work: (run: JobRun) => Promise<void>, deps: Bench["deps"] = b.deps) {
  const handler = {
    async run(run: JobRun) {
      await work(run);
      return { status: "succeeded" as const };
    },
  };
  expect(await runNextJob(deps, { prepare_screen: handler })).toBe(true);
}

/** Une autre écriture de la même transaction, pour vérifier qu'elle est gardée ou annulée avec la marque. */
const renameScreen = (tx: JobWriteDb, name: string) => tx.update(screens).set({ name }).where(eq(screens.id, b.ids.screen1));

/**
 * `tx` dont le premier UPDATE exécuté attend d'abord `hook` : le moment entre le
 * début de `writePayloadKey` (où l'ancien code figeait la liste) et l'UPDATE lui-même.
 */
function beforeFirstUpdate(tx: JobWriteDb, hook: () => Promise<void>): JobWriteDb {
  let armed = true;
  const wrap = (target: object): object =>
    new Proxy(target, {
      get(t, p) {
        const v: unknown = Reflect.get(t, p, t);
        if (typeof v !== "function") return v;
        if (p === "then") {
          return (ok?: (x: unknown) => unknown, ko?: (e: unknown) => unknown) => {
            const first = armed ? ((armed = false), hook()) : Promise.resolve();
            return first.then(() => (v as (a?: unknown, c?: unknown) => Promise<unknown>).call(t, ok, ko), ko);
          };
        }
        return (...args: unknown[]) => {
          const result: unknown = (v as (...a: unknown[]) => unknown).apply(t, args);
          return result !== null && typeof result === "object" ? wrap(result) : result;
        };
      },
    });
  return new Proxy(tx, {
    get(t, p) {
      if (p === "update") return (...args: Parameters<JobWriteDb["update"]>) => wrap(t.update(...args));
      return Reflect.get(t, p, t) as unknown;
    },
  });
}

describe("writePayloadKey dans une transaction (T175)", () => {
  it("bail détenu : la marque est écrite et validée avec le reste de la transaction", async () => {
    const id = await prepareJob();
    await runJob(async (run) => {
      await b.deps.db.transaction(async (tx) => {
        await renameScreen(tx, "Vitrine T175");
        await run.writePayloadKey("marque", { n: 1 }, tx);
      });
    });
    const job = await row(id);
    expect(job.payload).toMatchObject({ screenId: b.ids.screen1, marque: { n: 1 } });
    expect(job.status).toBe("succeeded");
    expect(await screenName()).toBe("Vitrine T175");
    expect(warnings()).toEqual([]);
  });

  it("bail repris avant l'appel : rien d'écrit, JobLeaseLostError, toute la transaction annulée", async () => {
    const id = await prepareJob();
    const nameBefore = await screenName();
    const payloadBefore = (await row(id)).payload;
    const stolen = STOLEN();
    let thrown: unknown;
    let inside: Record<string, unknown> | undefined;
    await runJob(async (run) => {
      // Un autre worker a repris la tâche (écriture validée, hors de la transaction).
      await b.handle.db.update(jobs).set({ runAfter: stolen }).where(eq(jobs.id, id));
      try {
        await b.deps.db.transaction(async (tx) => {
          await renameScreen(tx, "Ne doit pas rester");
          try {
            await run.writePayloadKey("marque", { n: 1 }, tx);
          } catch (error) {
            // L'UPDATE (sur `id` + `running`) a déjà modifié la ligne dans la transaction…
            inside = (await tx.select({ p: jobs.payload }).from(jobs).where(eq(jobs.id, id)))[0]!.p;
            throw error;
          }
        });
      } catch (error) {
        thrown = error;
        throw error;
      }
    });
    expect(thrown).toBeInstanceOf(JobLeaseLostError);
    expect(inside).toMatchObject({ marque: { n: 1 } });
    // … et c'est l'annulation de la transaction qui la défait, avec l'autre écriture.
    const job = await row(id);
    expect(job.payload).toEqual(payloadBefore);
    expect(job.status).toBe("running");
    expect(job.runAfter!.getTime()).toBe(stolen.getTime());
    expect(await screenName()).toBe(nameBefore);
    expect(b.logs.map((l) => l.message)).toEqual([`Tâche ${id}\u00a0: reprise par un autre worker, marque « marque » non écrite.`]);
  });

  it("tâche close entre-temps (aucune ligne rendue) : rien d'écrit, journal « déjà close »", async () => {
    const id = await prepareJob();
    const nameBefore = await screenName();
    await runJob(async (run) => {
      await b.handle.db.update(jobs).set({ status: "failed", runAfter: null }).where(eq(jobs.id, id));
      await b.deps.db.transaction(async (tx) => {
        await renameScreen(tx, "Ne doit pas rester");
        await run.writePayloadKey("marque", 1, tx);
      });
    });
    expect((await row(id)).payload).not.toHaveProperty("marque");
    expect(await screenName()).toBe(nameBefore);
    expect(b.logs.map((l) => l.message)).toEqual([`Tâche ${id}\u00a0: déjà close entre-temps, marque « marque » non écrite.`]);
  });

  it("bail déjà vu perdu par extendLease : aucune écriture tentée, la transaction est annulée", async () => {
    const id = await prepareJob();
    const nameBefore = await screenName();
    await runJob(async (run) => {
      await b.handle.db.update(jobs).set({ runAfter: STOLEN() }).where(eq(jobs.id, id));
      expect(await run.extendLease()).toBe(false);
      await b.deps.db.transaction(async (tx) => {
        await renameScreen(tx, "Ne doit pas rester");
        await run.writePayloadKey("marque", 1, tx);
      });
    });
    expect((await row(id)).payload).not.toHaveProperty("marque");
    expect(await screenName()).toBe(nameBefore);
    expect(b.logs.map((l) => l.message)).toEqual([
      `Tâche ${id}\u00a0: bail perdu (reprise par un autre worker).`,
      `Tâche ${id}\u00a0: reprise par un autre worker, marque « marque » non écrite.`,
    ]);
  });

  it("renouvellement réussi juste avant l'appel : la marque est écrite", async () => {
    const id = await prepareJob();
    await runJob(async (run) => {
      const before = (await row(id)).runAfter!.getTime();
      b.shift(5_000);
      expect(await run.extendLease()).toBe(true);
      expect((await row(id)).runAfter!.getTime()).toBeGreaterThan(before);
      await b.deps.db.transaction(async (tx) => {
        await renameScreen(tx, "Après renouvellement");
        await run.writePayloadKey("marque", "écrite", tx);
      });
    });
    expect((await row(id)).payload.marque).toBe("écrite");
    expect((await row(id)).status).toBe("succeeded");
    expect(await screenName()).toBe("Après renouvellement");
    expect(warnings()).toEqual([]);
  });

  it("renouvellement en vol (base à sa nouvelle fin, pas encore rangée dans le bail) : écrite, pas de bail perdu à tort", async () => {
    let clock = new Date();
    const deps = { ...b.deps, now: () => clock };
    const id = await prepareJob();
    let renewal: Promise<boolean> | undefined;
    let next: Date | undefined;
    await runJob(async (run) => {
      const lease = (await row(id)).runAfter!;
      await deps.db.transaction(async (tx) => {
        const hooked = beforeFirstUpdate(tx, async () => {
          // Le renouvellement commence APRÈS le début de l'écriture de la marque…
          clock = new Date(clock.getTime() + 5_000);
          next = new Date(clock.getTime() + deps.config.jobLeaseMs);
          let settled = false;
          renewal = run.extendLease();
          void renewal.then(() => (settled = true));
          await new Promise((resolve) => setTimeout(resolve, 0));
          // (PGlite : sa requête attend la fin de la transaction, `lease` n'a pas encore changé.)
          expect(settled).toBe(false);
          // … et il est validé (« sur une autre connexion ») avant que l'UPDATE de la marque parte.
          await tx.update(jobs).set({ runAfter: next }).where(eq(jobs.id, id));
        });
        await renameScreen(tx, "Renouvellement en vol");
        await run.writePayloadKey("marque", { n: 2 }, hooked);
        // Échafaudage du test : la vraie requête du renouvellement, qui attend la fin de la
        // transaction, cherche encore l'ancien bail. On le remet pour qu'elle passe.
        await tx.update(jobs).set({ runAfter: lease }).where(eq(jobs.id, id));
      });
      expect(await renewal!).toBe(true);
    }, deps);
    const job = await row(id);
    expect(job.payload.marque).toEqual({ n: 2 });
    expect(job.status).toBe("succeeded");
    expect(next).toBeDefined();
    expect(await screenName()).toBe("Renouvellement en vol");
    expect(warnings()).toEqual([]);
  });

  it("valeur null : JSON null écrit ; undefined : clé retirée", async () => {
    const id = await prepareJob();
    const jsonType = async () =>
      (
        await b.handle.db
          .select({ t: sql<string | null>`jsonb_typeof(${jobs.payload} -> 'marque')` })
          .from(jobs)
          .where(eq(jobs.id, id))
      )[0]!.t;
    await runJob(async (run) => {
      await b.deps.db.transaction(async (tx) => {
        await run.writePayloadKey("marque", null, tx);
      });
      expect((await row(id)).payload).toHaveProperty("marque", null);
      expect(await jsonType()).toBe("null");
      await b.deps.db.transaction(async (tx) => {
        await run.writePayloadKey("marque", undefined, tx);
      });
      expect((await row(id)).payload).not.toHaveProperty("marque");
      expect(await jsonType()).toBeNull();
    });
    expect((await row(id)).payload).toEqual({ screenId: b.ids.screen1 });
    expect(warnings()).toEqual([]);
  });
});
