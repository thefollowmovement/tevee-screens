// T159 — aucun référent pour TOUT chemin sous `/invitation/` (et `/invitation`
// lui-même) : `/invitation/<jeton>/autre-chose` (page « introuvable ») ne doit
// pas laisser partir le jeton dans l'en-tête Referer vers une autre page du
// site. Les autres pages (`/invitations`, `/invitationX`…) gardent
// `same-origin`, la page reste publique, le reste du proxy ne change pas.
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, PAGE_SECURITY_HEADERS, proxy } from "./proxy";

const BASE = "http://localhost:3000";
const TOKEN = "R".repeat(43);
const COOKIE = { cookie: "tevee.session_token=abc.def" };

const call = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) => proxy(new NextRequest(`${BASE}${path}`, init));

describe("T159 — Referrer-Policy sous /invitation/", () => {
  const underInvitation = [
    "/invitation",
    "/invitation/",
    `/invitation/${TOKEN}`,
    `/invitation/${TOKEN}/`,
    `/invitation/${TOKEN}/autre-chose`,
    `/invitation/${TOKEN}/autre/chose/encore`,
    "/invitation/a/b",
    "/invitation//double",
    `/%69nvitation/${TOKEN}/autre-chose`,
    `/invitation/${TOKEN}%0A/x`,
  ];

  it.each(underInvitation)("%s : publique (sans cookie, aucune redirection), en-têtes T36, aucun référent", (path) => {
    expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` })).toBe(true);
    for (const init of [undefined, { headers: COOKIE }]) {
      const response = call(path, init);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-rewrite")).toBeNull();
      expect(response.headers.get("x-middleware-next")).toBe("1");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
  });

  it.each(["/invitations", "/invitations/abc", "/invitationX", "/invitationx/a/b", "/invitation-test/a", "/invitation%2Fabc", "/INVITATION/a/b", "/connexion", "/", "/reglages"])(
    "%s : pas sous /invitation/, référent inchangé (same-origin)",
    (path) => {
      for (const init of [undefined, { headers: COOKIE }]) {
        const response = call(path, init);
        expect(response.headers.get("location")).toBeNull();
        for (const [name, value] of Object.entries(PAGE_SECURITY_HEADERS)) expect(response.headers.get(name)).toBe(value);
      }
    },
  );

  it("les pages protégées restent protégées et gardent same-origin (rien d'autre ne change)", () => {
    for (const path of ["/ecrans", "/campagnes/x", "/admin", "/ecrans/invitation/a"]) {
      const response = call(path);
      expect(response.headers.get("location")).toBe(`${BASE}/connexion`);
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
    }
  });
});
