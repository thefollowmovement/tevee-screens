// T85a — envoi d'un média, annulation (57014) pendant la validation : elle
// arrive sous deux formes, `QUERY_TIMEOUT` avec 57014 pour cause (le délai de
// l'app), ou 57014 seul (l'annulation d'une requête atteint la suivante, vu
// sous forte charge). Vrai PostgreSQL, base ouverte comme celle de l'app web.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { hideQueryData } from "@/server/db/errors-without-data";
import { clients, jobs, media, restaurants, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { importMedia, type MediaServiceDeps } from "./import";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

describe.skipIf(!POSTGRES_BIN)("T85a — validation de l'envoi annulée par la base", () => {
  let pg: PostgresReel;
  /** Observe et prépare : ni délai, ni protection. */
  let direct: DatabaseHandle;
  let web: DatabaseHandle;
  let storageDir: string;
  let deps: MediaServiceDeps;
  let ctx: AccessContext;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-85");
    await pg.creerBase("annulation_t85a");
    direct = createDatabase(pg.url("annulation_t85a"));
    web = hideQueryData(createDatabase(pg.url("annulation_t85a"), { queryTimeoutSeconds: 1 }));
    await direct.migrate();
    const [client] = await direct.db.insert(clients).values({ name: "Bistrot" }).returning();
    await direct.db.insert(restaurants).values({ clientId: client!.id, name: "Bistrot" });
    const [user] = await direct.db.insert(users).values({ email: "a@example.com", name: "A", role: "client", clientId: client!.id }).returning();
    ctx = { userId: user!.id, role: "client", clientId: client!.id };
  }, 180_000);
  afterAll(async () => {
    await web?.close();
    await direct?.close();
    await pg?.arreter();
  }, 60_000);
  beforeEach(async () => {
    storageDir = await mkdtemp(path.join(os.tmpdir(), "t85a-"));
    deps = { data: createDataAccess(web.db), storageDir, tools: async () => NO_MEDIA_TOOLS };
  });
  afterEach(async () => {
    await direct.db.execute(sql`drop trigger if exists lente on media`);
    await direct.db.delete(jobs);
    await direct.db.delete(media);
    await rm(storageDir, { recursive: true, force: true });
  });

  /** Déclencheur « deferred » : exécuté pendant le COMMIT. */
  async function duringCommit(body: string): Promise<void> {
    await direct.db.execute(sql.raw(`create or replace function lente() returns trigger language plpgsql as $$ begin ${body} return null; end $$`));
    await direct.db.execute(sql`create constraint trigger lente after insert on media deferrable initially deferred for each row execute function lente()`);
  }
  const send = () => importMedia(ctx, { fileName: "promo.png", buffer: MAGIC.png() }, deps);
  const files = async () => (await readdir(path.join(storageDir, "media"), { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name).sort();
  const rows = async () => (await direct.db.select().from(media)).map((row) => `${row.id}.png`).sort();
  /** Codes de l'erreur et de ses causes, dans l'ordre. */
  const codes = (error: unknown): unknown[] => {
    const { code, cause } = (error ?? {}) as { code?: unknown; cause?: unknown };
    return [...(code === undefined ? [] : [code]), ...(cause === undefined ? [] : codes(cause))];
  };

  it.each([
    ["57014 seul", 0.6, ["57014"]],
    ["QUERY_TIMEOUT, 57014 pour cause", 10, ["QUERY_TIMEOUT", "57014"]],
  ])("%s : échec annoncé, ni ligne, ni tâche, ni fichier ; l'envoi suivant réussit", async (form, seconds, expected) => {
    // « 57014 seul » : le serveur s'annule lui-même avant le délai de l'app, comme une annulation destinée à une autre requête.
    await duringCommit(form === "57014 seul" ? `perform pg_cancel_backend(pg_backend_pid()); perform pg_sleep(${seconds});` : `perform pg_sleep(${seconds});`);
    const error = await send().then(() => null, (e: unknown) => e);
    expect(codes(error)).toEqual(expected);
    expect(await rows()).toEqual([]);
    expect(await direct.db.$count(jobs)).toBe(0);
    expect(await files()).toEqual([]);

    await direct.db.execute(sql`drop trigger lente on media`);
    const { media: row } = await send();
    expect(await rows()).toEqual([`${row.id}.png`]);
    expect(await files()).toEqual([`${row.id}.png`]);
  }, 30_000);

  it("annulation qui arrive tout près de la fin de la validation, plusieurs envois à la fois : aucun média sans fichier, aucun faux succès", async () => {
    await duringCommit("perform pg_sleep(0.9 + random() * 0.2);");
    const results = await Promise.allSettled(Array.from({ length: 24 }, send));
    // Une validation encore en cours a le temps de finir.
    const busy = async () => {
      const others = await direct.db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state <> 'idle'`);
      return (others as unknown as unknown[]).length;
    };
    await expect.poll(busy, { timeout: 20_000 }).toBe(0);
    const saved = await rows();
    const kept = await files();
    for (const file of saved) expect(kept).toContain(file);
    for (const result of results) if (result.status === "fulfilled") expect(saved).toContain(`${result.value.media.id}.png`);
    expect(await direct.db.$count(jobs)).toBe(saved.length);
  }, 60_000);
});
