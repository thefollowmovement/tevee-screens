// QA T83b — vrai PostgreSQL : la validation (COMMIT) de l'envoi elle-même
// échoue, est coupée par le serveur, ou tarde plus que le délai de l'app.
// (`breakQueries` ne touche pas au COMMIT de PGlite : ces cas n'y sont pas essayés.)
// Un déclencheur « deferred » s'exécute pendant le COMMIT.
import { access, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { clients, jobs, media, restaurants, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { importMedia, type MediaServiceDeps } from "./import";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

describe.skipIf(!POSTGRES_BIN)("QA T83b — panne pendant la validation de l'envoi", () => {
  let pg: PostgresReel;
  let handle: DatabaseHandle;
  let deps: MediaServiceDeps;
  let storageDir: string;
  let ctx: AccessContext;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-83");
    await pg.creerBase("envoi_t83b");
    handle = createDatabase(pg.url("envoi_t83b"), { queryTimeoutSeconds: 1 });
    await handle.migrate();
    const [client] = await handle.db.insert(clients).values({ name: "Bistrot" }).returning();
    await handle.db.insert(restaurants).values({ clientId: client!.id, name: "Bistrot" });
    const [user] = await handle.db.insert(users).values({ email: "a@example.com", name: "A", role: "client", clientId: client!.id }).returning();
    ctx = { userId: user!.id, role: "client", clientId: client!.id } as AccessContext;
  }, 180_000);
  afterAll(async () => {
    await handle?.close();
    await pg?.arreter();
  }, 60_000);
  beforeEach(async () => {
    storageDir = await mkdtemp(path.join(os.tmpdir(), "qa-t83b-"));
    deps = { data: createDataAccess(handle.db), storageDir, tools: async () => NO_MEDIA_TOOLS };
  });
  afterEach(async () => {
    await handle.db.execute(sql`drop trigger if exists panne on media`);
    await handle.db.delete(jobs);
    await handle.db.delete(media);
    await rm(storageDir, { recursive: true, force: true });
  });

  async function onCommit(body: string): Promise<void> {
    await handle.db.execute(sql.raw(`create or replace function panne() returns trigger language plpgsql as $$ begin ${body} return null; end $$`));
    await handle.db.execute(sql`create constraint trigger panne after insert on media deferrable initially deferred for each row execute function panne()`);
  }
  const send = () => importMedia(ctx, { fileName: "promo.png", buffer: MAGIC.png() }, deps);
  const files = async () => (await readdir(path.join(storageDir, "media"), { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name);
  const counts = async () => [await handle.db.$count(media), await handle.db.$count(jobs)];

  it("témoin : sans panne, une ligne, sa tâche, son fichier", async () => {
    const { media: row } = await send();
    expect(await counts()).toEqual([1, 1]);
    expect(await files()).toEqual([`${row.id}.png`]);
  });

  it("COMMIT refusé : ni ligne, ni tâche, ni fichier", async () => {
    await onCommit("raise exception 'refus' using errcode = '23514';");
    await expect(send()).rejects.toThrow();
    expect(await counts()).toEqual([0, 0]);
    expect(await files()).toEqual([]);
  });

  // Un fichier en trop est permis ici : le nettoyage du worker (T35) l'efface.
  it("connexion coupée par le serveur pendant le COMMIT : ni ligne, ni tâche ; l'envoi suivant réussit", async () => {
    await onCommit("perform pg_terminate_backend(pg_backend_pid()); perform pg_sleep(1);");
    await expect(send()).rejects.toThrow();
    expect(await counts()).toEqual([0, 0]);
    await handle.db.execute(sql`drop trigger panne on media`);
    await send();
    expect(await counts()).toEqual([1, 1]);
  });

  it("COMMIT plus long que le délai de l'app : une ligne validée garde toujours son fichier", async () => {
    await onCommit("perform pg_sleep(4);");
    await send().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 6000));
    const rows = await handle.db.select().from(media);
    expect([0, 1]).toContain(rows.length);
    expect(await files()).toHaveLength(rows.length);
    for (const row of rows) await expect(access(path.join(storageDir, "media", `${row.id}.png`))).resolves.toBeUndefined();
    expect(await handle.db.$count(jobs)).toBe(rows.length);
  }, 30_000);

  it("COMMIT que le serveur finit APRÈS que l'app a abandonné la connexion : le média enregistré garde son fichier", async () => {
    // Comme un disque de la base figé pendant l'écriture : l'annulation demandée par le pilote n'a pas d'effet.
    await onCommit("for i in 1..30 loop begin perform pg_sleep(0.3); exception when query_canceled then null; end; end loop;");
    await expect(send()).rejects.toThrow();
    // Le COMMIT aboutit plus tard : la ligne et sa tâche apparaissent.
    await expect.poll(counts, { timeout: 20_000, interval: 250 }).toEqual([1, 1]);
    const [row] = await handle.db.select().from(media);
    expect(await files()).toEqual([`${row!.id}.png`]);
  }, 40_000);
});
