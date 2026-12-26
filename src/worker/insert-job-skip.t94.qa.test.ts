// QA T94 (point 3) : `insertJob(..., { skipIfTaken })` ne tolère que le refus
// de `jobs_express_active_idx` (tâche active d'une diffusion express). Cas
// limites de la cible (client, diffusion, statuts), audit, garde d'isolation ;
// puis vraie concurrence sur un vrai PostgreSQL (pilote de la production) :
// deux transactions ouvertes en même temps, comme le worker et la
// désactivation d'un client.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import type { AccessContext } from "@/server/auth";
import { insertJob } from "@/server/auth/repositories/jobs";
import { createDatabase, MIGRATIONS_FOLDER } from "@/server/db/client";
import { auditLog, jobs } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

type Status = "pending" | "running" | "waiting" | "succeeded" | "failed";

describe("QA T94 (3) : skipIfTaken, cible exacte de l'index (PGlite)", () => {
  let b: Bench;
  beforeEach(async () => {
    b = await createBench();
  });
  afterEach(async () => {
    await b?.close();
  });
  afterAll(closeSharedDatabase);

  const db = () => b.handle.db;
  const express = (clientId: string, broadcastId = "diffusion-qa94") => ({
    type: "sync_express" as const,
    clientId,
    payload: { broadcastId, syncRequests: 0 },
  });
  const expressRows = async () => db().select().from(jobs).where(eq(jobs.type, "sync_express"));
  const auditsOf = async (jobId: string) =>
    db().select().from(auditLog).where(and(eq(auditLog.action, "job.create"), eq(auditLog.targetId, jobId)));
  const auditCount = async () => (await db().select().from(auditLog).where(eq(auditLog.action, "job.create"))).length;

  it("même diffusion, autre client : pas de conflit, les deux tâches sont créées", async () => {
    const first = await db().transaction((tx) => insertJob(tx, b.ctx.admin, express(b.ids.A), { skipIfTaken: true }));
    const second = await db().transaction((tx) => insertJob(tx, b.ctx.admin, express(b.ids.B), { skipIfTaken: true }));
    expect(first).toMatchObject({ clientId: b.ids.A, status: "pending" });
    expect(second).toMatchObject({ clientId: b.ids.B, status: "pending" });
    expect(await expressRows()).toHaveLength(2);
  });

  it("même client, autre diffusion : pas de conflit", async () => {
    await db().transaction((tx) => insertJob(tx, b.ctx.admin, express(b.ids.A, "d1"), { skipIfTaken: true }));
    const other = await db().transaction((tx) => insertJob(tx, b.ctx.admin, express(b.ids.A, "d2"), { skipIfTaken: true }));
    expect(other).toMatchObject({ payload: { broadcastId: "d2" } });
    expect(await expressRows()).toHaveLength(2);
  });

  it.each<[Status, boolean]>([
    ["pending", true],
    ["running", true],
    ["waiting", true],
    ["succeeded", false],
    ["failed", false],
  ])("tâche existante « %s » : écartée = %s", async (status, skipped) => {
    const first = await db().transaction((tx) => insertJob(tx, b.ctx.admin, express(b.ids.A)));
    await db().update(jobs).set({ status }).where(eq(jobs.id, first.id));
    const audits = await auditCount();
    const result = await db().transaction((tx) => insertJob(tx, b.ctx.admin, express(b.ids.A), { skipIfTaken: true }));
    if (skipped) {
      expect(result).toBeUndefined();
      expect(await expressRows()).toHaveLength(1);
      // Rien créé, rien audité.
      expect(await auditCount()).toBe(audits);
    } else {
      expect(result).toMatchObject({ status: "pending", clientId: b.ids.A });
      expect(await expressRows()).toHaveLength(2);
      expect(await auditsOf(result!.id)).toHaveLength(1);
    }
  });

  it("tâche créée avec l'option : même ligne que la base, mêmes champs que sans l'option, auditée une fois", async () => {
    const plain = await db().transaction((tx) => insertJob(tx, b.ctx.a, express(b.ids.A, "d-plain")));
    const skip = await db().transaction((tx) => insertJob(tx, b.ctx.a, express(b.ids.A, "d-skip"), { skipIfTaken: true }));
    expect(skip).toBeDefined();
    const [stored] = await db().select().from(jobs).where(eq(jobs.id, skip!.id));
    expect(skip).toEqual(stored);
    const pick = (j: typeof stored) => ({
      type: j!.type,
      status: j!.status,
      clientId: j!.clientId,
      createdByRole: j!.createdByRole,
      requestedByUserId: j!.requestedByUserId,
      attempts: j!.attempts,
      steps: j!.steps,
    });
    expect(pick(skip!)).toEqual(pick(plain));
    expect(skip!.createdByRole).toBe("client");
    expect(skip!.createdAt.getTime()).toBeGreaterThanOrEqual(plain.createdAt.getTime());
    expect(skip!.id).not.toBe(plain.id);
    expect(await auditsOf(skip!.id)).toHaveLength(1);
  });

  it("autre type sans conflit, avec l'option : créé normalement", async () => {
    const job = await db().transaction((tx) =>
      insertJob(tx, b.ctx.admin, { type: "screenshot", clientId: b.ids.A, payload: { screenId: b.ids.screen1 } }, { skipIfTaken: true }),
    );
    expect(job).toMatchObject({ type: "screenshot", status: "pending", clientId: b.ids.A });
  });

  it("conflit sur l'index des campagnes (autre index) avec l'option : erreur, transaction annulée", async () => {
    const campaign = { type: "sync_campaign" as const, clientId: b.ids.A, payload: { campaignId: "c-qa94", syncRequests: 0 } };
    await db().transaction((tx) => insertJob(tx, b.ctx.admin, campaign));
    const audits = await auditCount();
    await expect(
      db().transaction(async (tx) => {
        await insertJob(tx, b.ctx.admin, express(b.ids.A, "d-avant"));
        return insertJob(tx, b.ctx.admin, campaign, { skipIfTaken: true });
      }),
    ).rejects.toThrow();
    // Toute la transaction est annulée, y compris la tâche express créée avant.
    expect(await expressRows()).toHaveLength(0);
    expect(await auditCount()).toBe(audits);
  });

  it("isolation : un client ne crée pas, même avec l'option, une tâche pour un autre client", async () => {
    await expect(db().transaction((tx) => insertJob(tx, b.ctx.a, express(b.ids.B), { skipIfTaken: true }))).rejects.toThrow(
      /autre client/,
    );
    expect(await expressRows()).toHaveLength(0);
  });

  it("isolation : la tâche active d'un autre client ne fait pas écarter celle du client", async () => {
    await db().transaction((tx) => insertJob(tx, b.ctx.b, express(b.ids.B)));
    const mine = await db().transaction((tx) => insertJob(tx, b.ctx.a, express(b.ids.A), { skipIfTaken: true }));
    expect(mine).toMatchObject({ clientId: b.ids.A });
  });
});

const DELAI = 180_000;
const admin: AccessContext = { userId: "u-admin", role: "admin", clientId: null };

/** Promesse à résoudre de l'extérieur. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!POSTGRES_BIN)("QA T94 (3) : vraie concurrence, vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let handle: ReturnType<typeof createDatabase>;
  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-94qa");
    await pg.creerBase("t94qa");
    const client = postgres(pg.url("t94qa"), { max: 1, onnotice: () => {} });
    try {
      await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER });
      await client.unsafe(`
        insert into clients (id, name) values ('cA', 'Le Comptoir');
        insert into users (id, email, name, role, client_id) values ('u-admin', 'admin@example.com', 'Admin', 'admin', null);`);
    } finally {
      await client.end();
    }
    handle = createDatabase(pg.url("t94qa"));
  }, DELAI);
  afterAll(async () => {
    await handle?.close();
    await pg?.arreter();
  });
  beforeEach(async () => {
    await handle.db.delete(auditLog);
    await handle.db.delete(jobs);
  });

  const express = { type: "sync_express" as const, clientId: "cA", payload: { broadcastId: "diffusion-qa94", syncRequests: 0 } };
  const capture = { type: "screenshot" as const, clientId: "cA", payload: { screenId: "s-qa94" } };

  /**
   * Transaction 1 (le worker) crée la tâche et reste ouverte ; transaction 2
   * (la désactivation) tente la sienne avec l'option pendant ce temps, puis
   * écrit autre chose. `end` : la transaction 1 valide ou annule.
   */
  async function race(first: typeof express | typeof capture, second: typeof express | typeof capture, end: "commit" | "rollback") {
    const inserted = gate();
    const finish = gate();
    const t1 = handle.db
      .transaction(async (tx) => {
        await insertJob(tx, admin, first);
        inserted.open();
        await finish.opened;
        if (end === "rollback") throw new Error("annulée exprès");
      })
      .catch((error: unknown) => error);
    await inserted.opened;
    let settled = false;
    const t2 = handle.db
      .transaction(async (tx) => {
        const job = await insertJob(tx, admin, second, { skipIfTaken: true });
        const after = await insertJob(tx, admin, { type: "screenshot", clientId: "cA", payload: { screenId: "s-apres" } });
        return { job, after };
      })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      )
      .finally(() => (settled = true));
    // La transaction 2 attend la décision de la 1 (index unique) : elle ne finit pas avant.
    await tick(300);
    const waited = !settled;
    finish.open();
    return { first: await t1, second: await t2, waited };
  }

  it(
    "le worker valide sa tâche pendant que la désactivation crée la sienne : écartée sans erreur, la transaction continue",
    async () => {
      const { second, waited } = await race(express, express, "commit");
      expect(waited).toBe(true);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.value.job).toBeUndefined();
      expect(second.value.after).toMatchObject({ type: "screenshot" });
      const rows = await handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
      expect(rows).toHaveLength(1);
    },
    DELAI,
  );

  it(
    "le worker annule sa tâche : celle de la désactivation est créée et rendue",
    async () => {
      const { second, waited } = await race(express, express, "rollback");
      expect(waited).toBe(true);
      expect(second.ok).toBe(true);
      if (!second.ok) return;
      expect(second.value.job).toMatchObject({ type: "sync_express", status: "pending", clientId: "cA" });
      const rows = await handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
      expect(rows.map((r) => r.id)).toEqual([second.value.job!.id]);
    },
    DELAI,
  );

  it(
    "même course sur un AUTRE index unique (capture) : erreur, rien d'avalé, rien de la transaction 2 gardé",
    async () => {
      const { second } = await race(capture, capture, "commit");
      expect(second.ok).toBe(false);
      const rows = await handle.db.select().from(jobs);
      expect(rows.map((r) => r.payload)).toEqual([capture.payload]);
    },
    DELAI,
  );
});
