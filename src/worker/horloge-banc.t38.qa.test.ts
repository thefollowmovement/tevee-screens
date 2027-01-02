// QA T38 : cas limites de l'horloge du banc (`b.shift` + `reglerHorlogeBase`).
import { sql, type SQL } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/server/db";
import { jobs } from "@/server/db/schema";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const YEAR = 365 * 24 * HOUR;

let b: Bench;
beforeEach(async () => {
  b = await createBench();
});
afterEach(async () => {
  vi.useRealTimers();
  await b.close();
});
afterAll(closeSharedDatabase);

type Executor = { execute(query: SQL): PromiseLike<unknown> };
/** Instant (ms) rendu par une expression SQL. */
async function instant(expression = sql`now()`, on: Executor = b.handle.db): Promise<number> {
  const { rows } = (await on.execute(sql`select (extract(epoch from ${expression}) * 1000)::float8 as ms`)) as { rows: { ms: number }[] };
  return rows[0]!.ms;
}
const near = (a: number, expected: number) => expect(Math.abs(a - expected)).toBeLessThan(30_000);

describe("QA T38 — `Date.now` n'est jamais laissé remplacé", () => {
  it("requête invalide, contrainte violée, transaction annulée : même fonction `Date.now`, base encore à l'heure choisie", async () => {
    const original = Date.now;
    b.shift(YEAR);
    const { db } = b.handle;
    await expect(db.execute(sql`select * from table_absente`)).rejects.toThrow();
    expect(Date.now).toBe(original);
    await expect(
      db.insert(jobs).values({ type: "publish", payload: {}, clientId: "client-absent" }),
    ).rejects.toThrow();
    expect(Date.now).toBe(original);
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(jobs).values({ type: "publish", payload: {} });
        throw new Error("annulée");
      }),
    ).rejects.toThrow("annulée");
    expect(Date.now).toBe(original);
    expect(await db.select().from(jobs)).toEqual([]);
    near(await instant(), Date.now() + YEAR);
  });

  it("moteur de la base qui lève une erreur (une erreur SQL, elle, est une simple réponse) : `Date.now` est rendu", () => {
    const original = Date.now;
    let seen = 0;
    const engine = {
      execProtocolRawSync(): Uint8Array {
        seen = Date.now();
        throw new Error("moteur arrêté");
      },
    };
    reglerHorlogeBase({ $client: engine } as unknown as Database, () => 42);
    expect(() => engine.execProtocolRawSync()).toThrow("moteur arrêté");
    expect(seen).toBe(42);
    expect(Date.now).toBe(original);
  });

  it("40 écritures simultanées : toutes à l'heure du banc ; le code du test, lui, ne voit jamais l'heure décalée", async () => {
    const start = Date.now();
    b.shift(YEAR);
    const seen: number[] = [];
    const made = await Promise.all(
      Array.from({ length: 40 }, async (_, i) => {
        seen.push(Date.now(), new Date().getTime());
        const [job] = await b.handle.db.insert(jobs).values({ type: "publish", payload: { i } }).returning();
        seen.push(Date.now(), new Date().getTime());
        return job!;
      }),
    );
    for (const job of made) near(job.createdAt.getTime(), start + YEAR);
    for (const ms of seen) near(ms, start);
  });
});

describe("QA T38 — décalage changé en cours de route", () => {
  it("dans une transaction : `now()` reste celui du début (règle PostgreSQL), l'heure de la requête suit ; après elle, tout suit", async () => {
    const start = Date.now();
    await b.handle.db.transaction(async (tx) => {
      near(await instant(sql`now()`, tx), start);
      b.shift(YEAR);
      near(await instant(sql`now()`, tx), start);
      near(await instant(sql`statement_timestamp()`, tx), start + YEAR);
      near(await instant(sql`clock_timestamp()`, tx), start + YEAR);
    });
    near(await instant(), start + YEAR);
  });

  it("retour en arrière : la tâche créée ensuite est plus ancienne ; la base n'impose pas d'horloge croissante", async () => {
    const create = async () => (await b.handle.db.insert(jobs).values({ type: "publish", payload: {} }).returning())[0]!.createdAt;
    b.shift(YEAR);
    const future = await create();
    b.shift(-YEAR);
    const past = await create();
    near(future.getTime() - past.getTime(), 2 * YEAR);
  });

  it("passage à l'heure d'hiver : 02:30 été et 02:30 hiver restent deux instants distincts, dans l'ordre ; passage à l'été : 01:59 → 03:00", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const paris = async () => {
      const { rows } = (await b.handle.db.execute(
        sql`select to_char(now() at time zone 'Europe/Paris', 'YYYY-MM-DD HH24:MI') as t`,
      )) as unknown as { rows: { t: string }[] };
      return rows[0]!.t;
    };
    const clock = async (iso: string) => {
      vi.setSystemTime(new Date(iso));
      const [job] = await b.handle.db.insert(jobs).values({ type: "publish", payload: {} }).returning();
      expect(job!.createdAt.toISOString()).toBe(iso);
      return paris();
    };
    expect(await clock("2026-10-25T00:30:00.000Z")).toBe("2026-10-25 02:30");
    expect(await clock("2026-10-25T01:30:00.000Z")).toBe("2026-10-25 02:30");
    expect(await clock("2027-03-28T00:59:59.999Z")).toBe("2027-03-28 01:59");
    expect(await clock("2027-03-28T01:00:00.000Z")).toBe("2027-03-28 03:00");
  });
});

describe("QA T38 — faux timers et décalage ensemble", () => {
  it("heure figée + `b.shift` : base et worker donnent exactement la même milliseconde ; `useRealTimers` rend l'horloge", async () => {
    const real = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    const fixed = Date.parse("2026-12-31T22:59:59.500Z");
    vi.setSystemTime(fixed);
    const faked = Date.now;
    b.shift(HOUR);
    expect(await instant()).toBe(fixed + HOUR);
    expect(b.deps.now().getTime()).toBe(fixed + HOUR);
    expect(Date.now).toBe(faked);
    expect(Date.now()).toBe(fixed);
    vi.useRealTimers();
    near(Date.now(), real);
    near(await instant(), real + HOUR);
  });

  it("`Date.now` espionné par un test : encore en place après une requête, et suivi par la base", async () => {
    const fixed = Date.parse("2027-03-28T01:00:00.000Z");
    const spy = vi.spyOn(Date, "now").mockReturnValue(fixed);
    try {
      expect(await instant()).toBe(fixed);
      expect(Date.now).toBe(spy);
    } finally {
      spy.mockRestore();
    }
    expect(Date.now()).not.toBe(fixed);
  });
});
