// T159 (QA) — Referrer-Policy sous /invitation/ : adresses limites.
// Chemins encodés (une ou deux fois), barre finale, barres doublées, majuscules,
// paramètres de requête, fragment, chemin illisible, voisins (`/invitations`,
// `/invitation-x`, `/invitation.txt`…), et pages protégées qui contiennent le
// mot « invitation ». Règle : `no-referrer` pour `/invitation` et TOUT chemin
// sous `/invitation/` (brut ou décodé une fois), `same-origin` partout ailleurs ;
// les autres en-têtes T36 et la protection des pages ne bougent pas.
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";
import { config, INVITATION_PAGE_HEADERS, PAGE_SECURITY_HEADERS, proxy, UNREADABLE_PATH_TARGET } from "./proxy";

const BASE = "http://localhost:3000";
const TOKEN = "Q".repeat(43);
const COOKIE = { cookie: "tevee.session_token=abc.def" };
const call = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) => proxy(new NextRequest(`${BASE}${path}`, init));

function expectT36(response: Response, referrer: string) {
  expect(response.headers.get("referrer-policy")).toBe(referrer);
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
}

describe("T159 QA — no-referrer : formes limites de /invitation/…", () => {
  const paths = [
    "/invitation?jeton=abc",
    "/invitation/?x=1",
    `/invitation/${TOKEN}?utm_source=mail`,
    `/invitation/${TOKEN}/?a=b&c=d`,
    "/invitation//",
    "/invitation///a",
    `/invitation//${TOKEN}//x`,
    `/invitation/${TOKEN}/%2F%2Fautre`,
    `/invitation/${TOKEN}%2Fautre`,
    "/invitation/%41bc",
    "/%69nvitation",
    "/%69nvitation/",
    `/%69nvitation/${TOKEN}/x`,
    "/invit%61tion/x/y",
    "/%69%6E%76%69%74%61%74%69%6F%6E/abc",
    "/invitation/%E0%A4%A",
    "/invitation/%",
    `/invitation/${TOKEN}/..%2Fconnexion`,
    "/invitation/%20",
    "/invitation/abc%00",
    "/invitation/%C3%A9t%C3%A9",
    "/invitation/é",
  ];

  it.each(paths)("%s : no-referrer, publique, aucune redirection ni réécriture (avec ou sans cookie)", (path) => {
    for (const init of [undefined, { headers: COOKIE }]) {
      const response = call(path, init);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("x-middleware-rewrite")).toBeNull();
      expectT36(response, "no-referrer");
    }
  });

  it("fragment (#jeton) : jamais vu par le serveur, mais l'adresse reste sous /invitation → no-referrer", () => {
    expectT36(call(`/invitation#${TOKEN}`), "no-referrer");
    expectT36(call(`/invitation/#${TOKEN}`), "no-referrer");
  });

  it("le matcher du proxy couvre ces adresses (sinon aucun en-tête ne serait posé)", () => {
    for (const path of ["/invitation", "/invitation/", "/invitation//", `/invitation/${TOKEN}/a/b/c`, "/%69nvitation/abc", "/invitation?x=1"]) {
      expect(unstable_doesMiddlewareMatch({ config, url: `${BASE}${path}` }), path).toBe(true);
    }
  });

  it("seule la Referrer-Policy change : la valeur posée est celle de INVITATION_PAGE_HEADERS, rien d'autre", () => {
    const response = call(`/invitation/${TOKEN}/x`);
    expect(INVITATION_PAGE_HEADERS).toEqual({ "Referrer-Policy": "no-referrer" });
    for (const [name, value] of Object.entries(PAGE_SECURITY_HEADERS)) {
      expect(response.headers.get(name)).toBe(name === "Referrer-Policy" ? "no-referrer" : value);
    }
  });
});

describe("T159 QA — same-origin : voisins et pages qui ne sont pas sous /invitation/", () => {
  const neighbours = [
    "/invitations",
    "/invitations/",
    `/invitations/${TOKEN}`,
    "/invitationX",
    "/invitation-x/abc",
    "/invitation_x",
    "/invitation.txt",
    "/invitation%20",
    "/invitation%2F",
    "/invitation%2f" + TOKEN,
    "/invitation%252Fabc",
    "/%2569nvitation/abc",
    "/INVITATION",
    "/INVITATION/",
    "/Invitation/abc",
    "/invitatioN/abc",
    "/xinvitation/abc",
    "/connexion?suite=/invitation/abc",
    "/connexion/invitation/abc",
    "/_tevee/invitation",
  ];

  it.each(neighbours)("%s : same-origin, en-têtes T36 inchangés", (path) => {
    for (const init of [undefined, { headers: COOKIE }]) {
      const response = call(path, init);
      expectT36(response, "same-origin");
      expect(response.headers.get("location")).toBeNull();
    }
  });

  it("pages protégées contenant « invitation » : toujours redirigées sans cookie, same-origin", () => {
    for (const path of ["/admin/invitation", "/admin/invitation/abc", "/ecrans/invitation", "/admin/clients/x/invitations", "/%61dmin/invitation/a"]) {
      const response = call(path);
      expect(response.headers.get("location"), path).toBe(`${BASE}/connexion`);
      expect(response.headers.get("referrer-policy"), path).toBe("same-origin");
    }
  });

  it("page protégée illisible avec cookie (T41) : réécriture inchangée, pas confondue avec la page du lien", () => {
    const response = call("/admin/invitation/%E0%A4%A", { headers: COOKIE });
    expect(response.headers.get("x-middleware-rewrite")).toBe(`${BASE}${UNREADABLE_PATH_TARGET}`);
    expect(response.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("/invitation illisible avec cookie : pas de réécriture T41 (page publique), mais no-referrer", () => {
    const response = call("/invitation/%E0%A4%A", { headers: COOKIE });
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });
});
