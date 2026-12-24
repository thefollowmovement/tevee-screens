// QA T84a — étiquette sûre et code : valeurs piégées autrement que dans les
// tests du développeur (accesseurs qui changent d'avis, causes sans fin,
// fonctions, piles énormes), et journal de better-auth avec ces mêmes valeurs.
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeDatabaseError, errorCode, errorField, isDatabaseUnreachable } from "@/server/db/migration-state";
import { logBetterAuth, safeErrorLabel, safeFailure } from "./safe-log";

const SECRET = "zoe.secrete@example.com";
const trap = () => {
  throw new Error(SECRET);
};
/** Chaque lecture donne une nouvelle cause : la chaîne ne finit jamais. */
const endless = (): object => ({ get cause() { return endless(); } });
/** Une vraie erreur dont `field` répond d'abord une valeur correcte, puis la donnée. */
function fickle(field: string, first: unknown): Error {
  let reads = 0;
  return Object.defineProperty(new Error("x"), field, { get: () => (reads++ === 0 ? first : SECRET) });
}
const deep = Array.from({ length: 50_000 }).reduce<object>((cause) => ({ cause }), { code: "23505" });
const VALUES: [string, unknown][] = [
  ["causes sans fin", endless()],
  ["50 000 causes", deep],
  ["code qui change d'avis", fickle("code", "57P01")],
  ["nom qui change d'avis", fickle("name", "TypeError")],
  ["code objet dont la conversion lève", Object.assign(new Error(SECRET), { code: { toString: trap, [Symbol.toPrimitive]: trap } })],
  ["code à rallonge", Object.assign(new Error(SECRET), { code: "A".repeat(5_000) })],
  ["code qui est une donnée", Object.assign(new Error(SECRET), { code: SECRET })],
  ["code sur plusieurs lignes", Object.assign(new Error(SECRET), { code: `23505\n${SECRET}` })],
  ["nom qui est une donnée", Object.assign(new Error(SECRET), { name: `${SECRET} Error` })],
  ["classe piégée", new (class extends Error { static override [Symbol.hasInstance]() { return trap(); } })(SECRET)],
  ["prototype nul", Object.create(null)],
  ["fonction", Object.assign(() => SECRET, { cause: trap })],
  ["symbole", Symbol(SECRET)],
  ["grand entier", BigInt(10)],
  ["erreur groupée", new AggregateError([new Error(SECRET)], SECRET)],
  ["Proxy qui répond un Proxy à tout", new Proxy(new Error(SECRET), { get: (target) => new Proxy(target, { get: trap }) })],
  ["pile qui n'est pas un texte", Object.defineProperty(new Error(SECRET), "stack", { value: { startsWith: trap, slice: trap } })],
  ["pile énorme", Object.assign(new Error(SECRET), { stack: `Error: ${SECRET}\n    at ${"/src/server/a".repeat(2_000)}` })],
  ["pile et message sans rapport", Object.assign(new Error("autre"), { stack: `Error: ${SECRET}\n    at x (/app/src/server/x.ts:1:1)` })],
];

describe("QA T84a — valeurs piégées", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(VALUES)("%s : une étiquette courte, sans donnée, vite", (_what, value) => {
    const start = performance.now();
    const label = safeErrorLabel(value);
    expect(performance.now() - start).toBeLessThan(2_000);
    expect(label).toMatch(/^([A-Z0-9_]{1,40}|([A-Za-z]{0,40}Error|inconnue)( \(src\/[^()]{1,220}:\d+\))?)$/);
    expect(label).not.toMatch(/secrete/i);
    expect(safeFailure("Essai", value).message).toMatch(/^Essai impossible\u00a0: /);
    expect(() => [errorCode(value), errorField(value, "code"), isDatabaseUnreachable(value)]).not.toThrow();
    const lines: unknown[] = [];
    for (const method of ["error", "warn", "log"] as const) vi.spyOn(console, method).mockImplementation((...args) => void lines.push(...args));
    for (const level of ["error", "warn", "info"] as const) logBetterAuth(level, value, value);
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).not.toMatch(/secrete/i);
  });

  it("explication d'une erreur de base : aucune donnée non plus, codes habituels inchangés", () => {
    const wrapped = (code: string) => new Error(SECRET, { cause: Object.assign(new Error(SECRET), { code }) });
    for (const code of ["ECONNREFUSED", "28P01", "3D000", "42501", "XX000", "ENOTFOUND"]) {
      expect(describeDatabaseError(wrapped(code))).toContain(`(code ${code})`);
      expect(describeDatabaseError(wrapped(code))).not.toContain(SECRET);
    }
    expect(isDatabaseUnreachable(Object.assign(new Error("x"), { code: "ENOENT", syscall: "connect" }))).toBe(true);
    expect(isDatabaseUnreachable(Object.assign(new Error("x"), { code: "ENOENT", syscall: "open" }))).toBe(false);
  });
});
