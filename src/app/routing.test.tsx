// T04 : protection des pages et actions serveur, de bout en bout (page → garde
// → session better-auth → base PGlite). Seuls `next/headers` (en-têtes de la
// requête) et `next/navigation` (redirect / notFound) sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, sessions } from "@/server/db/schema";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
}));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
  }
}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/ecrans",
  // Utilisé par la zone d'import de la Médiathèque (T07b).
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});
beforeEach(async () => {
  state.headers = new Headers();
  await f.handle.db.delete(sessions);
  await f.handle.db.delete(auditLog);
  await f.handle.db.update(clients).set({ active: true });
});

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

/** Résultat d'un appel : URL de redirection, « 404 », ou rendu HTML. */
async function outcome(run: () => unknown): Promise<string> {
  try {
    const result = await run();
    return result ? renderToStaticMarkup(result as ReactElement) : "";
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

const child = <p>contenu-enfant</p>;

describe("/ : redirection selon le rôle", () => {
  it.each([
    ["anonyme", "→ /connexion"],
    ["a", "→ /ecrans"],
    ["admin", "→ /admin"],
  ] as const)("%s %s", async (who, expected) => {
    const { default: Home } = await import("./page");
    await as(who);
    expect(await outcome(() => Home())).toBe(expected);
  });

  it("admin dans l'espace d'un client → /ecrans", async () => {
    const { default: Home } = await import("./page");
    await asAdminIn(f.ids.A);
    expect(await outcome(() => Home())).toBe("→ /ecrans");
  });

  it("cookie forgé → /connexion", async () => {
    const { default: Home } = await import("./page");
    state.headers = new Headers({ cookie: "tevee.session_token=faux.cookie" });
    expect(await outcome(() => Home())).toBe("→ /connexion");
  });
});

describe("/connexion", () => {
  it("non connecté : formulaire avec vrais <label>, champs et <button>", async () => {
    const { default: ConnexionPage } = await import("./connexion/page");
    const html = await outcome(() => ConnexionPage());
    expect(html).toContain("<h1");
    expect(html).toMatch(/<label[^>]*for="email"[^>]*>E-mail<\/label>/);
    expect(html).toMatch(/<label[^>]*for="password"[^>]*>Mot de passe<\/label>/);
    expect(html).toMatch(/<input[^>]*type="password"[^>]*autoComplete="current-password"|<input[^>]*autocomplete="current-password"/i);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Se connecter<\/button>/);
    expect(html).toContain("min-h-12");
  });

  it("déjà connecté : renvoyé vers son accueil", async () => {
    const { default: ConnexionPage } = await import("./connexion/page");
    await as("a");
    expect(await outcome(() => ConnexionPage())).toBe("→ /ecrans");
    await as("admin");
    expect(await outcome(() => ConnexionPage())).toBe("→ /admin");
  });

  it("action seConnecter : mauvais mot de passe → message générique ; bon → redirection", async () => {
    const { seConnecter } = await import("./connexion/actions");
    const form = (email: string, password: string) => {
      const fd = new FormData();
      fd.set("email", email);
      fd.set("password", password);
      return fd;
    };
    state.headers = new Headers({ "x-forwarded-for": "203.0.113.200, 10.0.0.1" });
    const initial = { error: null, email: "" };
    expect(await seConnecter(initial, form(EMAILS.a, "mauvais-mot-de-passe"))).toEqual({
      error: "E-mail ou mot de passe incorrect.",
      email: EMAILS.a,
    });
    expect(await seConnecter(initial, form("inconnu@example.com", "x"))).toEqual({
      error: "E-mail ou mot de passe incorrect.",
      email: "inconnu@example.com",
    });
    expect(await outcome(() => seConnecter(initial, form(EMAILS.a, PASSWORDS.a)))).toBe("→ /ecrans");
    expect(await outcome(() => seConnecter(initial, form(EMAILS.admin, PASSWORDS.admin)))).toBe("→ /admin");
  });

  it("action seConnecter : la réponse ne contient jamais le mot de passe", async () => {
    const { seConnecter } = await import("./connexion/actions");
    const fd = new FormData();
    fd.set("email", EMAILS.b);
    fd.set("password", "secret-tres-secret-123");
    state.headers = new Headers({ "x-forwarded-for": "203.0.113.201" });
    const result = await seConnecter({ error: null, email: "" }, fd);
    expect(JSON.stringify(result)).not.toContain("secret-tres-secret-123");
  });
});

describe("/admin : équipe Tevee seulement", () => {
  it("non connecté → /connexion (layout et page)", async () => {
    const { default: AdminLayout } = await import("./admin/layout");
    const { default: AdminPage } = await import("./admin/page");
    expect(await outcome(() => AdminLayout({ children: child }))).toBe("→ /connexion");
    expect(await outcome(() => AdminPage({ params: Promise.resolve({}), searchParams: Promise.resolve({}) }))).toBe("→ /connexion");
  });

  it("client → 404 (pas 403), dans le layout ET dans la page", async () => {
    const { default: AdminLayout } = await import("./admin/layout");
    const { default: AdminPage } = await import("./admin/page");
    await as("a");
    expect(await outcome(() => AdminLayout({ children: child }))).toBe("404");
    expect(await outcome(() => AdminPage({ params: Promise.resolve({}), searchParams: Promise.resolve({}) }))).toBe("404");
  });

  it("admin : liste des clients actifs avec « Ouvrir son espace »", async () => {
    const { default: AdminLayout } = await import("./admin/layout");
    const { default: AdminPage } = await import("./admin/page");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    await as("admin");
    const layout = await outcome(() => AdminLayout({ children: child }));
    expect(layout).toContain("contenu-enfant");
    expect(layout).not.toContain("Vous êtes dans l&#x27;espace");
    const page = await outcome(() => AdminPage({ params: Promise.resolve({}), searchParams: Promise.resolve({}) }));
    expect(page).toContain("Le Comptoir");
    expect(page).not.toContain("Boulangerie Martin");
    expect(page).toMatch(/<button[^>]*type="submit"[^>]*>Ouvrir son espace/);
    expect(page).toContain(`value="${f.ids.A}"`);
  });

  it("admin dans l'espace d'un client → renvoyé vers /ecrans (doit d'abord quitter)", async () => {
    const { default: AdminLayout } = await import("./admin/layout");
    await asAdminIn(f.ids.A);
    expect(await outcome(() => AdminLayout({ children: child }))).toBe("→ /ecrans");
  });
});

describe("espace client : layout, bandeau et pages", () => {
  const pages = [
    ["/ecrans", () => import("./(client)/ecrans/page"), "Mes écrans"],
    ["/diffusion-express", () => import("./(client)/diffusion-express/page"), "Diffusion express"],
    ["/campagnes", () => import("./(client)/campagnes/page"), "Campagnes"],
    ["/planning", () => import("./(client)/planning/page"), "Planning"],
    ["/mediatheque", () => import("./(client)/mediatheque/page"), "Médiathèque"],
  ] as const;

  it.each(pages)("%s : la page se protège elle-même (non connecté → /connexion ; admin sans espace → /admin)", async (_path, load, title) => {
    const { default: Page } = (await load()) as { default: () => Promise<ReactElement> };
    expect(await outcome(() => Page())).toBe("→ /connexion");
    await as("admin");
    expect(await outcome(() => Page())).toBe("→ /admin");
    await as("a");
    expect(await outcome(() => Page())).toContain(title);
  });

  it("client : menu de la maquette (rendu par la page), pas de bandeau ; le layout ne fait que la garde", async () => {
    const { default: Page } = await import("./(client)/planning/page");
    const { default: ClientLayout } = await import("./(client)/layout");
    await as("a");
    expect(await outcome(() => ClientLayout({ children: child }))).toBe("<p>contenu-enfant</p>");
    const html = await outcome(() => Page());
    for (const label of ["Mes écrans", "Diffusion express", "Campagnes", "Planning", "Médiathèque"]) {
      expect(html).toContain(`>${label}</a>`);
    }
    expect(html).toContain("Le Comptoir");
    expect(html).toContain("Se déconnecter");
    expect(html).not.toContain("bandeau-espace");
  });

  it("admin sans espace ouvert → /admin ; non connecté → /connexion", async () => {
    const { default: ClientLayout } = await import("./(client)/layout");
    expect(await outcome(() => ClientLayout({ children: child }))).toBe("→ /connexion");
    await as("admin");
    expect(await outcome(() => ClientLayout({ children: child }))).toBe("→ /admin");
  });

  it("admin dans l'espace d'un client : bandeau permanent avec le nom du client et « Quitter »", async () => {
    const { default: Page } = await import("./(client)/planning/page");
    await asAdminIn(f.ids.B);
    const html = await outcome(() => Page());
    expect(html).toContain('data-testid="bandeau-espace"');
    expect(html).toMatch(/Vous êtes dans l&#x27;espace de <strong[^>]*>Boulangerie Martin<\/strong>/);
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*>Quitter<\/button>/);
    // Le formulaire « Quitter » envoie l'espace affiché (règle des deux onglets).
    expect(html).toContain(`name="espaceClientId" value="${f.ids.B}"`);
    // Visible sur téléphone : collé en haut, jamais masqué selon la taille d'écran.
    const bandeau = html.match(/<div[^>]*data-testid="bandeau-espace"[^>]*>/)![0];
    expect(bandeau).toContain("sticky");
    expect(bandeau).toContain("top-0");
    expect(bandeau).toMatch(/bg-rose/);
    expect(bandeau).toMatch(/text-prune-noir/);
    expect(bandeau).not.toMatch(/hidden/);
    // Le bandeau est AVANT le menu et le contenu ; le menu ordinateur est décalé de sa hauteur.
    expect(html.indexOf("bandeau-espace")).toBeLessThan(html.indexOf("<h1"));
    expect(html).toContain("[--bandeau-h:3.75rem]");
    expect(html).toMatch(/<aside[^>]*md:top-\(--bandeau-h\)/);
  });
});

describe("actions serveur : ouvrir / quitter un espace, se déconnecter", () => {
  const formWith = (clientId: string) => {
    const fd = new FormData();
    fd.set("clientId", clientId);
    return fd;
  };

  it("client qui poste « ouvrir l'espace » d'un autre client → 404, rien d'écrit", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    await as("a");
    expect(await outcome(() => ouvrirEspace(formWith(f.ids.B)))).toBe("404");
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
    const { getCurrentSession } = await import("@/server/auth/next");
    expect((await getCurrentSession())?.ctx).toEqual({ userId: f.ids.userA, role: "client", clientId: f.ids.A });
  });

  it("non connecté → /connexion", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    expect(await outcome(() => ouvrirEspace(formWith(f.ids.A)))).toBe("→ /connexion");
  });

  it("admin : client inexistant ou désactivé → retour à /admin avec un message, rien d'écrit", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    await as("admin");
    // T14f : identifiants mal formés (caractère nul, trop long) → même refus, jamais une erreur PostgreSQL.
    for (const id of ["inexistant", f.ids.B, "", "\u0000", `${f.ids.A}\u0000`, "a".repeat(129)]) {
      expect(await outcome(() => ouvrirEspace(formWith(id)))).toBe("→ /admin?erreur=client-introuvable");
    }
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("admin : espace changé dans un autre onglet pendant l'ouverture → /admin avec un message, pas /connexion (tour 3)", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { getAuthService } = await import("@/server/auth/next");
    const { OtherTabError, AccessDeniedError } = await import("@/server/auth");
    await as("admin");
    const spy = vi.spyOn(getAuthService(), "openClientSpace").mockRejectedValueOnce(new OtherTabError());
    expect(await outcome(() => ouvrirEspace(formWith(f.ids.A)))).toBe("→ /admin?erreur=autre-onglet");
    // Une autre AccessDeniedError (session fermée entre-temps) renvoie toujours vers /connexion.
    spy.mockRejectedValueOnce(new AccessDeniedError("Votre session a expiré."));
    expect(await outcome(() => ouvrirEspace(formWith(f.ids.A)))).toBe("→ /connexion");
    spy.mockRestore();
    const { default: AdminPage } = await import("./admin/page");
    const html = await outcome(() =>
      AdminPage({ searchParams: Promise.resolve({ erreur: "autre-onglet" }) } as unknown as PageProps<"/admin">),
    );
    expect(html).toContain("Vous avez changé d&#x27;espace dans un autre onglet");
  });

  it("admin : ouvrir → /ecrans + audit ; quitter → /admin + audit", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { quitterEspace } = await import("./actions");
    await as("admin");
    expect(await outcome(() => ouvrirEspace(formWith(f.ids.A)))).toBe("→ /ecrans");
    const quitter = new FormData();
    quitter.set("espaceClientId", f.ids.A);
    expect(await outcome(() => quitterEspace(quitter))).toBe("→ /admin");
    const rows = await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt);
    expect(rows.map((r) => [r.action, r.actorUserId, r.actingAsClientId])).toEqual([
      ["space.open", f.ids.admin, f.ids.A],
      ["space.close", f.ids.admin, f.ids.A],
    ]);
  });

  it("quitter : un client est renvoyé à /ecrans sans rien écrire ; non connecté → /connexion", async () => {
    const { quitterEspace } = await import("./actions");
    expect(await outcome(() => quitterEspace())).toBe("→ /connexion");
    await as("a");
    expect(await outcome(() => quitterEspace())).toBe("→ /ecrans");
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("se déconnecter : session supprimée, retour à /connexion", async () => {
    const { seDeconnecter } = await import("./actions");
    await as("a");
    expect(await outcome(() => seDeconnecter())).toBe("→ /connexion");
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userA))).toHaveLength(0);
  });
});

describe("proxy : raccourci de redirection (pas une protection)", () => {
  it("sans cookie de session → /connexion ; avec un cookie → laisse passer (vérifié ensuite par la page)", async () => {
    const { proxy } = await import("../proxy");
    const { NextRequest } = await import("next/server");
    const without = proxy(new NextRequest("http://localhost:3000/admin"));
    expect(without.status).toBe(307);
    expect(without.headers.get("location")).toBe("http://localhost:3000/connexion");
    const withCookie = proxy(
      new NextRequest("http://localhost:3000/ecrans", { headers: { cookie: "tevee.session_token=abc.def" } }),
    );
    expect(withCookie.headers.get("location")).toBeNull();
    expect(withCookie.headers.get("x-middleware-next")).toBe("1");
  });

  it("le préfixe du cookie est le même que celui de better-auth, et toutes les pages protégées sont couvertes", async () => {
    const { config, SESSION_COOKIE_PREFIX } = await import("../proxy");
    const { COOKIE_PREFIX } = await import("@/server/auth/better-auth");
    expect(SESSION_COOKIE_PREFIX).toBe(COOKIE_PREFIX);
    for (const path of ["/ecrans", "/diffusion-express", "/campagnes", "/planning", "/mediatheque", "/alertes", "/admin"]) {
      expect(config.matcher).toContain(`${path}/:path*`);
    }
    expect(config.matcher).not.toContain("/connexion/:path*");
  });
});

describe("tour 2 : deux onglets et règle de l'espace attendu", () => {
  const quitterForm = (clientId?: string) => {
    const fd = new FormData();
    if (clientId !== undefined) fd.set("espaceClientId", clientId);
    return fd;
  };

  it("chaque page recalcule le bandeau : après un changement d'espace dans un autre onglet, la page suivante dit la vérité", async () => {
    const { default: Planning } = await import("./(client)/planning/page");
    const { default: Ecrans } = await import("./(client)/ecrans/page");
    const { ouvrirEspace } = await import("./admin/actions");
    await asAdminIn(f.ids.A);
    expect(await outcome(() => Ecrans())).toContain("<strong class=\"font-bold\">Le Comptoir</strong>");
    // « Autre onglet » : même cookie, ouvre B.
    const fd = new FormData();
    fd.set("clientId", f.ids.B);
    expect(await outcome(() => ouvrirEspace(fd))).toBe("→ /ecrans");
    const html = await outcome(() => Planning());
    expect(html).toContain("<strong class=\"font-bold\">Boulangerie Martin</strong>");
    expect(html).not.toContain("Le Comptoir");
  });

  it("« Quitter » envoyé depuis un onglet resté sur un autre espace : refusé, rien n'est écrit, message affiché", async () => {
    const { quitterEspace } = await import("./actions");
    const { default: Ecrans } = await import("./(client)/ecrans/page");
    await asAdminIn(f.ids.B);
    const before = (await f.handle.db.select().from(auditLog)).length;
    for (const form of [quitterForm(f.ids.A), quitterForm(""), quitterForm()]) {
      expect(await outcome(() => quitterEspace(form))).toBe("→ /ecrans?erreur=autre-onglet");
    }
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(before);
    const { getCurrentSession } = await import("@/server/auth/next");
    expect((await getCurrentSession())?.client?.id).toBe(f.ids.B);
    const html = await outcome(() => Ecrans({ searchParams: Promise.resolve({ erreur: "autre-onglet" }) }));
    expect(html).toContain("Vous avez changé d&#x27;espace dans un autre onglet. Rechargez la page.");
    expect(html).toContain('role="alert"');
  });

  it("« Quitter » avec le bon espace : accepté", async () => {
    const { quitterEspace } = await import("./actions");
    await asAdminIn(f.ids.B);
    expect(await outcome(() => quitterEspace(quitterForm(f.ids.B)))).toBe("→ /admin");
  });

  it("admin sans espace ouvert qui poste « Quitter » : renvoyé vers /admin sans rien écrire", async () => {
    const { quitterEspace } = await import("./actions");
    await as("admin");
    expect(await outcome(() => quitterEspace(quitterForm(f.ids.A)))).toBe("→ /admin");
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("le logo est une image accessible", async () => {
    const { default: ConnexionPage } = await import("./connexion/page");
    const html = await outcome(() => ConnexionPage());
    expect(html).toMatch(/<span role="img"[^>]*aria-label="tevee"/);
  });

  it("sans bandeau, le menu ordinateur n'est pas décalé", async () => {
    const { default: Ecrans } = await import("./(client)/ecrans/page");
    await as("a");
    expect(await outcome(() => Ecrans())).toContain("[--bandeau-h:0px]");
  });
});
