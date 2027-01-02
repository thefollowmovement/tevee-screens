// QA T85a — le brief : « jamais de fichier effacé alors que le média a pu être
// enregistré ». `importMedia` efface le fichier dès que la base répond 57014 ;
// ces tests cherchent un 57014 reçu APRÈS l'enregistrement. Vrai PostgreSQL.
//  - Réplication synchrone sans réplique : le COMMIT est écrit, puis attend.
//    Une annulation, un délai ou une coupure tombe alors forcément après.
//  - Pluie d'annulations sur chaque connexion de l'app pendant 150 envois.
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

const BASE = "annulation_qa_t85a";

describe.skipIf(!POSTGRES_BIN)("QA T85a — annulation après l'enregistrement du média", () => {
  let pg: PostgresReel;
  let direct: DatabaseHandle;
  let web: DatabaseHandle;
  let storageDir: string;
  let deps: MediaServiceDeps;
  let ctx: AccessContext;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-85");
    await pg.creerBase(BASE);
    direct = createDatabase(pg.url(BASE));
    web = hideQueryData(createDatabase(pg.url(BASE), { queryTimeoutSeconds: 1 }));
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
    storageDir = await mkdtemp(path.join(os.tmpdir(), "qa-t85a-"));
    deps = { data: createDataAccess(web.db), storageDir, tools: async () => NO_MEDIA_TOOLS };
  });
  afterEach(async () => {
    await replica(false);
    await direct.db.execute(sql`drop trigger if exists courte on media`);
    await direct.db.delete(jobs);
    await direct.db.delete(media);
    await rm(storageDir, { recursive: true, force: true });
  });

  /** `true` : tout COMMIT attend, une fois écrit, une réplique qui n'existe pas. */
  async function replica(expected: boolean): Promise<void> {
    await pg.admin(expected ? "alter system set synchronous_standby_names = 'absente'" : "alter system reset synchronous_standby_names");
    await pg.admin("select pg_reload_conf()");
    const setting = async () => ((await direct.db.execute(sql`show synchronous_standby_names`)) as unknown as { synchronous_standby_names: string }[])[0]!.synchronous_standby_names;
    await expect.poll(setting, { timeout: 10_000 }).toBe(expected ? "absente" : "");
  }
  /** Agit (`pg_cancel_backend`…) sur la connexion dont le COMMIT, déjà écrit, attend la réplique. */
  async function onRecordedCommit(action: string): Promise<void> {
    const waiting = async () => ((await direct.db.execute(sql`select pid from pg_stat_activity where datname = ${BASE} and wait_event = 'SyncRep'`)) as unknown as { pid: number }[])[0]?.pid;
    await expect.poll(waiting, { timeout: 5_000, interval: 10 }).toBeTypeOf("number");
    await pg.admin(`select ${action}(${await waiting()})`);
  }
  const send = () => importMedia(ctx, { fileName: "promo.png", buffer: MAGIC.png() }, deps);
  const files = async () => (await readdir(path.join(storageDir, "media"), { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name).sort();
  const rows = async () => (await direct.db.select().from(media)).map((row) => `${row.id}.png`).sort();

  it.each([
    ["57014 seul (annulation venue d'ailleurs)", "pg_cancel_backend"],
    ["connexion coupée par le serveur", "pg_terminate_backend"],
    ["délai de l'app dépassé, puis annulation", null],
  ])("média déjà enregistré, %s : succès annoncé, le fichier et la tâche restent", async (_what, action) => {
    await replica(true);
    const sent = send();
    sent.catch(() => undefined);
    if (action) await onRecordedCommit(action);
    const { media: row } = await sent;
    expect(await rows()).toEqual([`${row.id}.png`]);
    expect(await files()).toEqual([`${row.id}.png`]);
    await replica(false);
    expect(await direct.db.$count(jobs)).toBe(1);
  }, 30_000);

  it("pluie d'annulations pendant 150 envois : jamais un média sans fichier, ni un succès sans média", async () => {
    // La validation dure de 0 à 6 ms : les annulations tombent avant, pendant et juste après.
    await direct.db.execute(sql.raw("create or replace function courte() returns trigger language plpgsql as $$ begin perform pg_sleep(random() * 0.006); return null; end $$"));
    await direct.db.execute(sql`create constraint trigger courte after insert on media deferrable initially deferred for each row execute function courte()`);
    let raining = true;
    // Boucle dans le serveur : bien plus serrée que des requêtes une par une.
    const storm = `do $$ begin for i in 1..200 loop
      perform pg_stat_clear_snapshot();
      perform pg_cancel_backend(pid) from pg_stat_activity where datname = '${BASE}' and pid <> pg_backend_pid() and state = 'active' and query ilike 'commit%' and random() < 0.3;
      perform pg_sleep(0.001);
    end loop; end $$`;
    const rain = (async () => {
      while (raining) await direct.db.execute(sql.raw(storm));
    })();
    const codes: Record<string, number> = {};
    let ok = 0;
    for (let round = 0; round < 30; round++) {
      const results = await Promise.allSettled(Array.from({ length: 5 }, send));
      for (const result of results) {
        if (result.status === "fulfilled") {
          ok++;
          expect(await rows()).toContain(`${result.value.media.id}.png`);
        } else {
          const code = String((result.reason as { code?: unknown }).code);
          codes[code] = (codes[code] ?? 0) + 1;
        }
      }
    }
    raining = false;
    await rain;
    const saved = await rows();
    const kept = await files();
    expect(saved.filter((file) => !kept.includes(file))).toEqual([]);
    expect(await direct.db.$count(jobs)).toBe(saved.length);
    expect(saved.length).toBeGreaterThanOrEqual(ok);
    // Le test a bien visé des validations en cours.
    if (process.env.QA_VERBEUX) process.stdout.write(`pluie : ${ok} succès, ${JSON.stringify(codes)}, ${saved.length} lignes, ${kept.length} fichiers\n`);
    expect(codes["57014"]).toBeGreaterThan(0);
    expect(ok).toBeGreaterThan(0);
  }, 60_000);
});

// Sans PostgreSQL : chaque forme d'erreur que le pilote peut donner à la
// validation. Seule une annulation confirmée par la base (57014) permet
// d'effacer ; un délai dont la réponse n'est jamais venue laisse un doute.
describe("QA T85a — quelles erreurs permettent d'effacer le fichier", () => {
  const CTX: AccessContext = { userId: "u", role: "client", clientId: "c" };
  const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const canceled = { code: "57014", severity: "ERROR" };
  const unanswered = { code: "CANCEL_UNANSWERED" };

  async function fail(failure: object, recorded: boolean) {
    const storageDir = await mkdtemp(path.join(os.tmpdir(), "qa-t85a-"));
    const row = { id: ID, clientId: "c", name: "promo", mimeType: "image/png", type: "image" };
    const data = {
      media: {
        createWithUpload: async (_ctx: unknown, _input: unknown, place: (created: unknown) => Promise<void>) => {
          await place({ media: row, job: { id: "j" } });
          throw Object.assign(new Error("Requête à la base (transaction) impossible"), failure);
        },
        get: async () => (recorded ? row : Promise.reject(new Error("introuvable"))),
      },
    } as unknown as MediaServiceDeps["data"];
    try {
      const outcome = await importMedia(CTX, { fileName: "promo.png", buffer: MAGIC.png() }, { data, storageDir, tools: async () => NO_MEDIA_TOOLS }).then(
        () => "succès",
        () => "échec",
      );
      const left = await readdir(path.join(storageDir, "media"));
      return [outcome, left.includes(`${ID}.png`) ? "gardé" : "effacé"];
    } finally {
      await rm(storageDir, { recursive: true, force: true });
    }
  }

  it.each([
    ["57014 seul", canceled],
    ["57014 en cause", { cause: canceled }],
    ["QUERY_TIMEOUT confirmé", { code: "QUERY_TIMEOUT", cause: canceled }],
  ])("%s : effacé, échec annoncé", async (_what, failure) => {
    expect(await fail(failure, false)).toEqual(["échec", "effacé"]);
  });

  it.each([
    ["QUERY_TIMEOUT sans réponse à l'annulation", { code: "QUERY_TIMEOUT", cause: unanswered }],
    ["QUERY_TIMEOUT sans cause", { code: "QUERY_TIMEOUT" }],
    ["QUERY_TIMEOUT, serveur qui s'arrête", { code: "QUERY_TIMEOUT", cause: { code: "57P01", severity: "FATAL" } }],
    ["connexion fermée faute de réponse", { code: "CONNECTION_DESTROYED", cause: unanswered }],
    ["connexion fermée, 57014 plus bas", { code: "CONNECTION_DESTROYED", cause: canceled }],
    ["57014 fatal", { code: "57014", severity: "FATAL" }],
  ])("%s : gardé ; succès seulement si le média est bien là", async (_what, failure) => {
    expect(await fail(failure, false)).toEqual(["échec", "gardé"]);
    expect(await fail(failure, true)).toEqual(["succès", "gardé"]);
  });
});
