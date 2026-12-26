// QA T83b — erreurs piégées : nom, message, pile, causes (imbriquées, en boucle,
// très longues) et vraie erreur de Drizzle SANS code dont les valeurs imitent
// une pile. Rien de la donnée ne doit sortir de l'erreur levée à la place.
import { eq } from "drizzle-orm";
import { notFound, permanentRedirect, redirect } from "next/navigation";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { breakQueries, createAuthFixture, everything, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { safeErrorLabel } from "@/server/auth/safe-log";
import { clients } from "@/server/db/schema";
import { actionFailure } from "./action-failure";

const WITNESS = "zoe.temoin@example.com";
const FAKE = "    at temoin (/srv/app/src/server/temoin.ts:12:34)";
const HERE = String.raw`src/app/pieges\.t83b\.qa\.test\.ts:\d+`;

function caught(work: () => unknown): Error {
  try {
    work();
  } catch (error) {
    return error as Error;
  }
  throw new Error("rien n'a été levé");
}

describe("vraie erreur de Drizzle sans code, valeurs qui imitent une pile", () => {
  let f: AuthFixture;
  beforeAll(async () => {
    f = await createAuthFixture();
  });
  afterAll(() => f.close());

  it.each([
    ["une ligne", `Temoin\n${FAKE}`],
    ["la valeur finit par un saut de ligne", `Temoin\n${FAKE}\n`],
    ["plusieurs lignes et un faux en-tête", `Temoin\nError: temoin\n${FAKE}\n${FAKE}`],
    ["séparateurs de ligne Unicode", `Temoin${String.fromCharCode(0x2028)}${FAKE}${String.fromCharCode(0x2029)}${FAKE}`],
    ["caractères de motif ($&, \\1)", `$& $1 \\1 .* temoin\n${FAKE}`],
  ])("%s", async (_case, name) => {
    for (const run of [
      () => f.handle.db.insert(clients).values({ name }),
      () => f.handle.db.select().from(clients).where(eq(clients.name, name)),
      () => f.handle.db.transaction((tx) => tx.insert(clients).values({ name })),
    ]) {
      const down = breakQueries(f.handle, () => true, "");
      const error = await run().then(() => null, (e: unknown) => e);
      down.repair();
      expect(everything(error)).toMatch(/temoin/i); // le piège est bien là
      const thrown = actionFailure("Création d'un client", error);
      expect((thrown as Error).message).toMatch(/^Création d'un client impossible\u00a0: [A-Za-z]*(Error|inconnue)( \(src\/[\w./-]+:\d+\))?\.$/);
      expect(everything(thrown)).not.toMatch(/temoin|Failed query|params/i);
      expect(Object.getOwnPropertyNames(thrown).sort()).toEqual(["message", "stack"]);
    }
  });
});

describe("noms et piles piégés", () => {
  it.each([
    ["adresse", WITNESS],
    ["adresse finissant par Error", `${WITNESS}Error`],
    ["saut de ligne", `Temoin\n${FAKE}\nError`],
    ["saut de ligne final", "TemoinError\n"],
    ["très long", `${"temoin".repeat(20)}Error`],
    ["accents", "ZoéTemoinError"],
    ["pas un texte", { toString: (): string => WITNESS }],
  ])("nom : %s → « inconnue »", (_case, name) => {
    const error = Object.assign(new Error("x"), { name });
    expect(safeErrorLabel(error)).toMatch(new RegExp(String.raw`^inconnue( \(${HERE}\))?$`));
  });

  it.each([
    ["erreur de classe maison", class PanneError extends Error {}, "Error"],
    ["erreur agrégée", class extends AggregateError { constructor(m: string) { super([new Error(WITNESS)], m); } }, "AggregateError"],
  ])("%s : endroit juste malgré le message", (_case, Type, label) => {
    const error = caught(() => {
      throw new Type(`temoin\n${FAKE}`);
    });
    expect(safeErrorLabel(error)).toMatch(new RegExp(String.raw`^${label}( \(${HERE}\))?$`));
  });

  it.each([
    ["dossier du serveur", "    at x (/home/temoin/tevee/src/server/x.ts:9:1)", "TypeError (src/server/x.ts:9)"],
    ["remontée de dossier", "    at x (/srv/src/server/../../etc/temoin:1:1)", "TypeError"],
    ["paramètres d'adresse", "    at x (webpack:///src/server/x.ts?temoin=1:9:1)", "TypeError"],
    ["code évalué", "    at eval (eval at temoin (/srv/src/server/x.ts:1:1), <anonymous>:1:1)", "TypeError"],
    ["tabulations", "\tat x (/srv/src/server/temoin.ts:1:1)", "TypeError"],
    ["ligne démesurée", `    at ${"x/".repeat(200_000)} temoin`, "TypeError"],
    ["chemin démesuré", `    at x (/srv/src/server/${"temoin/".repeat(100)}x.ts:1:1)`, "TypeError"],
    ["numéro démesuré", "    at x (/srv/src/server/temoin.ts:123456789:1)", "TypeError"],
    ["chiffres d'un téléphone", "    at x (/srv/src/server/temoin.ts:0612345678:1)", "TypeError"],
  ])("pile : %s", (_case, line, expected) => {
    const error = new TypeError("x");
    error.stack = `TypeError: x\n${line}`;
    const start = Date.now();
    expect(safeErrorLabel(error)).toBe(expected);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe("causes : navigation gardée, donnée jamais", () => {
  const chain = (depth: number, last?: unknown): Error => {
    let error = new Error(WITNESS, last === undefined ? undefined : { cause: last });
    for (let i = 1; i < depth; i++) error = new Error(WITNESS, { cause: error });
    return error;
  };

  it.each([
    ["redirect", () => redirect("/connexion")],
    ["permanentRedirect", () => permanentRedirect("/connexion")],
    ["notFound", () => notFound()],
  ])("%s : intacte seule, et sous 1, 5 ou 50 erreurs", (_case, go) => {
    const nav = caught(go);
    expect(actionFailure("Essai", nav)).toBe(nav);
    for (const depth of [1, 5, 50]) expect(actionFailure("Essai", chain(depth, nav))).toBe(nav);
  });

  it("chaîne de 50 000 causes, boucle sur soi-même, boucle loin de l'entrée : remplacée, sans se figer", () => {
    const self = new Error(WITNESS);
    self.cause = self;
    const tail = new Error(WITNESS);
    const entry = chain(10, tail);
    tail.cause = new Error(WITNESS, { cause: tail });
    const start = Date.now();
    for (const error of [chain(50_000), self, entry]) {
      expect(everything(actionFailure("Essai", error))).not.toContain("temoin@");
      expect((actionFailure("Essai", error) as Error).message).toMatch(/^Essai impossible\u00a0: Error \(/);
    }
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it.each([
    ["texte", WITNESS],
    ["nul", null],
    ["absente", undefined],
    ["objet", { message: WITNESS, digest: WITNESS, stack: FAKE }],
    ["objet dont la cause est une donnée", new Error(WITNESS, { cause: { email: WITNESS } })],
    ["fausse navigation", Object.assign(new Error(WITNESS), { digest: `${WITNESS};NEXT_REDIRECT;replace;/x;307;` })],
    ["code piégé", Object.assign(new Error(WITNESS), { code: `57P01 ${WITNESS}` })],
    ["code sur plusieurs lignes", Object.assign(new Error(WITNESS), { code: "57P01\n" })],
  ])("valeur levée étrange (%s) : remplacée", (_case, value) => {
    const thrown = actionFailure("Essai", value);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toMatch(new RegExp(String.raw`^Essai impossible\u00a0: (inconnue|Error( \(${HERE}\))?)\.$`));
    expect(everything(thrown)).not.toMatch(/temoin/);
  });
});
