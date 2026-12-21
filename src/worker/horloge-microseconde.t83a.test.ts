// T83a : l'horloge des bases de test avance d'une microseconde par requête,
// comme le vrai PostgreSQL. Sans cela, deux tâches créées l'une après l'autre
// dans la même milliseconde passaient dans l'ordre de leur identifiant, tiré au
// sort. Ici, l'horloge est figée et les identifiants sont dans le mauvais ordre.
import { asc, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clients, jobs } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { DEFAULT_WORKER_CONFIG } from "./config";
import { claimNextJob } from "./jobs/runner";

const INSTANT = Date.UTC(2026, 9, 25, 0, 30);
let handle: DatabaseHandle;
let instant = INSTANT;
let owners: string[];

beforeAll(async () => {
  handle = createDatabase("pglite:memory");
  await handle.migrate();
  reglerHorlogeBase(handle.db, () => instant);
  owners = (await handle.db.insert(clients).values([{ name: "Le Comptoir" }, { name: "Boulangerie Martin" }]).returning()).map((c) => c.id);
});
afterAll(() => handle?.close());
beforeEach(async () => {
  await handle.db.delete(jobs);
  instant += 1; // Une milliseconde neuve par test.
});

/** Tâches créées une par une, chacune avec un identifiant plus petit que la précédente, un client sur deux. */
async function createInOrder(count: number): Promise<string[]> {
  const ids = Array.from({ length: count }, (_, i) => `tache-${String(count - i).padStart(4, "0")}`);
  for (const [i, id] of ids.entries()) {
    await handle.db.insert(jobs).values({ id, type: "sync_campaign", clientId: owners[i % 2]!, createdByRole: "admin", payload: {} });
  }
  return ids;
}
/** Heure de la base (`now()`), à la microseconde, en UTC. */
async function baseNow(on: Pick<DatabaseHandle["db"], "execute"> = handle.db): Promise<string> {
  const { rows } = (await on.execute(sql`select to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') as n`)) as unknown as { rows: { n: string }[] };
  return rows[0]!.n;
}
const stored = () =>
  handle.db.select({ id: jobs.id, createdAt: jobs.createdAt }).from(jobs).orderBy(asc(jobs.createdAt), asc(jobs.id));

describe("T83a : tâches créées dans la même milliseconde", () => {
  it("lues dans l'ordre de leur création, sans quitter cette milliseconde", async () => {
    const ids = await createInOrder(40);
    const rows = await stored();
    expect(rows.map((r) => r.id)).toEqual(ids);
    for (const r of rows) expect(r.createdAt.getTime()).toBe(instant);
  });

  it("prises par le worker dans l'ordre de leur création, même pour deux clients différents", async () => {
    const ids = await createInOrder(6);
    const deps = { db: handle.db, now: () => new Date(instant), config: { ...DEFAULT_WORKER_CONFIG, storageDir: "/inutilise" } };
    const taken: string[] = [];
    for (let job = await claimNextJob(deps); job; job = await claimNextJob(deps)) taken.push(job.id);
    expect(taken).toEqual(ids);
  });

  it("dans une transaction, `now()` reste la même (règle PostgreSQL)", async () => {
    const seen = await handle.db.transaction(async (tx) => [await baseNow(tx), await baseNow(tx), await baseNow(tx)]);
    expect(new Set(seen).size).toBe(1);
  });

  it("horloge figée pendant plus de mille requêtes : jamais la milliseconde suivante", async () => {
    let last = "";
    for (let i = 0; i < 1_100; i++) {
      const read = await baseNow();
      expect(read >= last).toBe(true);
      last = read;
    }
    expect(last).toBe(`${new Date(instant).toISOString().slice(0, -1).replace("T", " ")}999`);
  });
});
