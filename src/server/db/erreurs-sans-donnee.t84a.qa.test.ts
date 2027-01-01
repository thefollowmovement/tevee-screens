// QA T84a — on compare la base nue et la même base protégée (`hideQueryData`),
// sur PGlite et sur un vrai PostgreSQL : pour chaque forme de requête et chaque
// sorte d'échec, les codes lus par l'app sont au même endroit, et plus aucune
// donnée n'est lisible. Chaque essai vérifie d'abord que l'erreur nue, elle,
// contenait bien la donnée : sinon il ne prouverait rien.
import { randomUUID } from "node:crypto";
import { count, eq, inArray, sql, type SQL } from "drizzle-orm";
import { alias, customType, integer, pgTable, text, union } from "drizzle-orm/pg-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { everything } from "@/server/auth/auth-test-helpers";
import { createAuth } from "@/server/auth/better-auth";
import { safeErrorLabel } from "@/server/auth/safe-log";
import { createAuthService } from "@/server/auth/session";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createDatabase, type DatabaseHandle } from "./client";
import { hideQueryData } from "./errors-without-data";
import { errorCode } from "./migration-state";
import { clients, screens, users } from "./schema";

type Db = DatabaseHandle["db"];
/** Dans toutes les valeurs, jamais dans un nom de table, de colonne ou de fichier. */
const SECRET = "zoe.secrete@example.com";
const LEAK = /secrete|Failed query|\$\d|Key \(|select "|insert into|update "|delete from|Mdp-Factice|gerant_base/i;

/** Colonne dont la relecture échoue en citant la valeur, comme un `mapWith` défaillant. */
const boom = customType<{ data: string; driverData: string }>({
  dataType: () => "text",
  fromDriver: (value) => {
    if (value.includes("secrete")) throw new Error(`valeur illisible : ${value}`);
    return value;
  },
});
const lines = pgTable("qa_t84a", {
  id: integer("id").primaryKey(),
  email: text("email").notNull().unique(),
  age: integer("age"),
  parent: integer("parent"),
});
const unreadable = pgTable("qa_t84a", { id: integer("id").primaryKey(), email: boom("email").notNull() });
const missing = pgTable("qa_t84a_absente", { email: text("email") });

const failure = async (work: () => PromiseLike<unknown>): Promise<unknown> => {
  try {
    await work();
  } catch (error) {
    return error;
  }
  throw new Error("aucune erreur levée");
};
/** Ce que lit le code de l'app en descendant les causes (jusqu'au dernier code trouvé). */
function codes(error: unknown): unknown[] {
  const found: unknown[] = [];
  for (let e = error, depth = 0; typeof e === "object" && e !== null && depth < 6; depth++) {
    const { code, severity, cause } = e as Record<string, unknown>;
    found.push([code, severity]);
    e = cause;
  }
  while (found.length > 0 && String(found.at(-1)) === ",") found.pop();
  return found;
}
function expectClean(error: unknown): asserts error is Error {
  if (!(error instanceof Error)) throw new Error("ce n'est pas une erreur");
  expect(everything(error)).not.toMatch(LEAK);
  expect(JSON.stringify(error)).not.toMatch(LEAK);
  expect(String(error)).toMatch(/Requête à la base \([^)]+\) impossible\u00a0: /);
  // Toute propriété, cachée ou symbole, elle-même ou héritée d'une classe de Drizzle.
  // T205 : le nom de la contrainte violée est gardé avec le code, sous `constraint` : un identifiant, jamais une valeur.
  const constraint = (error as { constraint?: unknown }).constraint;
  if (constraint !== undefined) {
    expect(constraint).toMatch(/^[a-z_][a-z0-9_$]{0,62}$/i);
    expect(errorCode(error)).not.toBeNull();
  }
  const own = Reflect.ownKeys(error as object).filter((key) => !["stack", "message", "code", "severity", "cause", "constraint"].includes(String(key)));
  // Sans code, le nom d'origine est gardé (« RangeError ») : un nom de classe, jamais autre chose.
  expect(own).toEqual(errorCode(error) === null && error.name !== "Error" ? ["name"] : []);
  expect(error.name).toMatch(/^[A-Za-z]{0,40}Error$/);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
}

const bad = sql`${SECRET}::int`;
const twin = { id: 2, email: SECRET };
/** Une requête refusée, et le code attendu. */
const REFUSED: [string, string, (db: Db) => PromiseLike<unknown>][] = [
  ["unique : insert", "23505", (db) => db.insert(lines).values(twin)],
  ["unique : insert returning", "23505", (db) => db.insert(lines).values(twin).returning()],
  ["unique : lot de 500 lignes", "23505", (db) => db.insert(lines).values(Array.from({ length: 500 }, (_, i) => ({ id: 100 + i, email: i === 499 ? SECRET : `${i}${SECRET}` })))],
  ["unique : insert… select", "23505", (db) => db.insert(lines).select(db.select({ id: sql<number>`77`.as("id"), email: sql<string>`${SECRET}::text`.as("email"), age: sql<number>`1`.as("age"), parent: sql<number>`null::int`.as("parent") }).from(lines).where(eq(lines.id, 1)))],
  ["on conflict sur une autre colonne", "23505", (db) => db.insert(lines).values(twin).onConflictDoNothing({ target: lines.id })],
  ["clé étrangère : insert", "23503", (db) => db.insert(lines).values({ id: 3, email: `3${SECRET}`, parent: 999 })],
  ["clé étrangère : delete", "23503", (db) => db.delete(lines).where(eq(lines.email, SECRET))],
  ["valeur absente", "23502", (db) => db.update(lines).set({ email: sql`null` }).where(eq(lines.email, SECRET))],
  ["règle de la table", "23514", (db) => db.update(lines).set({ age: -5 }).where(eq(lines.email, SECRET)).returning()],
  ["select", "22P02", (db) => db.select().from(lines).where(sql`${bad} = 1`)],
  ["select distinct, alias, jointure, sous-requête", "22P02", (db) => {
    const other = alias(lines, "autre");
    const sub = db.select({ id: lines.id }).from(lines).where(sql`${bad} = 1`).as("sous");
    return db.selectDistinct().from(other).leftJoin(sub, eq(sub.id, other.id));
  }],
  ["with", "22P02", (db) => {
    const cte = db.$with("morceau").as(db.select({ id: lines.id }).from(lines).where(sql`${bad} = 1`));
    return db.with(cte).select().from(cte);
  }],
  ["union", "22P02", (db) => union(db.select({ id: lines.id }).from(lines), db.select({ id: lines.id }).from(lines).where(sql`${bad} = 1`))],
  ["select for update", "22P02", (db) => db.select().from(lines).where(sql`${bad} = 1`).for("update")],
  ["requête brute", "22P02", (db) => db.execute(sql`select ${SECRET}::int`)],
  ["requête brute en texte", "22P02", (db) => db.execute(`select '${SECRET}'::int`)],
  ["requête relationnelle : findFirst", "22P02", (db) => db.query.users.findFirst({ where: sql`${bad} = 1`, with: {} })],
  ["requête relationnelle : findMany", "22P02", (db) => db.query.screens.findMany({ extras: { x: sql`${bad}`.as("x") } })],
  ["$count", "22P02", (db) => db.$count(lines, sql`${bad} = 1`)],
  ["$count dans un select", "22P02", (db) => db.select({ n: db.$count(lines, sql`${bad} = 1`) }).from(lines)],
  ["count()", "22P02", (db) => db.select({ n: count() }).from(lines).where(sql`${bad} = 1`)],
  ["requête préparée", "22P02", (db) => db.select().from(lines).where(sql`${sql.placeholder("v")}::int = 1`).prepare(`qa_${randomUUID().slice(0, 8)}`).execute({ v: SECRET })],
  ["table absente", "42P01", (db) => db.select().from(missing).where(eq(missing.email, SECRET))],
  ["caractère nul refusé", "22021", (db) => db.select().from(lines).where(eq(lines.email, `${SECRET}\u0000`))],
  ["syntaxe", "42601", (db) => db.execute(sql`selec ${SECRET}`)],
];

/** `separate` : deux bases distinctes (PGlite) ; sinon deux accès à la même (PostgreSQL). */
function bothDrivers(separate: boolean, open: () => Promise<DatabaseHandle[]>) {
  let bare: Db;
  let safe: Db;
  let handles: DatabaseHandle[] = [];
  beforeAll(async () => {
    handles = await open();
    bare = handles[0]!.db;
    safe = hideQueryData(handles[1]!).db;
    for (const { db } of separate ? handles : handles.slice(0, 1)) {
      await db.execute(sql`create table qa_t84a (id int primary key, email text not null unique, age int check (age > 0), parent int references qa_t84a (id))`);
      await db.insert(lines).values([{ id: 1, email: SECRET, age: 30 }, { id: 5, email: `5${SECRET}`, parent: 1 }]).then(() => undefined);
    }
  }, 120_000);
  afterAll(async () => {
    for (const handle of handles) await handle.close();
  });

  it.each(REFUSED)("%s (%s) : mêmes codes, aucune donnée — seule, dans une transaction, dans un point de retour, en parallèle", async (_what, code, run) => {
    const forms: ((db: Db) => PromiseLike<unknown>)[] = [
      run,
      (db) => db.transaction(async (tx) => void (await run(tx as unknown as Db))),
      (db) => db.transaction((tx) => tx.transaction(async (inner) => void (await run(inner as unknown as Db)))),
      (db) => Promise.all([db.select().from(lines), run(db), db.$count(lines)]),
    ];
    for (const form of forms) {
      const raw = await failure(() => form(bare));
      expect(everything(raw)).toMatch(/secrete/);
      const error = await failure(() => form(safe));
      expectClean(error);
      expect(errorCode(error)).toBe(code);
      expect(codes(error)).toEqual(codes(raw));
      expect(safeErrorLabel(error)).toBe(safeErrorLabel(raw));
    }
    // Rien n'a été écrit, et la base répond toujours.
    expect(await safe.$count(lines)).toBe(2);
  }, 30_000);

  it("relecture impossible d'une ligne, valeur manquante d'une requête préparée : aucune donnée non plus", async () => {
    for (const run of [
      (db: Db) => db.select().from(unreadable),
      (db: Db) => db.update(unreadable).set({ email: sql`email` }).where(eq(unreadable.id, 1)).returning(),
      (db: Db) => db.select({ x: sql`${lines.email}`.mapWith((v: string) => { throw new RangeError(v); }) }).from(lines),
    ]) {
      expect(everything(await failure(() => run(bare)))).toContain("secrete");
      expectClean(await failure(() => run(safe)));
    }
    expectClean(await failure(() => safe.select().from(lines).where(eq(lines.email, sql.placeholder("absente"))).prepare("qa_manque").execute({ autre: SECRET })));
  });

  it("échec avalé par notre code dans une transaction : même issue que sans protection", async () => {
    const work = (db: Db) =>
      db.transaction(async (tx) => {
        await tx.insert(lines).values(twin).catch(() => undefined);
        return "fini";
      });
    const outcome = async (db: Db) => work(db).then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
    const [raw, seen] = [await outcome(bare), await outcome(safe)];
    expect(seen.value).toBe(raw.value);
    if (raw.error !== undefined) {
      expectClean(seen.error);
      expect(codes(seen.error)).toEqual(codes(raw.error));
    }
    // Requête suivante dans la transaction déjà perdue (25P02).
    const after = (db: Db) =>
      db.transaction(async (tx) => {
        await tx.insert(lines).values(twin).catch(() => undefined);
        await tx.select().from(lines).where(eq(lines.email, SECRET));
      });
    const [rawAfter, seenAfter] = [await failure(() => after(bare)), await failure(() => after(safe))];
    expectClean(seenAfter);
    expect(codes(seenAfter)).toEqual(codes(rawAfter));
  });

  it("tout ce que notre code lève dans une transaction sort tel quel, et annule", async () => {
    const digest = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/ecrans;307;" });
    for (const thrown of [digest, Object.freeze(new Error("gelée")), "texte", 0, "", null, undefined, false, { code: "23505" }]) {
      for (const nested of [false, true]) {
        const work = async (tx: Pick<Db, "insert">) => {
          await tx.insert(lines).values({ id: 50, email: `50${SECRET}` });
          throw thrown;
        };
        let got: unknown = "rien levé";
        await safe.transaction((tx) => (nested ? tx.transaction(work) : work(tx))).catch((error: unknown) => (got = error));
        expect(got).toBe(thrown);
      }
    }
    expect(String(await failure(() => safe.transaction(async (tx) => tx.rollback())))).toContain("Rollback");
    expect(await safe.$count(lines)).toBe(2);
  });

  it("transaction en lecture seule, réglage refusé avant notre code : mêmes codes, aucune donnée", async () => {
    let started = 0;
    for (const [code, run] of [
      ["25006", (db: Db) => db.transaction((tx) => tx.insert(lines).values({ id: 9, email: `9${SECRET}` }).then(() => undefined), { accessMode: "read only" })],
      ["42601", (db: Db) => db.transaction(async () => void started++, { isolationLevel: SECRET as "serializable" })],
    ] as const) {
      const [raw, error] = [await failure(() => run(bare)), await failure(() => run(safe))];
      expect(everything(raw)).toMatch(/secrete/);
      expectClean(error);
      expect(errorCode(error)).toBe(code);
      // Un réglage refusé : l'erreur est refaite d'un bloc, au même endroit.
      expect(codes(error)).toEqual(codes(raw));
    }
    expect(started).toBe(0);
    expect(await safe.$count(lines)).toBe(2);
  });

  it("points de retour nombreux et imbriqués : la suite est gardée, l'erreur reste propre", async () => {
    let last: unknown;
    await safe.transaction(async (tx) => {
      for (let i = 0; i < 60; i++) last = await failure(() => tx.transaction((inner) => inner.insert(lines).values(twin).then(() => undefined)));
      await tx.transaction((a) => a.transaction((b) => b.transaction(async (c) => {
        expectClean(await failure(() => c.transaction((d) => d.insert(lines).values(twin).then(() => undefined))));
        await c.insert(lines).values({ id: 60, email: `60${SECRET}` });
      })));
    });
    expectClean(last);
    expect(errorCode(last)).toBe("23505");
    expect((last as Error).message).toBe("Requête à la base (insert qa_t84a) impossible\u00a0: 23505.");
    expect(await safe.delete(lines).where(inArray(lines.id, [60])).returning({ id: lines.id })).toEqual([{ id: 60 }]);
  });
}

describe("QA T84a — PGlite", () => {
  bothDrivers(true, async () => {
    const [bare, safe] = [createDatabase("pglite:memory"), createDatabase("pglite:memory")];
    await bare.migrate();
    await safe.migrate();
    return [bare, safe];
  });
});

describe.skipIf(!POSTGRES_BIN)("QA T84a — vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let direct: DatabaseHandle;
  let url: string;
  const opened: DatabaseHandle[] = [];
  const open = (seconds?: number, address = url) => {
    const handle = createDatabase(address, { queryTimeoutSeconds: seconds });
    opened.push(handle);
    return handle;
  };
  const both = (seconds?: number, address?: string): [string, Db][] => [["nue", open(seconds, address).db], ["protégée", hideQueryData(open(seconds, address)).db]];
  afterEach(async () => {
    for (const handle of opened.splice(0)) await handle.close().catch(() => undefined);
  });
  afterAll(async () => {
    await pg?.arreter();
  }, 60_000);

  bothDrivers(false, async () => {
    pg = await demarrerPostgres("Mdp-Factice-84");
    await pg.creerBase("qa_t84a");
    url = pg.url("qa_t84a");
    direct = createDatabase(url);
    await direct.migrate();
    return [createDatabase(url), createDatabase(url), direct];
  });

  it("40001 : la reprise d'une transaction refusée marche, et aucun ajout n'est perdu", async () => {
    await direct.db.execute(sql`create table qa_compteur (id int primary key, n int not null)`);
    await direct.db.execute(sql`insert into qa_compteur values (1, 0)`);
    const { db } = hideQueryData(open());
    let retries = 0;
    const add = async (): Promise<void> => {
      for (;;) {
        try {
          return await db.transaction(async (tx) => {
            const [row] = (await tx.execute(sql`select n from qa_compteur where id = 1`)) as unknown as { n: number }[];
            await new Promise((resolve) => setTimeout(resolve, 20));
            await tx.execute(sql`update qa_compteur set n = ${row!.n + 1} where id = 1`);
          }, { isolationLevel: "serializable" });
        } catch (error) {
          expectClean(error);
          if (errorCode(error) !== "40001") throw error;
          retries++;
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, add));
    expect(retries).toBeGreaterThan(0);
    expect(await direct.db.execute(sql`select n from qa_compteur`)).toMatchObject([{ n: 6 }]);
  }, 60_000);

  it("connexion coupée par la base : pendant une requête, juste avant la validation, juste avant un point de retour", async () => {
    for (const [who, db] of both()) {
      const cut = async (tx: Pick<Db, "execute">, after: (() => PromiseLike<unknown>) | null) => {
        const [row] = (await tx.execute(sql`select pg_backend_pid() as pid, ${SECRET}::text as secret`)) as unknown as { pid: number }[];
        await direct.db.execute(sql`select pg_terminate_backend(${row!.pid}::int)`);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await after?.();
      };
      for (const after of ["requête", "validation", "point de retour"]) {
        const error = await failure(() =>
          db.transaction((tx) =>
            cut(tx, after === "requête" ? () => tx.select().from(lines).where(eq(lines.email, SECRET)) : after === "point de retour" ? () => tx.transaction(async () => undefined) : null),
          ),
        );
        expect(safeErrorLabel(error), `${who}, ${after}`).toMatch(/^(57P01|CONNECTION_CLOSED|CONNECTION_DESTROYED|CONNECTION_ENDED|ECONNRESET|EPIPE)$/);
        if (who === "protégée") expectClean(error);
      }
      // Connexion suivante : tout remarche.
      expect(await db.$count(lines)).toBe(2);
    }
  }, 60_000);

  it("connexion impossible (mot de passe, base absente, port fermé) : ni compte, ni base, ni adresse", async () => {
    const wrong = new URL(url);
    wrong.password = "faux";
    const closed = new URL(url);
    closed.port = "1";
    for (const [address, code] of [[wrong.href, "28P01"], [url.replace(/qa_t84a$/, "base_secrete"), "3D000"], [closed.href, "ECONNREFUSED"]] as const) {
      for (const run of [(db: Db) => db.select().from(lines), (db: Db) => db.transaction(async () => undefined)]) {
        const [[, bare], [, safe]] = both(2, address) as [[string, Db], [string, Db]];
        const [raw, error] = [await failure(() => run(bare)), await failure(() => run(safe))];
        expectClean(error);
        expect(everything(error)).not.toContain("127.0.0.1");
        expect(errorCode(error)).toBe(code);
        expect(codes(error)).toEqual(codes(raw));
      }
    }
  }, 60_000);

  it("délais : QUERY_TIMEOUT dans et hors transaction, QUEUE_TIMEOUT quand tout est pris ; mêmes codes qu'avant", async () => {
    const slow = (run: (query: SQL) => Promise<unknown>) => run(sql`select pg_sleep(20), ${SECRET}::text`);
    const seen: Record<string, unknown[]> = {};
    for (const [who, db] of both(1)) {
      // Une base ouverte par essai : sur une même connexion, l'annulation d'une requête peut toucher la suivante (pilote, avec ou sans protection).
      const fresh = () => (who === "nue" ? open(1) : hideQueryData(open(1))).db;
      const errors = [
        await failure(() => slow((query) => fresh().execute(query))),
        await failure(() => fresh().transaction((tx) => slow((query) => tx.execute(query)))),
        await failure(() => fresh().transaction((tx) => tx.transaction((inner) => slow((query) => inner.execute(query))))),
      ];
      let free = () => {};
      const gate = new Promise<void>((resolve) => (free = resolve));
      let taken = 0;
      const busy = Array.from({ length: 10 }, () => db.transaction(async (tx) => (await tx.execute(sql`select 1`), taken++, gate)));
      await expect.poll(() => taken, { timeout: 20_000 }).toBe(10);
      let started = false;
      errors.push(await failure(() => db.transaction(async () => void (started = true))));
      expect(started).toBe(false);
      free();
      await Promise.all(busy);
      expect(errors.map(safeErrorLabel)).toEqual(["QUERY_TIMEOUT", "QUERY_TIMEOUT", "QUERY_TIMEOUT", "QUEUE_TIMEOUT"]);
      if (who === "protégée") errors.forEach(expectClean);
      seen[who] = errors.map(codes);
      expect(await db.$count(lines)).toBe(2);
    }
    expect(seen["protégée"]).toEqual(seen["nue"]);
  }, 90_000);

  it("better-auth et comptes sur la base protégée : adresse déjà prise reconnue, connexion, panne en plein milieu", async () => {
    const { db } = hideQueryData(open(1));
    const [client] = await db.insert(clients).values({ name: "Client secrete" }).returning();
    const [admin] = await db.insert(users).values({ email: "admin@example.com", name: "Équipe", role: "admin" }).returning();
    const service = createAuthService({ db, auth: createAuth(db, { baseURL: "http://localhost:3000" }) });
    const create = () => service.createClientUser({ userId: admin!.id, role: "admin", clientId: null }, { clientId: client!.id, email: SECRET, name: "Zoé secrete" });
    const two = await Promise.allSettled([create(), create()]);
    expect(two.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((two.find((r) => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ messageRef: { key: "admin.error.emailTaken" } });
    const { initialPassword } = (two.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ initialPassword: string }>).value;
    const signIn = () => service.signIn({ email: SECRET, password: initialPassword, ip: "203.0.113.7" });
    const inside = await signIn();
    expect(inside.ok).toBe(true);
    if (!inside.ok) return;
    const cookie = inside.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    expect((await service.getSession(new Headers({ cookie })))?.user.email).toBe(SECRET);

    // La table des sessions disparaît : mêmes réponses que sur la base nue.
    const bare = open(1).db;
    const bareService = createAuthService({ db: bare, auth: createAuth(bare, { baseURL: "http://localhost:3000" }) });
    await direct.db.execute(sql`alter table sessions rename to sessions_ailleurs`);
    try {
      const refused = await signIn();
      expect(refused.ok).toBe(false);
      expect(await bareService.signIn({ email: SECRET, password: initialPassword, ip: "203.0.113.8" })).toEqual(refused);
      const session = (from: typeof service) => from.getSession(new Headers({ cookie })).then((value) => value, () => "erreur");
      expect(await session(service)).toEqual(await session(bareService));
    } finally {
      await direct.db.execute(sql`alter table sessions_ailleurs rename to sessions`);
    }
    expect((await signIn()).ok).toBe(true);
    expect(await db.$count(screens)).toBe(0);
  }, 60_000);
});
