// T84a — la base de l'app web lève des erreurs sans donnée, mais qui gardent
// les codes que l'app lit pour décider. Mêmes essais sur les deux pilotes.
import { eq, sql } from "drizzle-orm";
import { createElement, Suspense } from "react";
import { renderToReadableStream } from "react-dom/server.edge";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { breakQueries, everything } from "@/server/auth/auth-test-helpers";
import { safeErrorLabel } from "@/server/auth/safe-log";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createDatabase, type DatabaseHandle } from "./client";
import { hideQueryData } from "./errors-without-data";
import { clients, users } from "./schema";
import { getSystemDatabase } from "./unsafe-system";

const WITNESS = "temoin@example.com";
const caught = async (work: () => PromiseLike<unknown>): Promise<Error> => {
  try {
    await work();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
};
/** Rien d'autre que le message, la pile et les codes attendus. */
function expectClean(error: Error, what: string, codes: object): void {
  expect(everything(error)).not.toMatch(/temoin|Failed query|\$\d|insert into|Key \(/);
  expect(error.message).toMatch(what);
  const { message, stack, ...kept } = Object.fromEntries(Object.getOwnPropertyNames(error).map((name) => [name, (error as unknown as Record<string, unknown>)[name]]));
  expect([typeof message, typeof stack]).toEqual(["string", "string"]);
  expect(kept).toEqual(codes);
}

function sameForBothDrivers(open: () => Promise<DatabaseHandle>) {
  let handle: DatabaseHandle;
  beforeAll(async () => {
    handle = hideQueryData(await open());
    await handle.db.insert(users).values({ email: WITNESS, name: "Zoé temoin", role: "admin" });
  }, 120_000);
  afterAll(() => handle?.close());
  const duplicate = (db: Pick<DatabaseHandle["db"], "insert">) => db.insert(users).values({ email: WITNESS, name: "Zoé temoin", role: "admin" });

  it("les requêtes marchent comme avant : liste, jointure, comptage, requête libre, préparée, transaction", async () => {
    const { db } = handle;
    expect(await db.select({ email: users.email }).from(users)).toEqual([{ email: WITNESS }]);
    expect(await db.select().from(users).leftJoin(clients, eq(clients.id, users.clientId))).toHaveLength(1);
    expect(await db.query.users.findFirst({ columns: { email: true } })).toEqual({ email: WITNESS });
    expect(await db.$count(users)).toBe(1);
    await db.execute(sql`select 1`);
    expect(await db.select({ email: users.email }).from(users).where(eq(users.email, sql.placeholder("email"))).prepare("t84a").execute({ email: WITNESS })).toHaveLength(1);
    expect(await db.transaction(async (tx) => (await tx.select().from(users)).length, { isolationLevel: "serializable" })).toBe(1);
  });

  it("valeur refusée par PostgreSQL (son détail cite la ligne) : le code reste, à la même place", async () => {
    // T205 : le nom de la contrainte violée (un identifiant, jamais une valeur) est gardé avec le code.
    const codes = { cause: { code: "23505", severity: "ERROR", constraint: "users_email_lower_idx" } };
    const { db } = handle;
    const refused = await caught(() => duplicate(db));
    expectClean(refused, "Requête à la base (insert users) impossible\u00a0: 23505.", codes);
    expect(refused.stack).toContain("errors-without-data.t84a.test.ts");
    expectClean(await caught(() => db.transaction((tx) => duplicate(tx).then(() => undefined))), "(insert users)", codes);
    expectClean(await caught(() => db.transaction((tx) => tx.transaction((inner) => duplicate(inner).then(() => undefined)))), "(insert users)", codes);
    expectClean(await caught(() => Promise.all([db.select().from(users), duplicate(db)])), "(insert users)", codes);
    expectClean(await caught(() => db.execute(sql`select ${WITNESS}::int`)), "(sans détail) impossible\u00a0: 22P02.", { cause: { code: "22P02", severity: "ERROR" } });
    expectClean(await caught(() => db.query.users.findMany({ where: sql`${WITNESS}::int = 1` })), "22P02", { cause: { code: "22P02", severity: "ERROR" } });
  });

  it("transaction : ce que lève notre code passe tel quel, et annule ; un refus à la validation est remplacé", async () => {
    const { db } = handle;
    const ours = new Error("Nom déjà pris.");
    for (const nested of [false, true]) {
      const work = async (tx: Pick<DatabaseHandle["db"], "insert">) => {
        await tx.insert(clients).values({ name: "temoin annulé" });
        throw ours;
      };
      expect(await caught(() => db.transaction((tx) => (nested ? tx.transaction(work) : work(tx))))).toBe(ours);
    }
    expect(await db.$count(clients)).toBe(0);
    // Point de retour : l'échec est rattrapé dans la transaction, la suite est gardée.
    await db.transaction(async (tx) => {
      await caught(() => tx.transaction((inner) => duplicate(inner).then(() => undefined)));
      await tx.insert(clients).values({ name: "Gardé" });
    });
    expect(await db.$count(clients)).toBe(1);

    await db.execute(sql`create function refus() returns trigger language plpgsql as $$ begin raise exception 'ligne %', new.name using errcode = '40001', detail = new.name; end $$`);
    await db.execute(sql`create constraint trigger refus after insert on clients deferrable initially deferred for each row execute function refus()`);
    const late = await caught(() => db.transaction((tx) => tx.insert(clients).values({ name: WITNESS }).then(() => undefined)));
    expectClean(late, "Requête à la base (transaction) impossible\u00a0: 40001.", { code: "40001", severity: "ERROR" });
  });
}

describe("T84a — erreurs de la base sans donnée : PGlite", () => {
  sameForBothDrivers(async () => {
    const handle = createDatabase("pglite:memory");
    await handle.migrate();
    return handle;
  });
});

describe.skipIf(!POSTGRES_BIN)("T84a — erreurs de la base sans donnée : vrai PostgreSQL", () => {
  let pg: PostgresReel;
  afterAll(async () => {
    await pg?.arreter();
  }, 60_000);
  sameForBothDrivers(async () => {
    pg = await demarrerPostgres("Mdp-Factice-84");
    await pg.creerBase("erreurs_t84a");
    const handle = createDatabase(pg.url("erreurs_t84a"));
    await handle.migrate();
    return handle;
  });

  it("délai dépassé : QUERY_TIMEOUT et l'annulation confirmée (57014) restent lisibles", async () => {
    const handle = hideQueryData(createDatabase(pg.url("erreurs_t84a"), { queryTimeoutSeconds: 1 }));
    try {
      const late = await caught(() => handle.db.execute(sql`select pg_sleep(20), ${WITNESS}::text`));
      expect(safeErrorLabel(late)).toBe("QUERY_TIMEOUT");
      expect((late.cause as { cause: object }).cause).toMatchObject({ code: "57014" });
      expect(everything(late)).not.toContain(WITNESS);
    } finally {
      await handle.close();
    }
  }, 30_000);
});

describe("T84a — erreur sans code : le nom d'origine et l'appelant", () => {
  /** Comme le journal d'une action : l'étiquette est relue sur l'erreur déjà remplacée. */
  const HERE = /^(\w+) \(src\/server\/db\/errors-without-data\.t84a\.test\.ts:\d+\)$/;
  const broken = async (error: unknown) => {
    const handle = hideQueryData(createDatabase("pglite:memory"));
    await handle.migrate();
    const fail = () => Promise.reject(error);
    Object.assign((handle.db as unknown as { $client: object }).$client, { query: fail, transaction: fail });
    return handle.db;
  };

  it.each<[string, unknown, string]>([
    ["TypeError", new TypeError(WITNESS), "TypeError"],
    ["erreur ordinaire", new Error(`${WITNESS}\n    at x (/app/src/server/temoin.ts:1:1)`), "Error"],
    ["nom qui contient une donnée", Object.assign(new Error(WITNESS), { name: `${WITNESS} Error` }), "Error"],
    ["pas une erreur", WITNESS, "Error"],
  ])("%s", async (_what, error, name) => {
    const db = await broken(error);
    const search = async () => await db.select().from(users).where(eq(users.email, WITNESS));
    const open = async () => await db.transaction(async () => undefined);
    for (const [work, what] of [[search, "select users"], [open, "transaction"]] as const) {
      const failure = await caught(work);
      const label = safeErrorLabel(failure);
      expect(HERE.exec(label)?.[1]).toBe(name);
      expect(failure.message).toBe(`Requête à la base (${what}) impossible\u00a0: ${label}.`);
      expect(failure.stack).toMatch(new RegExp(`^${name}: Requête à la base`));
      expect(everything(failure)).not.toMatch(/temoin|errors-without-data\.ts/);
    }
  });

  it("erreur qui traverse la protection sans être remplacée : son fichier n'est pas donné", () => {
    const crossed = Object.assign(new TypeError("x"), {
      stack: "TypeError: x\n    at guard (/app/src/server/db/errors-without-data.ts:80:9)\n    at list (/app/src/server/media/library.ts:12:3)",
    });
    expect(safeErrorLabel(crossed)).toBe("TypeError (src/server/media/library.ts:12)");
  });
});

describe("T84a — composant serveur imbriqué", () => {
  it("panne dans un composant asynchrone sous Suspense : erreur sans donnée", async () => {
    const handle = hideQueryData(createDatabase("pglite:memory"));
    await handle.migrate();
    const search = handle.db.select().from(users).where(eq(users.email, WITNESS));
    const down = breakQueries(handle, () => true);
    const Nested = async () => createElement("p", null, (await search).length);
    const errors: Error[] = [];
    const page = createElement(Suspense, { fallback: "…" }, createElement(Nested as unknown as () => null));
    const stream = await renderToReadableStream(page, { onError: (error: unknown) => void errors.push(error as Error) });
    await stream.allReady;
    expect(down.values).toContain(WITNESS);
    expect(errors).toHaveLength(1);
    expectClean(errors[0]!, "Requête à la base (select users) impossible\u00a0: ECONNREFUSED.", { cause: { code: "ECONNREFUSED" } });
    await handle.close();
  });
});

describe("T84a — base partagée du processus", () => {
  const KEY = Symbol.for("tevee.systemDb");
  const store = globalThis as unknown as Record<symbol, unknown>;
  afterEach(async () => {
    await (store[KEY] as DatabaseHandle | undefined)?.close();
    delete store[KEY];
    vi.unstubAllEnvs();
  });

  it.each([
    ["app web : aucune donnée", undefined, false],
    ["worker : erreur entière, comme avant", { backgroundProgram: true }, true],
  ])("%s", async (_who, asked, whole) => {
    vi.stubEnv("DATABASE_URL", "pglite:memory");
    const { db } = getSystemDatabase(asked);
    expect(everything(await caught(() => db.execute(sql`select ${WITNESS}::int`))).includes(WITNESS)).toBe(whole);
  });
});
