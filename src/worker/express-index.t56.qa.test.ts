// QA T56 : l'index `jobs_client_broadcast_type_idx` (migration 0019) ne change
// que la façon de lire, jamais la réponse. Les vraies lectures (passage du
// worker, changement de client d'un écran, page « Diffusion express ») sont
// rejouées sur les mêmes données sans puis avec l'index, dont des tâches
// anormales : sans client, sans diffusion, diffusion nulle ou d'un autre type,
// diffusion d'un autre client. Aucune durée mesurée ; horloge du worker fixe.
import { readFileSync } from "node:fs";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { hasLiveExpress } from "@/server/auth/repositories/express-release";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { MIGRATIONS_FOLDER } from "@/server/db/client";
import { expressBroadcasts, jobs } from "@/server/db/schema";
import { withQueryLog, type LoggedQuery } from "@/test-utils/query-log";
import type { WorkerDeps } from "./deps";
import { scheduleExpressCleanups } from "./jobs/express";

const INDEX = "jobs_client_broadcast_type_idx";
const MIGRATION = readFileSync(path.join(MIGRATIONS_FOLDER, "0019_index_taches_express.sql"), "utf8");
const NOW = new Date("2026-12-01T12:00:00Z");
/** Diffusions de l'essai : `q1` à `q<N>`, impaires au client A, paires au client B. */
const N = 120;
const idsOf = (rest: number) => Array.from({ length: N }, (_, k) => `q${k + 1}`).filter((_, k) => (k + 1) % 2 === rest);

let f: Fixture;
const logged: LoggedQuery[] = [];
let pglite: ReturnType<typeof withQueryLog>;

beforeAll(async () => {
  f = await createFixture();
  const { db } = f.handle;
  pglite = withQueryLog(db, logged);
  const owner = sql`CASE n % 2 WHEN 1 THEN ${f.ids.A} ELSE ${f.ids.B} END`;
  // Cinq statuts, fin passée ou à venir, événement Xibo encore enregistré ou non ; un écran par diffusion.
  await db.execute(sql`
    INSERT INTO screens (id, client_id, name, xibo_display_id) SELECT 'q' || n, ${owner}, 'Écran ' || n, 90000 + n FROM generate_series(1, ${N}::int) n`);
  await db.execute(sql`
    INSERT INTO express_broadcasts (id, client_id, media_id, starts_at, ends_at, status, xibo_event_id, updated_at)
    SELECT 'q' || n, ${owner}, CASE n % 2 WHEN 1 THEN ${f.ids.mediaA} ELSE ${f.ids.mediaB} END,
      '2026-11-30T10:00:00Z', CASE WHEN n % 3 = 0 THEN '2026-12-02T10:00:00Z' ELSE '2026-12-01T10:00:00Z' END::timestamptz,
      (ARRAY['pending', 'active', 'ended', 'cancelled', 'failed'])[1 + n / 2 % 5]::express_status,
      CASE WHEN n % 7 = 0 THEN 90000 + n END, '2026-12-01T09:00:00Z'
    FROM generate_series(1, ${N}::int) n`);
  await db.execute(sql`
    INSERT INTO express_broadcast_screens (broadcast_id, screen_id) SELECT 'q' || n, 'q' || n FROM generate_series(1, ${N}::int) n`);
  // Historique : 0 à 4 tâches par diffusion, dates souvent ex æquo, échecs, retraits
  // après échec, nouveaux essais ; seule la dernière peut être active (index unique).
  await db.execute(sql`
    INSERT INTO jobs (id, client_id, type, status, payload, error, created_at, finished_at)
    SELECT 'h' || n || '-' || k, ${owner}, 'sync_express',
      (CASE WHEN k = n % 5 AND n % 4 = 1 THEN 'waiting' WHEN (n / 5 + n / 10 + k) % 2 = 0 THEN 'failed' ELSE 'succeeded' END)::job_status,
      jsonb_build_object('broadcastId', 'q' || n)
        || CASE WHEN (n + k) % 4 = 0 THEN '{"afterFailure":true}'::jsonb ELSE '{}'::jsonb END
        || CASE WHEN (n + k) % 4 = 0 AND n % 3 = 0 THEN '{"autoRetry":true}'::jsonb ELSE '{}'::jsonb END,
      'erreur ' || n || '-' || k, '2026-12-01T08:00:00Z'::timestamptz + k / 2 * interval '1 hour', '2026-12-01T10:30:00Z'
    FROM generate_series(1, ${N}::int) n, generate_series(1, 4) k WHERE k <= n % 5`);
  // Pièges, tous plus récents et en échec : la même diffusion citée par une tâche de
  // l'AUTRE client, sans client, ou d'un autre type.
  await db.execute(sql`
    INSERT INTO jobs (id, client_id, type, status, payload, error, created_at, finished_at)
    SELECT 'x' || n || '-' || k,
      CASE k WHEN 1 THEN CASE n % 2 WHEN 1 THEN ${f.ids.B} ELSE ${f.ids.A} END WHEN 3 THEN ${owner} END,
      CASE k WHEN 3 THEN 'publish' ELSE 'sync_express' END, 'failed', jsonb_build_object('broadcastId', 'q' || n), 'piège',
      '2026-12-01T11:00:00Z', '2026-12-01T11:00:00Z'
    FROM generate_series(1, ${N}::int) n, generate_series(1, 3) k`);
  // Contenus sans diffusion exploitable, pour A, pour B et sans client.
  await db.execute(sql`
    INSERT INTO jobs (id, client_id, type, status, payload, created_at, finished_at)
    SELECT 'z' || c || '-' || p.ord, CASE c WHEN 0 THEN ${f.ids.A} WHEN 1 THEN ${f.ids.B} END, 'sync_express', 'failed', p.payload::jsonb,
      '2026-12-01T11:00:00Z', '2026-12-01T11:00:00Z'
    FROM generate_series(0, 2) c, unnest(ARRAY['{}', '{"broadcastId":null}', '{"broadcastId":""}', '{"broadcastId":12}', '{"broadcastId":true}',
      '{"broadcastId":["q1"]}', '{"broadcastId":{"id":"q1"}}', '[]', '["broadcastId"]', '"broadcastId"', 'null']) WITH ORDINALITY p(payload, ord)`);
});
afterAll(() => f.handle.close());

/**
 * Toutes les lectures de T56, avec ou sans l'index, puis retour à l'état de
 * départ (une seule connexion : tout se passe dans la transaction ouverte ici).
 */
async function readAll(withIndex: boolean) {
  const { db, client } = pglite;
  const { expressBroadcasts: express } = createDataAccess(db);
  await client.exec("BEGIN");
  try {
    // Les index concurrents sont retirés dans les deux cas : sur si peu de lignes, la base les choisirait parfois.
    await db.execute(sql.raw(`DROP INDEX ${INDEX}, jobs_type_client_idx, jobs_client_id_idx`));
    if (withIndex) await db.execute(sql.raw(MIGRATION));
    await db.execute(sql`ANALYZE`);
    // Même raison : sinon, elle lirait toute la table.
    await db.execute(sql`SET LOCAL enable_seqscan = off`);
    logged.length = 0;

    const live: string[] = [];
    for (let n = 1; n <= N; n++) if (await hasLiveExpress(db, `q${n}`)) live.push(`q${n}`);
    const all = [...idsOf(0), ...idsOf(1)];
    const latest = {
      a: await express.latestSyncJobs(f.ctx.a, all),
      b: await express.latestSyncJobs(f.ctx.b, all),
      admin: await express.latestSyncJobs(f.ctx.admin, all),
    };

    const known = new Set((await db.select({ id: jobs.id }).from(jobs)).map((j) => j.id));
    const deps = { db, now: () => NOW, config: { jobMaxAttempts: 3 } } as unknown as WorkerDeps;
    const passes = [await scheduleExpressCleanups(deps), await scheduleExpressCleanups(deps)];
    // Comment la base lit chaque requête envoyée (une fois par texte) qui cherche les tâches d'une diffusion.
    const searches = new Map(
      logged.filter(({ query }) => /^(select|update)/i.test(query) && query.includes("->> 'broadcastId' =")).map((q) => [q.query, q.params]),
    );
    const plans: string[] = [];
    for (const [query, params] of searches) plans.push(JSON.stringify((await client.query(`EXPLAIN ${query}`, params)).rows));

    const after = await db.select().from(jobs);
    const created = after
      .filter((j) => !known.has(j.id))
      .map(({ clientId, type, status, payload, attempts, createdByRole }) => ({ clientId, type, status, payload, attempts, createdByRole }))
      .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
    const kept = new Set(after.map((j) => j.id));
    const removed = [...known].filter((id) => !kept.has(id)).sort();
    const statuses = await db.select({ id: expressBroadcasts.id, status: expressBroadcasts.status }).from(expressBroadcasts).orderBy(expressBroadcasts.id);
    return { plans, answers: { live, latest, passes, created, removed, statuses } };
  } finally {
    await client.exec("ROLLBACK");
  }
}

describe("avec ou sans l'index : mêmes réponses, au mot près", () => {
  let without: Awaited<ReturnType<typeof readAll>>;
  let withIndex: Awaited<ReturnType<typeof readAll>>;
  beforeAll(async () => {
    without = await readAll(false);
    withIndex = await readAll(true);
  });

  it("les deux lectures passent bien par des chemins différents", () => {
    // Contrôle d'un écran, page (client ; équipe Tevee), et les trois lectures du worker.
    expect(withIndex.plans.length).toBeGreaterThanOrEqual(5);
    expect(withIndex.plans.filter((p) => !p.includes(INDEX))).toEqual([]);
    expect(without.plans).toHaveLength(withIndex.plans.length);
    expect(without.plans.filter((p) => p.includes(INDEX))).toEqual([]);
  });

  it("changement de client, page « Diffusion express » et passages du worker : réponses identiques", () => {
    expect(withIndex.answers).toEqual(without.answers);
    // Données assez variées pour que la comparaison prouve quelque chose, et
    // moins de 100 tâches : le worker ne coupe pas sa liste et la comparaison porte sur toutes les
    // diffusions à retirer (au-delà de 100, les plus anciennes d'abord depuis T88 : tri
    // `orderBy(expressBroadcasts.endsAt, expressBroadcasts.id)` de `scheduleExpressCleanups`).
    const { live, latest, created, removed, statuses } = withIndex.answers;
    expect(live.length).toBeGreaterThan(10);
    expect(live.length).toBeLessThan(N - 10);
    expect(latest.a.size).toBeGreaterThan(40);
    expect(removed.length).toBeGreaterThan(0);
    expect(created.length).toBeGreaterThan(10);
    expect(created.length).toBeLessThan(100);
    const kinds = created.map((j) => j.payload as Record<string, unknown>);
    expect(kinds.some((p) => p.autoRetry === true)).toBe(true);
    expect(kinds.some((p) => p.afterFailure === true && p.autoRetry !== true)).toBe(true);
    expect(kinds.some((p) => p.afterFailure !== true)).toBe(true);
    expect(statuses.filter((s) => s.status === "failed").length).toBeGreaterThan(N / 5);
  });

  it("une tâche d'un autre client, sans client ou d'un autre type ne compte jamais pour une diffusion", () => {
    const { live, latest, created } = withIndex.answers;
    expect([...latest.a.keys()].filter((id) => !idsOf(1).includes(id))).toEqual([]);
    expect([...latest.b.keys()].filter((id) => !idsOf(0).includes(id))).toEqual([]);
    for (const entry of [...latest.a.values(), ...latest.b.values(), ...latest.admin.values()]) expect(JSON.stringify(entry)).not.toContain("piège");
    // q25 : terminée, sans événement, sans tâche à elle ; seules les tâches pièges (en échec) la citent.
    expect(live).not.toContain("q25");
    expect(latest.admin.has("q25")).toBe(false);
    for (const j of created) {
      const id = (j.payload as { broadcastId: string }).broadcastId;
      if (id.startsWith("q")) expect(j.clientId, id).toBe(idsOf(1).includes(id) ? f.ids.A : f.ids.B);
    }
  });
});

describe("enregistrer une tâche : l'index n'en refuse aucune de l'application", () => {
  it("plus longs identifiants admis par la garde (128 caractères) et très gros contenu à côté", async () => {
    const { db } = f.handle;
    // Suite sans répétition : la base ne peut pas la compresser.
    const varied = (length: number, seed: number) => {
      let x = seed;
      return Array.from({ length }, () => String.fromCodePoint(0x10000 + (x = (x * 48271) % 2147483647) % 0x8000)).join("");
    };
    const clientId = varied(128, 7);
    const broadcastId = varied(128, 11);
    await db.execute(sql`INSERT INTO clients (id, name) VALUES (${clientId}, 'Très long')`);
    const payload = { broadcastId, screenIds: Array.from({ length: 3000 }, (_, n) => `ecran-${n}-${varied(4, n + 1)}`) };
    for (const status of ["waiting", "succeeded", "failed"] as const) {
      await db.insert(jobs).values({ clientId, type: "sync_express", status, payload });
    }
    const rows = await db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.clientId, clientId));
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.payload).toEqual(payload);
  });
});
