// T81 — `restoreResponseCookies` : le cookie de la nouvelle session est réécrit
// à l'identique, avec les attributs de la production (préfixe `__Secure-`,
// « Secure », domaine). Sans eux, le navigateur refuserait le cookie ou en
// garderait deux. Vraie classe de cookies de Next.
import { ResponseCookies } from "next/dist/compiled/@edge-runtime/cookies";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { restoreResponseCookies } from "./session-cookie";

const response = vi.hoisted(() => ({ store: null as unknown }));
vi.mock("next/headers", () => ({ cookies: async () => response.store }));

const NAME = "__Secure-tevee.session_token";
const VALUE = "jeton-factice.signature%2Bfactice%3D";
const ATTRIBUTES = ["Domain=ecrans.example.com", "HttpOnly", "Max-Age=604800", "Path=/", "SameSite=lax", "Secure"];

let headers: Headers;
beforeEach(() => {
  headers = new Headers();
  response.store = new ResponseCookies(headers);
});
/** Attributs d'une ligne Set-Cookie, sans la date (Next la calcule à partir de Max-Age). */
const parts = (line: string) => {
  const [pair, ...attributes] = line.split("; ");
  return { pair, attributes: attributes.filter((a) => !a.startsWith("Expires=")).sort() };
};

describe("T81 — restoreResponseCookies avec le cookie de la production", () => {
  it("valeur, Secure, Domain et les autres attributs conservés, à la place du cookie expiré", async () => {
    (response.store as ResponseCookies).set(NAME, "", { maxAge: 0, path: "/", secure: true, domain: "ecrans.example.com" });
    await restoreResponseCookies(new Headers({ "set-cookie": `${NAME}=${VALUE}; ${ATTRIBUTES.join("; ")}` }));
    const lines = headers.getSetCookie();
    expect(lines).toHaveLength(1);
    expect(parts(lines[0]!)).toEqual({ pair: `${NAME}=${VALUE}`, attributes: ATTRIBUTES });
  });

  it("témoin : un cookie sans Secure ni Domain n'en reçoit pas", async () => {
    await restoreResponseCookies(new Headers({ "set-cookie": `tevee.session_token=${VALUE}; Path=/; HttpOnly` }));
    expect(headers.getSetCookie().map(parts)).toEqual([{ pair: `tevee.session_token=${VALUE}`, attributes: ["HttpOnly", "Path=/"] }]);
  });
});
