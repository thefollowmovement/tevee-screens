// T38 : `b.shift` règle ensemble `deps.now` et `now()` en base (`created_at`, et
// `updated_at` à l'insertion), que l'heure simulée soit avant ou après la vraie
// date. Les dates posées par l'application avec `new Date()` (`updated_at` après
// une modification…) restent à la vraie date (liste : `Bench.shift`).
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { jobs } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

const baseNow = async () => {
  const { rows } = (await b.handle.db.execute(sql`select now() as t`)) as unknown as { rows: { t: string }[] };
  return new Date(rows[0]!.t).getTime();
};
const near = (a: number, expected: number) => expect(Math.abs(a - expected)).toBeLessThan(30_000);

it.each(["2020-03-29T00:59:00Z", "2026-12-10T10:00:00Z", "2099-10-25T00:30:00Z"])("%s : tâche, base et worker à la même heure", async (iso) => {
  const at = Date.parse(iso);
  const real = Date.now();
  b.shift(at - Date.now());
  const [job] = await b.handle.db.insert(jobs).values({ type: "publish", payload: { screenId: b.ids.screen1 } }).returning();
  near(job!.createdAt.getTime(), at);
  near(job!.updatedAt.getTime(), at);
  near(await baseNow(), at);
  near(b.deps.now().getTime(), at);
  // Le reste du test garde son horloge (`Date` n'est changé que pendant l'appel à la base).
  near(Date.now(), real);
  // Dans une transaction aussi, et après une erreur de la base.
  await expect(b.handle.db.execute(sql`select 1 / 0`)).rejects.toThrow();
  near(Date.now(), real);
  await b.handle.db.transaction(async (tx) => {
    await tx.update(jobs).set({ createdAt: sql`now()` }).where(eq(jobs.id, job!.id));
  });
  near((await b.handle.db.select().from(jobs))[0]!.createdAt.getTime(), at);
  b.shift(0);
  near(await baseNow(), real);
});

it("nouveau banc : le décalage du test précédent est oublié", async () => {
  b.shift(1_000 * 86_400_000);
  await b.close();
  b = await createBench();
  near(await baseNow(), Date.now());
  near(b.deps.now().getTime(), Date.now());
});
