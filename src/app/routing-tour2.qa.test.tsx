// T04 tour 2 — tests QA au niveau des actions serveur et des pages :
// TRUSTED_PROXY_HOPS avec en-têtes forgés, onglet périmé, client désactivé
// pendant que l'admin est dans son espace. Seuls `next/headers` et
// `next/navigation` sont simulés.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, sessions } from "@/server/db/schema";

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
});
afterEach(() => {
  vi.unstubAllEnvs();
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
const formWith = (entries: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) fd.set(k, v);
  return fd;
};

// Chaque test utilise son propre e-mail inconnu : le limiteur de l'app est
// partagé par tout le fichier (getAuthService est un singleton).
async function attempt(email: string, xff: string | null, password = "mauvais-mot-de-passe") {
  const { seConnecter } = await import("./connexion/actions");
  state.headers = new Headers(xff === null ? {} : { "x-forwarded-for": xff });
  return seConnecter({ error: null, email: "" }, formWith({ email, password }));
}

describe("QA tour 2 : TRUSTED_PROXY_HOPS et X-Forwarded-For forgé", () => {
  it("HOPS=0 (défaut) : changer X-Forwarded-For à chaque essai ne contourne rien (5 échecs puis blocage)", async () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "0");
    const email = "hops0@ex.fr";
    for (let i = 0; i < 5; i++) {
      expect((await attempt(email, `10.9.${i}.1`)).error).toBe("E-mail ou mot de passe incorrect.");
    }
    expect((await attempt(email, "10.9.99.1")).error).toMatch(/Trop de tentatives/);
    expect((await attempt(email, null)).error).toMatch(/Trop de tentatives/);
  });

  it("HOPS=1 : début de l'en-tête forgé à chaque essai, dernière valeur (ajoutée par le proxy) identique → bloqué à la 6e", async () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    const email = "hops1@ex.fr";
    for (let i = 0; i < 5; i++) await attempt(email, `1.1.1.${i}, 8.8.8.${i}, 203.0.113.61`);
    expect((await attempt(email, "9.9.9.9, 203.0.113.61")).error).toMatch(/Trop de tentatives/);
    // Le vrai visiteur d'une autre IP n'est pas bloqué par ce couple (e-mail, IP).
    expect((await attempt(email, "203.0.113.62")).error).toBe("E-mail ou mot de passe incorrect.");
  });

  it("HOPS=1 : en-tête bourré de virgules et d'espaces → toujours la dernière valeur", async () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    const email = "hops1-virgules@ex.fr";
    for (let i = 0; i < 5; i++) await attempt(email, `${",".repeat(i)} , ,203.0.113.63`);
    expect((await attempt(email, "203.0.113.63")).error).toMatch(/Trop de tentatives/);
  });

  it("HOPS=2 : deux proxys ; ce que le visiteur met devant ne compte pas", async () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "2");
    const email = "hops2@ex.fr";
    for (let i = 0; i < 5; i++) await attempt(email, `6.6.6.${i}, 203.0.113.64, 10.0.0.${i}`);
    // Même visiteur (avant-dernière valeur), autre forge et autre proxy interne : bloqué.
    expect((await attempt(email, "7.7.7.7, 7.7.7.8, 203.0.113.64, 10.0.0.200")).error).toMatch(/Trop de tentatives/);
  });

  it("HOPS=2 avec un en-tête trop court : clé « inconnue » (jamais une valeur au hasard)", async () => {
    const { clientIp } = await import("@/server/auth/next");
    expect(clientIp(new Headers({ "x-forwarded-for": "203.0.113.65" }), 2)).toBe("inconnue");
    expect(clientIp(new Headers({ "x-forwarded-for": "" }), 2)).toBe("inconnue");
    expect(clientIp(new Headers({ "x-forwarded-for": ",,," }), 1)).toBe("inconnue");
  });

  it("le plafond par e-mail tient même si chaque essai vient d'une vraie IP différente (HOPS=1)", async () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    const email = "plafond@ex.fr";
    for (let i = 0; i < 20; i++) {
      expect((await attempt(email, `203.0.113.${100 + i}`)).error).toBe("E-mail ou mot de passe incorrect.");
    }
    expect((await attempt(email, "203.0.113.250")).error).toMatch(/Trop de tentatives/);
  });
});

describe("QA tour 2 : onglet périmé et « Quitter »", () => {
  async function adminSession() {
    state.headers = await f.login("admin");
    const { getAuthService } = await import("@/server/auth/next");
    return getAuthService();
  }

  it("onglet 1 affiche A, onglet 2 ouvre B ; « Quitter » de l'onglet 1 : refusé, B reste ouvert, audit inchangé ; la page suivante de l'onglet 1 dit B", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { quitterEspace } = await import("./actions");
    const { default: Planning } = await import("./(client)/planning/page");
    await adminSession();
    expect(await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })))).toBe("→ /ecrans");
    expect(await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.B })))).toBe("→ /ecrans");
    const before = await f.handle.db.select().from(auditLog);
    expect(await outcome(() => quitterEspace(formWith({ espaceClientId: f.ids.A })))).toBe("→ /ecrans?erreur=autre-onglet");
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(before.length);
    const html = await outcome(() => Planning());
    expect(html).toMatch(/Vous êtes dans l&#x27;espace de <strong[^>]*>Boulangerie Martin<\/strong>/);
    expect(html).not.toContain("Le Comptoir");
    // « Quitter » depuis la page à jour : accepté.
    expect(await outcome(() => quitterEspace(formWith({ espaceClientId: f.ids.B })))).toBe("→ /admin");
  });

  it("« Quitter » sans champ, vide, ou avec un id inventé : refusé, rien n'est écrit", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { quitterEspace } = await import("./actions");
    await adminSession();
    await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })));
    const before = (await f.handle.db.select().from(auditLog)).length;
    for (const form of [new FormData(), formWith({ espaceClientId: "" }), formWith({ espaceClientId: "inexistant" })]) {
      expect(await outcome(() => quitterEspace(form))).toBe("→ /ecrans?erreur=autre-onglet");
    }
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(before);
  });

  it("onglet 2 a déjà quitté ; « Quitter » de l'onglet 1 : renvoyé vers /admin sans écrire de 2e fermeture", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { quitterEspace } = await import("./actions");
    await adminSession();
    await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })));
    expect(await outcome(() => quitterEspace(formWith({ espaceClientId: f.ids.A })))).toBe("→ /admin");
    expect(await outcome(() => quitterEspace(formWith({ espaceClientId: f.ids.A })))).toBe("→ /admin");
    const closes = (await f.handle.db.select().from(auditLog)).filter((r) => r.action === "space.close");
    expect(closes).toHaveLength(1);
  });

  it("un client qui poste « Quitter » avec l'id de son propre client : renvoyé chez lui, rien d'écrit", async () => {
    const { quitterEspace } = await import("./actions");
    state.headers = await f.login("a");
    expect(await outcome(() => quitterEspace(formWith({ espaceClientId: f.ids.A })))).toBe("→ /ecrans");
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe("QA tour 2 : client désactivé pendant que l'admin est dans son espace", () => {
  it("pages client → /admin ; une seule ligne space.close « client désactivé », même avec 5 requêtes simultanées", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { getAuthService } = await import("@/server/auth/next");
    const { default: Page } = await import("./(client)/campagnes/page");
    state.headers = await f.login("admin");
    await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.B })));
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    const headers = state.headers;
    const results = await Promise.all(Array.from({ length: 5 }, () => getAuthService().getSession(headers)));
    for (const s of results) expect(s?.actingAs).toBe(false);
    expect(await outcome(() => Page())).toBe("→ /admin");
    const closes = (await f.handle.db.select().from(auditLog)).filter((r) => r.action === "space.close");
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ actorUserId: f.ids.admin, actingAsClientId: f.ids.B, details: { reason: "client désactivé" } });
  });

  it("« Quitter » envoyé après la désactivation : pas d'erreur 500, retour à /admin, pas de 2e fermeture", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { quitterEspace } = await import("./actions");
    state.headers = await f.login("admin");
    await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })));
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await outcome(() => quitterEspace(formWith({ espaceClientId: f.ids.A })))).toBe("→ /admin");
    const closes = (await f.handle.db.select().from(auditLog)).filter((r) => r.action === "space.close");
    expect(closes).toHaveLength(1);
  });

  it("le gérant du client désactivé est déconnecté en même temps", async () => {
    const { default: Page } = await import("./(client)/ecrans/page");
    state.headers = await f.login("b");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    expect(await outcome(() => Page())).toBe("→ /connexion");
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userB))).toHaveLength(0);
  });
});

describe("QA tour 2 : reconnexion sur un appareil qui a déjà une session", () => {
  it("connexion ratée avec un cookie valide d'un autre compte : l'ancienne session n'est PAS supprimée", async () => {
    const { seConnecter } = await import("./connexion/actions");
    const old = await f.login("a");
    state.headers = new Headers(old);
    const r = await seConnecter({ error: null, email: "" }, formWith({ email: EMAILS.b, password: "mauvais-mot-de-passe" }));
    expect(r.error).toBe("E-mail ou mot de passe incorrect.");
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userA))).toHaveLength(1);
  });

  it("connexion réussie de B avec le cookie de A : la session de A est fermée, celle de B créée", async () => {
    const { seConnecter } = await import("./connexion/actions");
    state.headers = new Headers(await f.login("a"));
    expect(await outcome(() => seConnecter({ error: null, email: "" }, formWith({ email: EMAILS.b, password: PASSWORDS.b })))).toBe(
      "→ /ecrans",
    );
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userA))).toHaveLength(0);
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userB))).toHaveLength(1);
  });
});
