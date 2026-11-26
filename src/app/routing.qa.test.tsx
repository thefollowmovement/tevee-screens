// T04 — tests QA au niveau des pages et actions serveur (page → garde →
// session better-auth → PGlite). Seuls `next/headers` et `next/navigation`
// sont simulés, comme dans routing.test.tsx.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, sessions, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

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
  await f.handle.db.update(users).set({ active: true });
});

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
const formWith = (entries: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) fd.set(k, v);
  return fd;
};

async function adminIn(clientId: string) {
  state.headers = await f.login("admin");
  const { ouvrirEspace } = await import("./admin/actions");
  expect(await outcome(() => ouvrirEspace(formWith({ clientId })))).toBe("→ /ecrans");
}

describe("QA : la requête suivante est refusée après un changement en base", () => {
  it("client désactivé pendant que le gérant navigue : /ecrans → /connexion", async () => {
    const { default: Page } = await import("./(client)/ecrans/page");
    const { default: Layout } = await import("./(client)/layout");
    state.headers = await f.login("a");
    expect(await outcome(() => Page())).toContain("Mes écrans");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await outcome(() => Page())).toBe("→ /connexion");
    expect(await outcome(() => Layout({ children: child }))).toBe("→ /connexion");
  });

  it("utilisateur désactivé : / → /connexion, et sa session est effacée", async () => {
    const { default: Home } = await import("./page");
    state.headers = await f.login("b");
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userB));
    expect(await outcome(() => Home())).toBe("→ /connexion");
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userB))).toHaveLength(0);
  });

  it("session supprimée en base (cookie encore là) : toutes les pages → /connexion", async () => {
    const { default: Page } = await import("./(client)/planning/page");
    const { default: AdminLayout } = await import("./admin/layout");
    state.headers = await f.login("a");
    await f.handle.db.delete(sessions);
    expect(await outcome(() => Page())).toBe("→ /connexion");
    expect(await outcome(() => AdminLayout({ children: child }))).toBe("→ /connexion");
  });

  it("déconnexion puis rejeu de l'ancien cookie sur une page et sur les actions", async () => {
    const { seDeconnecter, quitterEspace } = await import("./actions");
    const { ouvrirEspace } = await import("./admin/actions");
    const { default: Page } = await import("./(client)/ecrans/page");
    state.headers = await f.login("admin");
    const old = state.headers;
    expect(await outcome(() => seDeconnecter())).toBe("→ /connexion");
    state.headers = old;
    expect(await outcome(() => Page())).toBe("→ /connexion");
    expect(await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })))).toBe("→ /connexion");
    expect(await outcome(() => quitterEspace())).toBe("→ /connexion");
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe("QA : admin dans l'espace d'un client", () => {
  it("client désactivé pendant que l'admin y est : les pages client renvoient vers /admin, sans bandeau", async () => {
    // [Dév T04, tour 2] Le bandeau est rendu par chaque page (décision n° 5 du
    // Chef : recalculé à chaque navigation), plus par le layout.
    const { default: ClientPage } = await import("./(client)/ecrans/page");
    const { default: ClientLayout } = await import("./(client)/layout");
    const { default: AdminLayout } = await import("./admin/layout");
    await adminIn(f.ids.B);
    expect(await outcome(() => ClientPage())).toContain("bandeau-espace");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    expect(await outcome(() => ClientPage())).toBe("→ /admin");
    expect(await outcome(() => ClientLayout({ children: child }))).toBe("→ /admin");
    const admin = await outcome(() => AdminLayout({ children: child }));
    expect(admin).toContain("contenu-enfant");
    expect(admin).not.toContain("bandeau-espace");
  });

  it.each([
    ["/ecrans", () => import("./(client)/ecrans/page")],
    ["/diffusion-express", () => import("./(client)/diffusion-express/page")],
    ["/campagnes", () => import("./(client)/campagnes/page")],
    ["/planning", () => import("./(client)/planning/page")],
    ["/mediatheque", () => import("./(client)/mediatheque/page")],
  ] as const)("%s en admin dans un espace : page rendue + bandeau (rendu par la page)", async (_path, load) => {
    // [Dév T04, tour 2] Le bandeau est rendu par chaque page (décision n° 5 du
    // Chef : recalculé à chaque navigation), plus par le layout.
    const { default: Page } = (await load()) as { default: () => Promise<ReactElement> };
    await adminIn(f.ids.A);
    // [Dév T05b / T07b / T09c / T10b2a / T11b] /ecrans, /mediatheque, /campagnes, /diffusion-express et /planning ne sont plus provisoires : on vérifie leur titre.
    const titles: Record<string, string> = {
      "/ecrans": "Mes écrans</h1>",
      "/mediatheque": "Médiathèque</h1>",
      "/campagnes": "Campagnes</h1>",
      "/diffusion-express": "Diffusion express</h1>",
      "/planning": "Planning</h1>",
    };
    expect(await outcome(() => Page())).toContain(titles[_path] ?? "Bientôt disponible");
    const html = await outcome(() => Page());
    expect(html).toMatch(/Vous êtes dans l&#x27;espace de <strong[^>]*>Le Comptoir<\/strong>/);
  });

  it("nom de client avec du HTML : échappé dans le bandeau", async () => {
    // [Dév T04, tour 2] Le bandeau est rendu par chaque page (décision n° 5 du
    // Chef : recalculé à chaque navigation), plus par le layout.
    const { default: ClientPage } = await import("./(client)/ecrans/page");
    await f.handle.db.update(clients).set({ name: `<img src=x onerror=alert(1)>` }).where(eq(clients.id, f.ids.A));
    try {
      await adminIn(f.ids.A);
      const html = await outcome(() => ClientPage());
      expect(html).not.toContain("<img src=x");
      expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    } finally {
      await f.handle.db.update(clients).set({ name: "Le Comptoir" }).where(eq(clients.id, f.ids.A));
    }
  });

  it("admin dans l'espace de A qui poste « ouvrir » pour B : passe à B, l'audit ferme A puis ouvre B", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    await adminIn(f.ids.A);
    expect(await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.B })))).toBe("→ /ecrans");
    const rows = await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt);
    expect(rows.map((r) => [r.action, r.actorUserId, r.actingAsClientId])).toEqual([
      ["space.open", f.ids.admin, f.ids.A],
      ["space.close", f.ids.admin, f.ids.A],
      ["space.open", f.ids.admin, f.ids.B],
    ]);
  });

  it("admin dans un espace qui poste « ouvrir » pour un client désactivé : erreur, il RESTE dans l'espace d'origine", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { getAuthService } = await import("@/server/auth/next");
    await adminIn(f.ids.A);
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    expect(await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.B })))).toBe("→ /admin?erreur=client-introuvable");
    const s = await getAuthService().getSession(state.headers);
    expect(s?.client?.id).toBe(f.ids.A);
  });
});

describe("QA : un client et les actions serveur", () => {
  it("client qui poste « ouvrir » pour son PROPRE client : 404, pas de bandeau, rien dans l'audit", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    // [Dév T04, tour 2] Le bandeau est rendu par chaque page (décision n° 5 du
    // Chef : recalculé à chaque navigation), plus par le layout.
    const { default: ClientPage } = await import("./(client)/ecrans/page");
    state.headers = await f.login("a");
    expect(await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })))).toBe("404");
    expect(await outcome(() => ClientPage())).not.toContain("bandeau-espace");
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("client qui ajoute role=admin, userId, actingAsClientId au formulaire : ignoré", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    state.headers = await f.login("a");
    const form = formWith({ clientId: f.ids.B, role: "admin", userId: f.ids.admin, actingAsClientId: f.ids.B });
    expect(await outcome(() => ouvrirEspace(form))).toBe("404");
    const [row] = await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userA));
    expect(row?.actingAsClientId).toBeNull();
  });
});

describe("QA : connexion par l'action serveur (adresse IP)", () => {
  // [Dév T04, tour 2] Décision n° 1 du Chef : l'IP est la valeur de
  // X-Forwarded-For située à TRUSTED_PROXY_HOPS positions de la fin (ce que le
  // visiteur met au début de l'en-tête ne compte pas) ; X-Real-IP n'est plus lu.
  it("avec 1 proxy de confiance, le compteur suit la DERNIÈRE valeur de X-Forwarded-For : changer le début de l'en-tête ne débloque pas", async () => {
    const { seConnecter } = await import("./connexion/actions");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    try {
      for (let i = 0; i < 5; i++) {
        state.headers = new Headers({ "x-forwarded-for": `10.0.0.${i}, 203.0.113.90` });
        const r = await seConnecter({ error: null, email: "" }, formWith({ email: EMAILS.b, password: "mauvais-mot-de-passe" }));
        expect(r.error).toBe("E-mail ou mot de passe incorrect.");
      }
      state.headers = new Headers({ "x-forwarded-for": "10.0.0.99, 203.0.113.90" });
      const result = await seConnecter({ error: null, email: "" }, formWith({ email: EMAILS.b, password: PASSWORDS.b }));
      expect(result.error).toMatch(/Trop de tentatives/);
      expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userB))).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("clientIp : N-ième valeur depuis la fin, en-tête ignoré sans proxy de confiance, X-Real-IP ignoré", async () => {
    const { clientIp } = await import("@/server/auth/next");
    const h = new Headers({ "x-forwarded-for": "6.6.6.6, 203.0.113.5 , 10.0.0.1", "x-real-ip": "7.7.7.7" });
    expect(clientIp(h, 0)).toBe("inconnue");
    expect(clientIp(h, 1)).toBe("10.0.0.1");
    expect(clientIp(h, 2)).toBe("203.0.113.5");
    expect(clientIp(h, 4)).toBe("inconnue");
    expect(clientIp(new Headers({ "x-real-ip": " 203.0.113.5 " }), 1)).toBe("inconnue");
    expect(clientIp(new Headers({ "x-forwarded-for": "1.2.3.4, " }), 1)).toBe("inconnue");
    expect(clientIp(new Headers(), 1)).toBe("inconnue");
  });

  it("e-mail renvoyé dans l'état du formulaire : tronqué, jamais le mot de passe", async () => {
    const { seConnecter } = await import("./connexion/actions");
    state.headers = new Headers({ "x-forwarded-for": "203.0.113.91" });
    const result = await seConnecter(
      { error: null, email: "" },
      formWith({ email: `${"x".repeat(5000)}@a.fr`, password: "mot-de-passe-envoye" }),
    );
    expect(result.email.length).toBeLessThanOrEqual(254);
    expect(JSON.stringify(result)).not.toContain("mot-de-passe-envoye");
  });
});

// Utilisé pour vérifier qu'aucun compte n'a été créé par les tests ci-dessus.
it("QA : aucun compte créé par la connexion", async () => {
  expect((await f.handle.db.select().from(users)).map((u) => u.email).sort()).toEqual(
    [EMAILS.a, EMAILS.admin, EMAILS.b].sort(),
  );
});
