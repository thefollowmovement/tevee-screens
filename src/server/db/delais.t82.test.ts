// T82 — délais du pilote PostgreSQL : ce qui est écrit dans DATABASE_URL reste
// valable quand le code ne demande rien ; une transaction qui attend une
// connexion libre n'attend plus sans fin.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createDatabase, type DatabaseHandle } from "./client";

interface Pilote {
  options: { query_timeout: number; queue_timeout: number; max: number };
  stats: { leased: number; waiting: number };
}
const pilote = (handle: DatabaseHandle) => (handle.db as unknown as { $client: Pilote }).$client;

describe("T82 — délais : adresse ou code", () => {
  // Aucune connexion n'est ouverte tant qu'aucune requête n'est envoyée.
  const URL = "postgres://utilisateur:factice@127.0.0.1:1/base";
  it.each([
    ["absent, adresse avec délais : ceux de l'adresse", "?query_timeout=7&queue_timeout=3", undefined, 7, 3],
    ["absent, adresse sans délai : aucun", "", undefined, 0, 0],
    ["0 (worker) : aucun, même si l'adresse en a", "?query_timeout=7&queue_timeout=3", 0, 0, 0],
    ["15 (app web) : 15, même si l'adresse en a", "?query_timeout=7&queue_timeout=3", 15, 15, 15],
  ])("%s", (_cas, suite, queryTimeoutSeconds, requete, attente) => {
    const { options } = pilote(createDatabase(`${URL}${suite}`, { queryTimeoutSeconds }));
    expect([options.query_timeout, options.queue_timeout]).toEqual([requete, attente]);
  });
});

describe.skipIf(!POSTGRES_BIN)("T82 — vrai PostgreSQL : toutes les connexions occupées", () => {
  let pg: PostgresReel;
  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-82");
    await pg.creerBase("delais_t82");
  }, 120_000);
  afterAll(async () => {
    await pg?.arreter();
  }, 60_000);

  it("une transaction de plus échoue au bout du délai sans jamais commencer, puis tout remarche", async () => {
    const handle = createDatabase(pg.url("delais_t82"), { queryTimeoutSeconds: 1 });
    try {
      await handle.db.execute(sql`create table essais (id int)`);
      let liberer = () => {};
      const fin = new Promise<void>((resolve) => (liberer = resolve));
      let ouvertes = 0;
      // Transactions ouvertes sans requête en cours : le délai par requête ne les arrête pas.
      const occupees = Array.from({ length: pilote(handle).options.max }, () =>
        handle.db.transaction(async (tx) => {
          await tx.execute(sql`select 1`);
          ouvertes++;
          await fin;
        }),
      );
      await expect.poll(() => ouvertes, { timeout: 20_000 }).toBe(occupees.length);

      let commencee = false;
      const ecrire = () =>
        handle.db.transaction(async (tx) => {
          commencee = true;
          await tx.execute(sql`insert into essais values (1)`);
        });
      await expect(ecrire()).rejects.toMatchObject({ code: "QUEUE_TIMEOUT" });
      expect(pilote(handle).stats).toMatchObject({ leased: occupees.length, waiting: 0 });

      liberer();
      await Promise.all(occupees);
      expect(commencee).toBe(false);
      expect([...((await handle.db.execute(sql`select * from essais`)) as unknown as unknown[])]).toEqual([]);
      await ecrire();
      expect([...((await handle.db.execute(sql`select * from essais`)) as unknown as unknown[])]).toHaveLength(1);
      expect(pilote(handle).stats).toMatchObject({ leased: 0, waiting: 0 });
    } finally {
      await handle.close();
    }
  }, 60_000);
});
