// QA T84b : horloge de la base de `createAuthFixture`. Un test peut figer ou
// changer `Date`, régler la base plusieurs fois, ouvrir deux bases à la fois :
// l'heure de la base suit, sans jamais toucher à celle du code testé.
import { asc, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { jobs } from "@/server/db/schema";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { reglerHorlogeBase } from "./horloge-test-helpers";

let f: AuthFixture;
let g: AuthFixture;
beforeAll(async () => {
  f = await createAuthFixture();
  g = await createAuthFixture();
});
afterAll(async () => {
  await f?.close();
  await g?.close();
});
afterEach(() => {
  vi.useRealTimers();
  reglerHorlogeBase(f.handle.db, () => Date.now());
});

/** Heure de la base (`now()`), à la microseconde, en UTC. */
async function heure(base: AuthFixture = f): Promise<string> {
  const { rows } = (await base.handle.db.execute(sql`select to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') as h`)) as unknown as { rows: { h: string }[] };
  return rows[0]!.h;
}

describe("QA T84b : horloge de createAuthFixture", () => {
  it("sans réglage du test : la vraie heure, et `Date.now` reste celui du système", async () => {
    const { now } = Date;
    const avant = Date.now();
    const lue = Date.parse(`${(await heure()).replace(" ", "T")}Z`);
    expect(lue).toBeGreaterThanOrEqual(avant);
    expect(lue).toBeLessThanOrEqual(Date.now());
    expect(Date.now).toBe(now);
    await expect(f.handle.db.execute(sql`select 1/0`)).rejects.toThrow();
    expect(Date.now).toBe(now);
    expect(Number.isInteger(Date.now())).toBe(true);
  });

  it.each(["2026-03-29T00:59:59.999Z", "2026-10-25T00:30:00.000Z", "2026-12-31T23:00:00.000Z", "2030-02-28T23:59:59.999Z"])(
    "date figée par le test (%s) : même milliseconde en base, une microseconde de plus à chaque requête",
    async (date) => {
      vi.useFakeTimers({ toFake: ["Date"], now: new Date(date) });
      const lues = [];
      for (let i = 0; i < 20; i++) lues.push(await heure());
      expect(lues.every((h) => h.startsWith(date.slice(0, -1).replace("T", " ")))).toBe(true);
      expect(new Set(lues).size).toBe(20);
      expect(lues.toSorted()).toEqual(lues);
      expect(Date.now()).toBe(Date.parse(date));
    },
  );

  it("plus de 1 000 requêtes dans une milliseconde figée : jamais la milliseconde suivante, jamais de retour en arrière", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-25T01:00:00.123Z") });
    const lues = [];
    for (let i = 0; i < 1100; i++) lues.push(await heure());
    expect(lues.toSorted()).toEqual(lues);
    expect(lues.at(-1)).toBe("2026-10-25 01:00:00.123999");
  });

  it("base réglée deux ou trois fois : le dernier réglage seul, sans que les microsecondes s'ajoutent", async () => {
    const T = Date.UTC(2026, 9, 25, 0, 30);
    reglerHorlogeBase(f.handle.db, () => T - 3_600_000);
    await heure();
    reglerHorlogeBase(f.handle.db, () => T + 3_600_000);
    reglerHorlogeBase(f.handle.db, () => T);
    const lues = [await heure(), await heure(), await heure()];
    expect(new Set(lues).size).toBe(3);
    for (const h of lues) expect(h).toMatch(/^2026-10-25 00:30:00\.0000\d\d$/);
  });

  it("deux bases à la fois : régler l'une ne change pas l'autre", async () => {
    reglerHorlogeBase(f.handle.db, () => Date.UTC(2020, 0, 1));
    const [ancienne, actuelle] = await Promise.all([heure(f), heure(g)]);
    expect(ancienne).toMatch(/^2020-01-01 00:00:00/);
    expect(Math.abs(Date.parse(`${actuelle.replace(" ", "T")}Z`) - Date.now())).toBeLessThan(60_000);
  });

  it("une transaction : `now()` y reste fixe, l'heure de la ligne suivante est plus récente", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-10-25T01:00:00.000Z") });
    await f.handle.db.delete(jobs);
    await f.handle.db.transaction(async (tx) => {
      await tx.insert(jobs).values({ id: "z", type: "publish", payload: {} });
      await tx.insert(jobs).values({ id: "y", type: "publish", payload: {} });
    });
    await f.handle.db.insert(jobs).values({ id: "a", type: "publish", payload: {} });
    const { rows } = (await f.handle.db.execute(sql`select count(distinct created_at)::int as n from jobs where id in ('y', 'z')`)) as unknown as { rows: { n: number }[] };
    expect(rows[0]!.n).toBe(1);
    expect((await f.handle.db.select({ id: jobs.id }).from(jobs).orderBy(asc(jobs.createdAt), asc(jobs.id))).map((r) => r.id)).toEqual(["y", "z", "a"]);
  });
});
