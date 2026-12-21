// T84a — l'étiquette sûre ne lève jamais, même si l'erreur est piégée.
import { describe, expect, it } from "vitest";
import { errorCode } from "@/server/db/migration-state";
import { safeErrorLabel, safeFailure } from "./safe-log";

const trap = () => {
  throw new Error("lecture piégée temoin");
};
const withTrap = (...fields: string[]) => Object.defineProperties(new TypeError("temoin"), Object.fromEntries(fields.map((field) => [field, { get: trap }])));
const loop = new TypeError("temoin");
loop.cause = loop;
const [a, b] = [new Error("temoin"), new Error("temoin")];
a.cause = b;
b.cause = a;
const revoked = Proxy.revocable({}, {});
revoked.revoke();
const everyTrap = Object.fromEntries(["get", "has", "getPrototypeOf", "ownKeys", "getOwnPropertyDescriptor"].map((name) => [name, trap]));

describe("T84a — erreur piégée : une étiquette, jamais une exception", () => {
  it.each<[string, unknown, RegExp]>([
    ...["code", "cause", "message", "stack"].map((field): [string, unknown, RegExp] => [`${field} lève`, withTrap(field), /^TypeError( \(src\/server\/auth\/[\w.-]+:\d+\))?$/]),
    ["name lève", withTrap("name"), /^inconnue/],
    ["tout lève", withTrap("code", "cause", "name", "message", "stack"), /^inconnue$/],
    ["le code lève, la cause répond", Object.assign(withTrap("code"), { cause: { code: "57P01" } }), /^57P01$/],
    ["la cause est piégée", new TypeError("temoin", { cause: new Proxy({}, everyTrap) }), /^TypeError/],
    ["Proxy dont tout lève", new Proxy(new Error("temoin"), everyTrap), /^inconnue$/],
    ["Proxy révoqué", revoked.proxy, /^inconnue$/],
    ["nom qui n'est pas un texte", Object.defineProperty(new Error("temoin"), "name", { value: { toString: trap } }), /^inconnue/],
    ["cause qui boucle", loop, /^TypeError/],
    ["deux causes qui se renvoient", a, /^Error/],
    ["null", null, /^inconnue$/],
    ["undefined", undefined, /^inconnue$/],
    ["texte", "temoin", /^inconnue$/],
  ])("%s", (_what, error, expected) => {
    expect(safeErrorLabel(error)).toMatch(expected);
    expect(safeFailure("Essai", error).message).not.toContain("temoin");
    expect(errorCode(error)).toBe(expected.source === "^57P01$" ? "57P01" : null);
  });
});
