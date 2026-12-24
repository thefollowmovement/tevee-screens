// QA T84a, tour 2 — erreur de base SANS code : le nom gardé et l'endroit donné.
// Le nom ne laisse sortir aucune donnée, même piégé ; l'endroit est la ligne
// exacte de l'appel (seul, en transaction, en point de retour), jamais une autre.
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { breakQueries, createAuthFixture, everything, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { safeErrorLabel } from "@/server/auth/safe-log";
import { hideQueryData } from "./errors-without-data";
import { clients, users } from "./schema";

const SECRET = "zoe.secrete@example.com";
const FAKE = "    at list (/app/src/server/secrete.ts:12:3)";
type Db = AuthFixture["handle"]["db"];
let f: AuthFixture;
beforeAll(async () => {
  f = await createAuthFixture();
  hideQueryData(f.handle);
});
afterAll(() => f.close());

/** Ligne de ce fichier qui a appelé `next`. */
const lineHere = () => Number(/nom-et-endroit\.t84a\.qa\.test\.ts:(\d+)/.exec(new Error("x").stack!.split("\n").slice(3).join("\n"))![1]);
let line = 0;
const next = () => void (line = lineHere() + 1);
const failure = async (work: () => PromiseLike<unknown>): Promise<Error> => {
  try {
    await work();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("aucune erreur levée");
};
/** Relecture d'une ligne qui lève `thrown` : une vraie requête, réussie, sans aucun code. */
const read = (db: Db, thrown: unknown) =>
  db.select({ x: sql`${users.email}`.mapWith(() => { throw thrown; }) }).from(users);

const getter = (name: string, get: () => unknown) => Object.defineProperty(new TypeError(SECRET), name, { get });
let reads = 0;
const boom = () => {
  throw new Error(SECRET);
};
const TRAPS: [string, unknown, string][] = [
  ["vraie classe", new RangeError(SECRET), "RangeError"],
  ["nom qui est une donnée", Object.assign(new Error(SECRET), { name: SECRET }), "Error"],
  ["donnée puis « Error »", Object.assign(new Error(SECRET), { name: `${SECRET}Error` }), "Error"],
  ["donnée avant un saut de ligne", Object.assign(new Error(SECRET), { name: `secrete\nTypeError` }), "Error"],
  ["saut de ligne final", Object.assign(new Error(SECRET), { name: "TypeError\nsecrete" }), "Error"],
  ["fausse pile dans le nom", Object.assign(new Error(SECRET), { name: `TypeError\n${FAKE}` }), "Error"],
  ["nom trop long", Object.assign(new Error(SECRET), { name: `${"secrete".repeat(9)}Error` }), "Error"],
  ["nom : objet", Object.assign(new Error(SECRET), { name: { toString: () => "secreteError" } }), "Error"],
  ["accesseur qui lève", getter("name", boom), "Error"],
  ["accesseur qui change d'avis", getter("name", () => (reads++ === 0 ? "TypeError" : SECRET)), "TypeError"],
  ["pile : accesseur qui lève", getter("stack", boom), "TypeError"],
  ["fausse pile", Object.assign(new TypeError(SECRET), { stack: `TypeError: ${SECRET}\n${FAKE}` }), "TypeError"],
  ["fausse pile dans le message", new TypeError(`${SECRET}\n${FAKE}`), "TypeError"],
  ["cause au nom piégé", new Error(SECRET, { cause: Object.assign(new Error(SECRET), { name: SECRET }) }), "Error"],
  ["cause : accesseur qui lève", getter("cause", boom), "TypeError"],
  ["propriétés en plus", Object.assign(new TypeError(SECRET), { detail: SECRET, digest: SECRET, [Symbol("secrete")]: SECRET }), "TypeError"],
  ["Proxy dont tout lève", new Proxy(new Error(SECRET), { get: boom, has: boom, getPrototypeOf: boom, ownKeys: boom }), "Error"],
  ["texte", SECRET, "Error"],
  ["rien", undefined, "Error"],
];

describe("QA T84a — nom gardé d'une erreur sans code", () => {
  it.each(TRAPS)("%s : aucune donnée, nom attendu, ligne exacte de l'appel", async (_what, thrown, name) => {
    const { db } = f.handle;
    const forms: [string, () => Promise<unknown>][] = [
      ["seule", async () => {
        next();
        await read(db, thrown);
      }],
      ["en transaction", () => db.transaction(async (tx) => {
        next();
        await read(tx, thrown);
      })],
      ["dans deux points de retour", () => db.transaction((tx) => tx.transaction((a) => a.transaction(async (b) => {
        next();
        await read(b, thrown);
      })))],
      ["en parallèle, chacune dans sa fonction", () => Promise.all([
        db.$count(clients),
        (async () => {
          next();
          await read(db, thrown);
        })(),
      ])],
    ];
    for (const [form, work] of forms) {
      reads = 0;
      const error = await failure(work);
      expect(everything(error), form).not.toMatch(/secrete|Failed query/i);
      expect(Object.getOwnPropertyDescriptors(error), form).not.toHaveProperty("digest");
      expect(error.name, form).toBe(name);
      const label = `${name} (src/server/db/nom-et-endroit.t84a.qa.test.ts:${line})`;
      // Relue sur l'erreur remplacée, comme dans les actions et nos lignes de journal.
      expect(safeErrorLabel(error), form).toBe(label);
      expect(error.message, form).toBe(`Requête à la base (select users) impossible\u00a0: ${label}.`);
    }
  });

  it("requêtes nues dans Promise.all : le bon endroit ou aucun, jamais un faux", async () => {
    const { db } = f.handle;
    const error = await failure(async () => {
      next();
      await Promise.all([db.$count(clients), read(db, new RangeError(SECRET))]);
    });
    expect(everything(error)).not.toMatch(/secrete/i);
    expect(["RangeError", `RangeError (src/server/db/nom-et-endroit.t84a.qa.test.ts:${line})`]).toContain(safeErrorLabel(error));
  });

  it("dans le vrai code : le dépôt qui attend sa requête ; s'il la rend sans l'attendre, celui qui l'appelle", async () => {
    const { restaurants, screens } = createDataAccess(f.handle.db);
    const ctx = { userId: f.ids.userA, role: "client", clientId: f.ids.A } as const;
    const down = breakQueries(f.handle, () => true, "");
    const awaited = await failure(() => restaurants.list(ctx));
    const parallel = await failure(() => Promise.all([restaurants.list(ctx), restaurants.list(ctx)]));
    const returned = await failure(async () => {
      next();
      await screens.list(ctx);
    });
    down.repair();
    expect(down.values).toContain(f.ids.A);
    for (const error of [awaited, parallel]) expect(safeErrorLabel(error)).toMatch(/^Error \(src\/server\/auth\/repositories\/restaurants\.ts:\d+\)$/);
    expect(safeErrorLabel(returned)).toBe(`Error (src/server/db/nom-et-endroit.t84a.qa.test.ts:${line})`);
    for (const error of [awaited, parallel, returned]) expect(everything(error)).not.toContain(f.ids.A);
  });

  it("avec un code : le code seul, sans nom ajouté", async () => {
    const error = await failure(() => read(f.handle.db, Object.assign(new RangeError(SECRET), { code: "23505" })));
    expect(error.message).toBe("Requête à la base (select users) impossible\u00a0: 23505.");
    expect(Object.hasOwn(error, "name")).toBe(false);
    expect(error).toMatchObject({ code: "23505" });
  });
});
