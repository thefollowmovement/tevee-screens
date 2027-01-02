// T14d : un seul worker par base PostgreSQL (verrou consultatif de session).
// Fausse connexion pour les cas obtenu / refusé / erreur ; la requête réelle
// est exécutée contre PGlite. Le cas « deux connexions → la 2e est refusée »
// demande un vrai PostgreSQL : il ne tourne que si TEST_POSTGRES_URL est
// renseigné (jamais dans `npm run check`).
//
// Avec TEST_POSTGRES_URL (T14u) : lock.t14d.test.ts, lock.t14d.qa.test.ts et
// arret-processus.t14d.qa2.test.ts prennent tous le MÊME verrou consultatif
// (WORKER_LOCK_KEY) sur la base visée. Lancés en parallèle sur la même base,
// l'un peut trouver le verrou tenu par un autre fichier et échouer sans
// raison. Les lancer en série (`npx vitest run --no-file-parallelism
// src/worker/lock.t14d.test.ts src/worker/lock.t14d.qa.test.ts
// src/worker/arret-processus.t14d.qa2.test.ts`) ou chacun sur sa propre base.
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  acquireWorkerLock,
  LOCK_REFUSED_MESSAGE,
  openPostgresLockConnection,
  WORKER_LOCK_KEY,
  WORKER_LOCK_SQL,
  type LockConnection,
} from "./lock";

const PASSWORD = "Mot2Passe-Base-Secret";

/** Fausse connexion : répond `locked` (ou lève `fail`), compte les fermetures. */
function fakeConnection(answer: { locked?: unknown; fail?: Error }) {
  const calls: { text: string; params: unknown[] }[] = [];
  let closed = 0;
  const connection: LockConnection = {
    async query(text, params) {
      calls.push({ text, params });
      if (answer.fail) throw answer.fail;
      return [{ locked: answer.locked }];
    },
    async close() {
      closed++;
    },
  };
  return { connection, calls, closed: () => closed };
}

describe("acquireWorkerLock", () => {
  it("verrou obtenu : la clé fixe est demandée, la connexion reste ouverte jusqu'à release (une seule fermeture)", async () => {
    const fake = fakeConnection({ locked: true });
    const result = await acquireWorkerLock(async () => fake.connection);
    expect(result.ok).toBe(true);
    expect(fake.calls).toEqual([{ text: WORKER_LOCK_SQL, params: [WORKER_LOCK_KEY] }]);
    expect(WORKER_LOCK_SQL).toMatch(/pg_try_advisory_lock\(\$1::bigint\)/);
    expect(WORKER_LOCK_KEY).toBe(0x74657665);
    expect(fake.closed()).toBe(0);
    if (!result.ok) return;
    await Promise.all([result.lock.release(), result.lock.release()]);
    await result.lock.release();
    expect(fake.closed()).toBe(1);
  });

  it("verrou refusé : message clair, connexion fermée", async () => {
    const fake = fakeConnection({ locked: false });
    const result = await acquireWorkerLock(async () => fake.connection);
    expect(result).toEqual({ ok: false, message: LOCK_REFUSED_MESSAGE });
    expect(LOCK_REFUSED_MESSAGE).toBe("Un autre worker tourne déjà sur cette base\u00a0: arrêt.");
    expect(fake.closed()).toBe(1);
  });

  it("réponse inattendue (pas exactement true) : refusé", async () => {
    for (const locked of [null, undefined, "t", 1]) {
      const fake = fakeConnection({ locked });
      expect((await acquireWorkerLock(async () => fake.connection)).ok).toBe(false);
      expect(fake.closed()).toBe(1);
    }
  });

  it("connexion impossible : message clair avec le code seulement, ni adresse ni mot de passe", async () => {
    const error = Object.assign(
      new Error(`connect ECONNREFUSED db.example.com:5432 (postgres://tevee:${PASSWORD}@db.example.com/tevee)`),
      { code: "ECONNREFUSED" },
    );
    const result = await acquireWorkerLock(async () => {
      throw error;
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toBe(
      "Impossible de vérifier qu'aucun autre worker ne tourne sur cette base (connexion à la base impossible, code ECONNREFUSED)\u00a0: arrêt.",
    );
    expect(result.message).not.toContain(PASSWORD);
    expect(result.message).not.toContain("example.com");
  });

  it("erreur pendant la requête (code étrange ou absent) : message sans code, connexion fermée", async () => {
    const fake = fakeConnection({ fail: Object.assign(new Error(`mot de passe ${PASSWORD}`), { code: `x ${PASSWORD}` }) });
    const result = await acquireWorkerLock(async () => fake.connection);
    expect(result).toEqual({
      ok: false,
      message:
        "Impossible de vérifier qu'aucun autre worker ne tourne sur cette base (connexion à la base impossible)\u00a0: arrêt.",
    });
    expect(fake.closed()).toBe(1);
  });

  it("fermeture en erreur : jamais d'exception (refus ou release)", async () => {
    const failingClose = (locked: boolean): LockConnection => ({
      query: async () => [{ locked }],
      close: async () => {
        throw new Error("déjà fermée");
      },
    });
    expect((await acquireWorkerLock(async () => failingClose(false))).ok).toBe(false);
    const result = await acquireWorkerLock(async () => failingClose(true));
    expect(result.ok).toBe(true);
    if (result.ok) await expect(result.lock.release()).resolves.toBeUndefined();
  });

  it("la requête réelle s'exécute contre PGlite (verrou obtenu)", async () => {
    const pg = new PGlite();
    try {
      const result = await acquireWorkerLock(async () => ({
        query: async (text, params) => (await pg.query<Record<string, unknown>>(text, params)).rows,
        close: async () => {
          // PGlite fermée à la fin du test.
        },
      }));
      expect(result.ok).toBe(true);
      // Le verrou est bien tenu par la session.
      const held = await pg.query<{ n: number }>(
        "select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = $1",
        [WORKER_LOCK_KEY],
      );
      expect(held.rows[0]!.n).toBe(1);
    } finally {
      await pg.close();
    }
  });
});

// Vrai PostgreSQL (facultatif) : TEST_POSTGRES_URL=postgres://… npx vitest run src/worker/lock.t14d.test.ts
const realUrl = process.env.TEST_POSTGRES_URL;
describe.skipIf(!realUrl)("vrai PostgreSQL (TEST_POSTGRES_URL)", () => {
  it("deux workers : le 2e est refusé ; après release du 1er, un nouveau l'obtient", async () => {
    const first = await acquireWorkerLock(() => openPostgresLockConnection(realUrl!));
    expect(first.ok).toBe(true);
    const second = await acquireWorkerLock(() => openPostgresLockConnection(realUrl!));
    expect(second).toEqual({ ok: false, message: LOCK_REFUSED_MESSAGE });
    if (first.ok) await first.lock.release();
    const third = await acquireWorkerLock(() => openPostgresLockConnection(realUrl!));
    expect(third.ok).toBe(true);
    if (third.ok) await third.lock.release();
  });

  it("connexion du verrou coupée par la base : onLost est appelé, et un autre worker peut prendre le verrou", async () => {
    let lost = 0;
    const first = await acquireWorkerLock(() => openPostgresLockConnection(realUrl!, () => lost++));
    expect(first.ok).toBe(true);
    const admin = await openPostgresLockConnection(realUrl!);
    await admin.query(
      "select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and objid = $1 and pid <> pg_backend_pid()",
      [WORKER_LOCK_KEY],
    );
    const deadline = Date.now() + 5000;
    while (lost === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(lost).toBe(1);
    const next = await acquireWorkerLock(() => openPostgresLockConnection(realUrl!));
    expect(next.ok).toBe(true);
    if (next.ok) await next.lock.release();
    if (first.ok) await first.lock.release();
    await admin.close();
    expect(lost).toBe(1); // release volontaire : pas d'appel en plus
  });

  it("base injoignable : refus clair, sans adresse", async () => {
    const url = new URL(realUrl!);
    url.port = "1";
    const result = await acquireWorkerLock(() => openPostgresLockConnection(url.toString()));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toMatch(/^Impossible de vérifier qu'aucun autre worker ne tourne sur cette base/);
      expect(result.message).not.toContain(url.hostname);
    }
  });
});
