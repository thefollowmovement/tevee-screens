// T04 tour 3 — tests QA : « Ouvrir » / « Quitter » venant d'un autre onglet
// côté admin, et avertissement de démarrage avec TRUSTED_PROXY_HOPS=0.
// Seuls `next/headers` et `next/navigation` sont simulés.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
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
  usePathname: () => "/admin",
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

// T63 : au démarrage, l'app vérifie aussi que la base PostgreSQL est à jour
// (testé dans migration-etat.t63.test.ts). Ici aucune base n'écoute : réponse
// « à jour », pour ne pas attendre les essais de connexion.
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: async () => ({ status: "current" }),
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
  vi.restoreAllMocks();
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

async function audit() {
  return (await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt)).map((r) => [r.action, r.actingAsClientId]);
}

describe("QA tour 3 : « Ouvrir » et « Quitter » depuis un autre onglet admin", () => {
  it("deux onglets /admin cliquent « Ouvrir » A et B en même temps : jamais d'erreur 500 ni /connexion ; audit cohérent", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { getAuthService } = await import("@/server/auth/next");
    state.headers = await f.login("admin");
    const results = await Promise.all([
      outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A }))),
      outcome(() => ouvrirEspace(formWith({ clientId: f.ids.B }))),
    ]);
    for (const r of results) expect(["→ /ecrans", "→ /admin?erreur=autre-onglet"]).toContain(r);
    const session = await getAuthService().getSession(state.headers);
    const rows = await audit();
    const opens = rows.filter(([a]) => a === "space.open").length;
    const closes = rows.filter(([a]) => a === "space.close").length;
    expect(opens - closes).toBe(1);
    expect(rows.at(-1)).toEqual(["space.open", session?.client?.id]);
  });

  it("onglet resté sur /admin pendant que l'autre est dans B : « Ouvrir A » remplace B (choix documenté), fermeture de B tracée", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    state.headers = await f.login("admin");
    expect(await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.B })))).toBe("→ /ecrans");
    expect(await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })))).toBe("→ /ecrans");
    expect(await audit()).toEqual([
      ["space.open", f.ids.B],
      ["space.close", f.ids.B],
      ["space.open", f.ids.A],
    ]);
  });

  it("l'autre onglet a fermé la session (déconnexion) : « Ouvrir » et « Quitter » renvoient vers /connexion, rien d'écrit", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { quitterEspace, seDeconnecter } = await import("./actions");
    state.headers = await f.login("admin");
    const cookie = state.headers;
    expect(await outcome(() => seDeconnecter())).toBe("→ /connexion");
    state.headers = cookie;
    const before = (await audit()).length;
    expect(await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })))).toBe("→ /connexion");
    expect(await outcome(() => quitterEspace(formWith({ espaceClientId: f.ids.A })))).toBe("→ /connexion");
    expect(await audit()).toHaveLength(before);
  });

  it("« Ouvrir » pendant qu'un autre onglet change d'espace : /ecrans ou /admin?erreur=autre-onglet (jamais /connexion ni 500), audit cohérent ; la page /admin affiche le message", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { getAuthService } = await import("@/server/auth/next");
    const { OtherTabError } = await import("@/server/auth");
    state.headers = await f.login("admin");
    const service = getAuthService();
    const real = service.openClientSpace.bind(service);
    // Pendant l'ouverture de A, un autre onglet ouvre B juste avant l'écriture.
    vi.spyOn(service, "openClientSpace").mockImplementationOnce(async (session, clientId) => {
      await real(session, f.ids.B);
      // Rejoue l'ouverture avec la session lue avant le changement : le service
      // décide lui-même (il ne doit jamais écrire chez le mauvais client).
      try {
        return await real(session, clientId);
      } catch (error) {
        expect(error).toBeInstanceOf(OtherTabError);
        throw error;
      }
    });
    const r = await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })));
    // Le service peut légitimement remplacer B par A (« Ouvrir » remplace) ou refuser ;
    // dans les deux cas : pas de /connexion, pas d'erreur 500, audit cohérent.
    expect(["→ /ecrans", "→ /admin?erreur=autre-onglet"]).toContain(r);
    const rows = await audit();
    expect(rows.filter(([a]) => a === "space.open").length - rows.filter(([a]) => a === "space.close").length).toBe(1);
    const { default: AdminPage } = await import("./admin/page");
    const { quitterEspace } = await import("./actions");
    const session = await service.getSession(state.headers);
    if (session?.client) await outcome(() => quitterEspace(formWith({ espaceClientId: session.client!.id })));
    const html = await outcome(() => AdminPage({ searchParams: Promise.resolve({ erreur: "autre-onglet" }) } as unknown as PageProps<"/admin">));
    expect(html).toContain("Vous avez changé d&#x27;espace dans un autre onglet");
    expect(html).toMatch(/role="alert"/);
  });

  it("« Quitter » d'un onglet périmé alors que l'autre a déjà quitté : /admin, aucune 2e fermeture", async () => {
    const { ouvrirEspace } = await import("./admin/actions");
    const { quitterEspace } = await import("./actions");
    state.headers = await f.login("admin");
    await outcome(() => ouvrirEspace(formWith({ clientId: f.ids.A })));
    expect(await outcome(() => quitterEspace(formWith({ espaceClientId: f.ids.A })))).toBe("→ /admin");
    expect(await outcome(() => quitterEspace(formWith({ espaceClientId: f.ids.A })))).toBe("→ /admin");
    expect((await audit()).filter(([a]) => a === "space.close")).toHaveLength(1);
  });
});

describe("QA tour 3 : avertissement au démarrage avec TRUSTED_PROXY_HOPS=0", () => {
  const SECRET = "q".repeat(16) + "r".repeat(16);
  async function start(env: Record<string, string>) {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    // T14c : base obligatoire en production (vérifiée aussi au démarrage).
    vi.stubEnv("DATABASE_URL", "postgres://tevee:motdepasse-factice@localhost:5432/tevee");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "");
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    await register(exit);
    return { warns: warn.mock.calls.map((c) => String(c[0])), errors: error.mock.calls.length, exit };
  }

  it.each([
    ["absent", {}],
    ["0", { TRUSTED_PROXY_HOPS: "0" }],
    ["« 0 » avec espaces", { TRUSTED_PROXY_HOPS: " 0 " }],
  ])("production, TRUSTED_PROXY_HOPS %s : démarre (pas d'arrêt) avec un avertissement clair", async (_label, env) => {
    vi.stubEnv("NODE_ENV", "production");
    const { warns, errors, exit } = await start(env);
    expect(exit).not.toHaveBeenCalled();
    expect(errors).toBe(0);
    expect(warns.join("\n")).toMatch(/TRUSTED_PROXY_HOPS=0/);
    expect(warns.join("\n")).toMatch(/TRUSTED_PROXY_HOPS=1/);
  });

  it("production, TRUSTED_PROXY_HOPS=1 : aucun avertissement ; dev avec 0 : aucun avertissement", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect((await start({ TRUSTED_PROXY_HOPS: "1" })).warns).toEqual([]);
    vi.restoreAllMocks();
    vi.stubEnv("NODE_ENV", "development");
    expect((await start({ TRUSTED_PROXY_HOPS: "0" })).warns).toEqual([]);
  });

  it("production avec une configuration invalide : arrêt, et pas d'avertissement trompeur en plus", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { warns, exit } = await start({ BETTER_AUTH_SECRET: "court" });
    expect(exit).toHaveBeenCalledWith(1);
    expect(warns).toEqual([]);
  });
});
