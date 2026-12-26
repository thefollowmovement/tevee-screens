// T04 tour 3 — limiteur résistant à l'inondation : une entrée bloquée n'est
// jamais oubliée, table pleine → refus, limite par IP, entrées invalides
// refusées sans toucher aux tables, coût constant par tentative.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { LOGIN_LIMITS, LoginAttemptGuard } from "./login-rate-limit";
import { createAuthService, LOGIN_ERROR, RATE_LIMIT_FULL_ERROR } from "./session";

const WINDOW = LOGIN_LIMITS.windowMs;

/** Adresse IP distincte pour chaque entier (jusqu'à 65 536). */
const ipOf = (i: number) => `10.${(i >> 8) & 255}.${i & 255}.1`;

describe("limite par IP, toutes adresses e-mail confondues", () => {
  function guard() {
    const clock = { now: 1_000_000 };
    return { clock, g: new LoginAttemptGuard({ now: () => clock.now }) };
  }

  it("30 échecs depuis une IP (e-mails tous différents) : la 31e tentative est refusée, une autre IP passe ; débloquée après 15 min", () => {
    const { g, clock } = guard();
    for (let i = 0; i < LOGIN_LIMITS.perIp; i++) expect(g.acquire(`inconnu-${i}@ex.fr`, "192.0.2.1").allowed).toBe(true);
    const refused = g.acquire("encore-un@ex.fr", "192.0.2.1");
    expect(refused).toMatchObject({ allowed: false, reason: "limit" });
    expect(!refused.allowed && refused.retryAfterMs).toBe(WINDOW);
    expect(g.acquire("encore-un@ex.fr", "192.0.2.2").allowed).toBe(true);
    clock.now += WINDOW;
    expect(g.acquire("encore-un@ex.fr", "192.0.2.1").allowed).toBe(true);
  });

  // T14c : la clé « inconnue » n'est plus limitée comme une IP (elle serait
  // commune à tous les visiteurs) ; les limites par e-mail restent.
  it("la clé « inconnue » (TRUSTED_PROXY_HOPS=0) n'a pas de limite par IP (T14c), seulement les limites par e-mail", () => {
    const { g } = guard();
    for (let i = 0; i < LOGIN_LIMITS.perIp; i++) expect(g.acquire(`inconnu-${i}@ex.fr`, "inconnue").allowed).toBe(true);
    expect(g.acquire("victime@ex.fr", "inconnue").allowed).toBe(true);
    expect(g.byIp.size).toBe(0);
    for (let k = 1; k < LOGIN_LIMITS.perEmailAndIp; k++) g.acquire("victime@ex.fr", "inconnue");
    expect(g.acquire("victime@ex.fr", "inconnue")).toMatchObject({ allowed: false, reason: "limit" });
  });

  it("une connexion réussie n'entame pas le budget de l'IP (sa réservation est annulée, les autres échecs restent)", () => {
    const { g } = guard();
    for (let i = 0; i < LOGIN_LIMITS.perIp - 1; i++) g.acquire(`inconnu-${i}@ex.fr`, "192.0.2.1");
    const ok = g.acquire("gerant@ex.fr", "192.0.2.1");
    expect(ok.allowed).toBe(true);
    if (ok.allowed) ok.succeeded();
    expect(g.acquire("autre@ex.fr", "192.0.2.1").allowed).toBe(true); // 30e échec
    expect(g.acquire("encore@ex.fr", "192.0.2.1").allowed).toBe(false);
  });
});

describe("table pleine : jamais d'oubli d'une entrée bloquée", () => {
  it("table remplie uniquement d'entrées bloquées : nouvelle tentative refusée (« full »), aucune entrée oubliée ; place libérée à l'expiration", () => {
    const clock = { now: 1_000_000 };
    const g = new LoginAttemptGuard({ now: () => clock.now, maxEntries: 100 });
    // 100 comptes bloqués, chacun depuis sa propre IP (5 échecs par couple).
    for (let v = 0; v < 100; v++) {
      for (let k = 0; k < 5; k++) expect(g.acquire(`victime-${v}@ex.fr`, ipOf(v)).allowed).toBe(true);
    }
    expect(g.byEmailAndIp.size).toBe(100);
    const refused = g.acquire("nouveau@ex.fr", ipOf(5_000));
    expect(refused).toMatchObject({ allowed: false, reason: "full" });
    // Rien n'a été noté pour la tentative refusée, rien n'a été oublié.
    expect([g.byEmailAndIp.size, g.byEmail.size, g.byIp.size]).toEqual([100, 100, 100]);
    for (let v = 0; v < 100; v++) {
      expect(g.byEmailAndIp.check(`victime-${v}@ex.fr|${ipOf(v)}`).allowed).toBe(false);
      expect(g.acquire(`victime-${v}@ex.fr`, ipOf(v))).toMatchObject({ allowed: false, reason: "limit" });
    }
    clock.now += WINDOW;
    expect(g.acquire("nouveau@ex.fr", ipOf(5_000)).allowed).toBe(true);
  });

  it("place vérifiée dans les trois tables avant d'écrire : un refus « full » ne laisse aucune trace partielle", () => {
    const clock = { now: 1_000_000 };
    const g = new LoginAttemptGuard({ now: () => clock.now, maxEntries: 3 });
    // Même e-mail sur 3 IP : byEmailAndIp et byIp pleins (3), byEmail à 1 entrée.
    for (let i = 0; i < 3; i++) g.acquire("a@ex.fr", ipOf(i));
    expect(g.acquire("b@ex.fr", ipOf(9))).toMatchObject({ allowed: false, reason: "full" });
    expect([g.byEmailAndIp.size, g.byEmail.size, g.byIp.size]).toEqual([3, 1, 3]);
    expect(g.byEmail.check("b@ex.fr").allowed).toBe(true);
  });
});

describe("coût d'une tentative : constant, que la table soit vide ou pleine", () => {
  const N = 3_000;

  /** Meilleur de 3 mesures (la machine de test est chargée). */
  function bestOf3(run: () => number): number {
    return Math.min(run(), run(), run());
  }

  /** Durée de N tentatives nouvelles (e-mail et IP jamais vus) après `prefill` tentatives. */
  function measure(prefill: number, expireBefore = false): number {
    const clock = { now: 1_000_000 };
    const g = new LoginAttemptGuard({ now: () => clock.now });
    for (let i = 0; i < prefill; i++) g.acquire(`rempli-${i}@ex.fr`, ipOf(i));
    if (expireBefore) clock.now += WINDOW;
    const start = performance.now();
    for (let i = 0; i < N; i++) g.acquire(`nouveau-${i}@ex.fr`, ipOf(20_000 + i));
    return performance.now() - start;
  }

  it("table pleine d'entrées valides (refus) ou expirées (retrait) : même ordre de grandeur que table vide", () => {
    const empty = bestOf3(() => measure(0));
    const fullValid = bestOf3(() => measure(LOGIN_LIMITS.maxEntries));
    const fullExpired = bestOf3(() => measure(LOGIN_LIMITS.maxEntries, true));
    // Avant le tour 3, le rapport « pleine / vide » était d'environ 2 000.
    expect(fullValid / Math.max(empty, 1)).toBeLessThan(10);
    expect(fullExpired / Math.max(empty, 1)).toBeLessThan(10);
  });

  it("table pleine : les nouvelles tentatives sont refusées sans rien oublier", () => {
    const g = new LoginAttemptGuard({ now: () => 1_000_000 });
    for (let i = 0; i < LOGIN_LIMITS.maxEntries; i++) g.acquire(`rempli-${i}@ex.fr`, ipOf(i));
    expect(g.byEmail.size).toBe(LOGIN_LIMITS.maxEntries);
    expect(g.acquire("nouveau@ex.fr", ipOf(30_000))).toMatchObject({ allowed: false, reason: "full" });
    expect(g.byEmail.size).toBe(LOGIN_LIMITS.maxEntries);
    expect(g.byEmail.check("rempli-0@ex.fr").allowed).toBe(true); // toujours présent (1 échec)
  });
});

describe("service de connexion (better-auth + PGlite)", () => {
  let f: AuthFixture;
  beforeEach(async () => {
    f = await createAuthFixture();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await f.close();
  });

  function guarded(maxEntries?: number) {
    const guard = new LoginAttemptGuard({ now: () => f.clock.now, maxEntries });
    return { guard, service: createAuthService({ db: f.handle.db, auth: f.auth, limiter: guard }) };
  }

  /** Bloque le compte A (20 échecs depuis 4 IP) et vérifie qu'il l'est. */
  async function blockAccountA(service: ReturnType<typeof guarded>["service"]) {
    for (let ip = 0; ip < 4; ip++) {
      for (let k = 0; k < 5; k++) {
        await service.signIn({ email: EMAILS.a, password: "mauvais-mot-de-passe", ip: `198.51.100.${ip}` });
      }
    }
    expect((await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.50" })).ok).toBe(false);
  }

  it.each([
    ["e-mail vide", "", "mot-de-passe"],
    ["e-mail sans @", "pas-un-email", "mot-de-passe"],
    ["e-mail fait d'espaces", "   ", "mot-de-passe"],
    ["mot de passe vide", "bidon@ex.fr", ""],
    ["e-mail non texte", 42, "mot-de-passe"],
    ["mot de passe non texte", "bidon@ex.fr", null],
  ])("%s : refus immédiat avec le message générique, ni limiteur ni better-auth", async (_label, email, password) => {
    const { guard, service } = guarded();
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    for (let i = 0; i < 40; i++) {
      expect(await service.signIn({ email, password, ip: "192.0.2.9" })).toEqual({
        ok: false,
        reason: "invalid",
        message: LOGIN_ERROR,
      });
    }
    expect(spy).not.toHaveBeenCalled();
    expect([guard.byEmailAndIp.size, guard.byEmail.size, guard.byIp.size]).toEqual([0, 0, 0]);
  });

  it("inondation par e-mails inventés (mot de passe vide) puis bon mot de passe sur un compte bloqué : refusé", async () => {
    const { guard, service } = guarded();
    await blockAccountA(service);
    for (let i = 0; i < 10_001; i++) {
      await service.signIn({ email: `bidon-${i}@ex.fr`, password: "", ip: "198.51.100.9" });
    }
    expect(guard.byEmail.size).toBe(1);
    const after = await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.51" });
    expect(after).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(await f.handle.db.select().from(sessions)).toHaveLength(0);
  }, 120_000);

  // T14c : IP connue (l'adresse « inconnue » n'a plus de limite par IP).
  it("inondation depuis une seule IP (mot de passe non vide) : arrêtée par la limite par IP, au plus 30 mots de passe vérifiés", async () => {
    const { service } = guarded();
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    const out = [];
    for (let i = 0; i < 60; i++) {
      out.push(await service.signIn({ email: `bidon-${i}@ex.fr`, password: "nimporte-quoi", ip: "192.0.2.77" }));
    }
    expect(spy.mock.calls.length).toBe(LOGIN_LIMITS.perIp);
    expect(out.slice(LOGIN_LIMITS.perIp).every((r) => !r.ok && r.reason === "rate_limited")).toBe(true);
  }, 120_000);

  it("inondation depuis beaucoup d'IP jusqu'à remplir la table : le compte bloqué reste bloqué, les nouveaux venus reçoivent « réessayez plus tard »", async () => {
    const { guard, service } = guarded(12);
    await blockAccountA(service);
    // 4 entrées par table sont déjà prises par l'attaque sur A (byEmail : 1).
    const out = [];
    for (let i = 0; i < 20; i++) {
      out.push(await service.signIn({ email: `bidon-${i}@ex.fr`, password: "nimporte-quoi", ip: ipOf(i) }));
    }
    expect(out.filter((r) => !r.ok && r.reason === "invalid")).toHaveLength(8);
    expect(out.slice(8).every((r) => !r.ok && r.message === RATE_LIMIT_FULL_ERROR)).toBe(true);
    expect(guard.byEmailAndIp.size).toBe(12);
    // Bon mot de passe de A depuis une nouvelle IP : toujours refusé.
    expect(await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.77" })).toMatchObject({
      ok: false,
      reason: "rate_limited",
    });
    // Un autre gérant, nouveau venu : refusé (dernier recours) plutôt que d'oublier A.
    expect(await service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: "198.51.100.78" })).toEqual({
      ok: false,
      reason: "rate_limited",
      message: RATE_LIMIT_FULL_ERROR,
    });
    expect(await f.handle.db.select().from(sessions)).toHaveLength(0);
    // 15 minutes plus tard, tout est expiré : B se connecte, A aussi.
    f.clock.now += WINDOW;
    expect((await service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: "198.51.100.78" })).ok).toBe(true);
    expect((await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.77" })).ok).toBe(true);
  }, 120_000);
});
