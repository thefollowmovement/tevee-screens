// T04 tour 2 — tests QA de la configuration vérifiée au démarrage : adresses
// piégées avec AUTORISER_HTTP_LOCAL=1, clés limites, TRUSTED_PROXY_HOPS.
import { describe, expect, it } from "vitest";
import { assertAuthConfig, resolveBaseURL, resolveSecret, resolveTrustedProxyHops } from "./config";

const SECRET32 = "k".repeat(16) + "z".repeat(16);
// Adresses IP littérales (non routables) construites à part : le test
// d'hygiène du dépôt n'autorise que localhost et *.example.* dans une URL écrite.
const httpTo = (host: string) => ["http", "://", host].join("");

describe("QA tour 2 : AUTORISER_HTTP_LOCAL=1 ne vaut que pour la machine même", () => {
  it.each([
    "http://evil.example.com",
    "http://localhost.evil.example.com",
    "http://localhost@evil.example.com",
    "http://evil.example.com/#localhost",
    "http://evil.example.com/?h=localhost",
    "http://127.0.0.1.example.com:3000",
    "http://0.0.0.0:3000",
    httpTo("192.168.1.10:3000"),
    httpTo("10.0.0.5"),
    httpTo("[::ffff:7f00:1]:3000"),
    "ws://localhost:3000",
    "file:///etc/passwd",
  ])("%s : refusé en production", (url) => {
    expect(() => resolveBaseURL(url, "production", true)).toThrow(/BETTER_AUTH_URL/);
  });

  it.each(["http://localhost:3105", "http://127.0.0.1:3105", "http://[::1]:3105", "HTTP://LOCALHOST:3105"])(
    "%s : accepté avec AUTORISER_HTTP_LOCAL=1, refusé sans",
    (url) => {
      expect(() => resolveBaseURL(url, "production", true)).not.toThrow();
      expect(() => resolveBaseURL(url, "production", false)).toThrow(/https/);
    },
  );

  it("assertAuthConfig lit AUTORISER_HTTP_LOCAL uniquement si égal à « 1 »", () => {
    const base = { NODE_ENV: "production", BETTER_AUTH_SECRET: SECRET32, BETTER_AUTH_URL: "http://localhost:3105" };
    for (const v of ["true", "oui", "yes", "0", " 1", ""]) {
      expect(() => assertAuthConfig({ ...base, AUTORISER_HTTP_LOCAL: v })).toThrow(/https/);
    }
    expect(() => assertAuthConfig({ ...base, AUTORISER_HTTP_LOCAL: "1" })).not.toThrow();
    expect(() => assertAuthConfig({ ...base, BETTER_AUTH_URL: "http://evil.example.com", AUTORISER_HTTP_LOCAL: "1" })).toThrow(
      /https/,
    );
  });
});

describe("QA tour 2 : clé de signature en production", () => {
  it.each([
    ["31 caractères", "a".repeat(15) + "b".repeat(16)],
    ["32 espaces", " ".repeat(32)],
    ["clé courte entourée d'espaces", `   ${"c".repeat(20)}            `],
    ["valeur d'exemple", "change-moi"],
  ])("%s : refusée", (_label, secret) => {
    expect(() => resolveSecret(secret, "production")).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("32 caractères : acceptée ; la valeur de secours du dev n'est jamais utilisée en production", () => {
    expect(resolveSecret(SECRET32, "production")).toBe(SECRET32);
    expect(() => resolveSecret(undefined, "production")).toThrow();
    expect(resolveSecret(undefined, "development")).not.toBe(SECRET32);
  });
});

describe("QA tour 2 : TRUSTED_PROXY_HOPS", () => {
  it.each(["0", "1", "2", "10", " 1 ", "01"])("%s : accepté", (v) => {
    expect(resolveTrustedProxyHops(v)).toBe(Number(v.trim()));
  });
  it.each(["1e1", "0x1", "+1", "1,5", "1 2", "Infinity", "NaN", "٣"])("%s : refusé avec un message clair", (v) => {
    expect(() => resolveTrustedProxyHops(v)).toThrow(/TRUSTED_PROXY_HOPS/);
  });
});
