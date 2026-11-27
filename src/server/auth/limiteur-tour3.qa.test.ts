// T04 tour 3 — tests QA du limiteur durci : inondations, table pleine
// (entrées valides ou bloquées), expiration, coût, limite par IP, variantes
// d'e-mail, avertissement de démarrage.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { authConfigWarnings } from "./config";
import { LOGIN_LIMITS, LoginAttemptGuard } from "./login-rate-limit";
import { createAuthService, LOGIN_ERROR, RATE_LIMIT_FULL_ERROR } from "./session";

let f: AuthFixture;
beforeEach(async () => {
  f = await createAuthFixture();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const WINDOW = LOGIN_LIMITS.windowMs;
const WRONG = "mauvais-mot-de-passe";

function guarded(maxEntries?: number) {
  const guard = new LoginAttemptGuard({ now: () => f.clock.now, maxEntries });
  return { guard, service: createAuthService({ db: f.handle.db, auth: f.auth, limiter: guard }) };
}

/** Remplit la table « par e-mail » avec des tentatives venues de beaucoup d'IP (30 par IP au plus). */
function floodFromManyIps(guard: LoginAttemptGuard, count: number, prefix = "bidon") {
  let accepted = 0;
  for (let i = 0; i < count; i++) {
    const ip = `10.${Math.floor(i / 30 / 250)}.${Math.floor(i / 30) % 250}.1`;
    if (guard.acquire(`${prefix}-${i}@ex.fr`, ip).allowed) accepted++;
  }
  return accepted;
}

describe("QA tour 3 : inondations", () => {
  it("mot de passe vide, e-mail sans @ ou vide : aucun effet sur le limiteur ni sur better-auth", async () => {
    const { service, guard } = guarded();
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    for (let i = 0; i < 2_000; i++) {
      await service.signIn({ email: `bidon-${i}@ex.fr`, password: "", ip: "198.51.100.1" });
      await service.signIn({ email: `bidon-${i}.ex.fr`, password: WRONG, ip: "198.51.100.1" });
      await service.signIn({ email: "   ", password: WRONG, ip: "198.51.100.1" });
    }
    expect(spy).not.toHaveBeenCalled();
    expect([guard.byEmail.size, guard.byEmailAndIp.size, guard.byIp.size]).toEqual([0, 0, 0]);
    // Le vrai utilisateur depuis la même IP passe toujours.
    expect((await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.1" })).ok).toBe(true);
  });

  it("« @ » seul ou « a@ » : traités comme un e-mail (comptés), message générique", async () => {
    const { service, guard } = guarded();
    for (const email of ["@", "a@", "@b"]) {
      expect(await service.signIn({ email, password: WRONG, ip: "198.51.100.2" })).toEqual({
        ok: false,
        reason: "invalid",
        message: LOGIN_ERROR,
      });
    }
    expect(guard.byIp.size).toBe(1);
  });

  it("mot de passe non vide depuis une IP : au plus 30 mots de passe vérifiés, puis refus pour cette IP seulement", async () => {
    const { service } = guarded();
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    const out = [];
    for (let i = 0; i < 40; i++) out.push(await service.signIn({ email: `x${i}@ex.fr`, password: WRONG, ip: "198.51.100.3" }));
    expect(spy).toHaveBeenCalledTimes(30);
    expect(out.slice(30).every((r) => !r.ok && r.reason === "rate_limited")).toBe(true);
    expect((await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.4" })).ok).toBe(true);
  });

  it("depuis beaucoup d'IP jusqu'à remplir la table : le compte bloqué RESTE bloqué ; nouveaux venus : « réessayez plus tard »", async () => {
    const { service, guard } = guarded();
    for (let ip = 0; ip < 4; ip++) {
      for (let k = 0; k < 5; k++) await service.signIn({ email: EMAILS.a, password: WRONG, ip: `198.51.100.${10 + ip}` });
    }
    floodFromManyIps(guard, 12_000);
    expect(guard.byEmail.size).toBeLessThanOrEqual(LOGIN_LIMITS.maxEntries);
    expect(await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.99" })).toMatchObject({
      ok: false,
      reason: "rate_limited",
    });
    expect(await service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: "198.51.100.98" })).toEqual({
      ok: false,
      reason: "rate_limited",
      message: RATE_LIMIT_FULL_ERROR,
    });
    expect(await f.handle.db.select().from(sessions)).toHaveLength(0);
  });
});

describe("QA tour 3 : variantes d'un même e-mail (pas de compteur neuf vers le même compte)", () => {
  it.each([
    ["pleine chasse", "ｇｅｒａｎｔ@comptoir.example.com"],
    ["point final", `${EMAILS.a}.`],
    ["espace sans chasse", `gerant​@comptoir.example.com`],
    ["espace sans chasse en fin", `${EMAILS.a}​`],
    ["NBSP au milieu", `gerant @comptoir.example.com`],
    ["guillemets", `"gerant"@comptoir.example.com`],
    ["sous-adresse", "gerant+x@comptoir.example.com"],
    ["I turc", "GERANT@COMPTOİR.EXAMPLE.COM"],
  ])("compte bloqué, variante « %s » + bon mot de passe : jamais de connexion", async (_label, variant) => {
    const { service } = guarded();
    for (let ip = 0; ip < 4; ip++) {
      for (let k = 0; k < 5; k++) await service.signIn({ email: EMAILS.a, password: WRONG, ip: `198.51.100.${20 + ip}` });
    }
    const r = await service.signIn({ email: variant, password: PASSWORDS.a, ip: "198.51.100.30" });
    expect(r.ok).toBe(false);
    expect(await f.handle.db.select().from(sessions)).toHaveLength(0);
  });
});

describe("QA tour 3 : limite de 30 par IP", () => {
  it("29 échecs, une connexion réussie au milieu, puis 1 seul échec possible ; ensuite même le bon mot de passe est refusé pour cette IP", async () => {
    const { service } = guarded();
    const ip = "198.51.100.40";
    for (let i = 0; i < 29; i++) {
      expect((await service.signIn({ email: `y${i}@ex.fr`, password: WRONG, ip })).ok).toBe(false);
    }
    expect((await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip })).ok).toBe(true);
    expect(await service.signIn({ email: "z@ex.fr", password: WRONG, ip })).toMatchObject({ reason: "invalid" });
    expect(await service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip })).toMatchObject({ reason: "rate_limited" });
    // 15 minutes après le 1er échec : la fenêtre glisse, l'IP retrouve des essais.
    f.clock.now += WINDOW;
    expect((await service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip })).ok).toBe(true);
  });

  it("des connexions réussies à répétition depuis une IP (bureau partagé) ne la bloquent jamais", async () => {
    const { service } = guarded();
    for (let i = 0; i < 40; i++) {
      expect((await service.signIn({ email: i % 2 ? EMAILS.a : EMAILS.b, password: i % 2 ? PASSWORDS.a : PASSWORDS.b, ip: "198.51.100.41" })).ok).toBe(true);
    }
  });

  // T14c : limite levée — la clé « inconnue » n'a plus de compteur par IP
  // commun à tout le monde. L'avertissement de démarrage reste.
  it("TRUSTED_PROXY_HOPS=0 (clé « inconnue ») : 30 échecs de n'importe qui ne bloquent plus les autres connexions (T14c)", async () => {
    const { service } = guarded();
    for (let i = 0; i < 30; i++) await service.signIn({ email: `w${i}@ex.fr`, password: WRONG, ip: "inconnue" });
    expect(await service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: "inconnue" })).toMatchObject({
      ok: true,
    });
    expect(authConfigWarnings({ NODE_ENV: "production" }).join(" ")).toMatch(/TRUSTED_PROXY_HOPS=0/);
  });
});

describe("QA tour 3 : table pleine, entrées bloquées, expiration", () => {
  it("table remplie d'entrées BLOQUÉES : elles le restent ; nouvelles clés refusées ; 15 min après, place libérée et tout redevient normal", () => {
    const max = 600;
    const guard = new LoginAttemptGuard({ now: () => f.clock.now, maxEntries: max, perIp: 1_000_000 });
    // 600 couples (e-mail, IP) bloqués (5 échecs chacun).
    for (let i = 0; i < max; i++) for (let k = 0; k < 5; k++) guard.acquire(`bloque-${i}@ex.fr`, `10.1.${i % 250}.${Math.floor(i / 250)}`);
    expect(guard.byEmailAndIp.size).toBe(max);
    for (let i = 0; i < max; i += 50) {
      expect(guard.acquire(`bloque-${i}@ex.fr`, `10.1.${i % 250}.${Math.floor(i / 250)}`).allowed).toBe(false);
    }
    expect(guard.acquire("neuf@ex.fr", "10.2.0.1")).toMatchObject({ allowed: false, reason: "full" });
    f.clock.now += WINDOW + 1;
    expect(guard.acquire("neuf@ex.fr", "10.2.0.1").allowed).toBe(true);
    expect(guard.byEmailAndIp.size).toBeLessThanOrEqual(2);
    expect(guard.acquire("bloque-0@ex.fr", "10.1.0.0").allowed).toBe(true);
  });

  it("expiration progressive : seules les entrées expirées laissent leur place", () => {
    const guard = new LoginAttemptGuard({ now: () => f.clock.now, maxEntries: 100, perIp: 1_000_000 });
    for (let i = 0; i < 50; i++) guard.acquire(`vieux-${i}@ex.fr`, "10.3.0.1");
    f.clock.now += WINDOW / 2;
    for (let i = 0; i < 50; i++) guard.acquire(`recent-${i}@ex.fr`, "10.3.0.1");
    expect(guard.acquire("plein@ex.fr", "10.3.0.1")).toMatchObject({ allowed: false, reason: "full" });
    f.clock.now += WINDOW / 2 + 1; // les « vieux » expirent, pas les « récents »
    for (let i = 0; i < 50; i++) expect(guard.acquire(`apres-${i}@ex.fr`, "10.3.0.1").allowed).toBe(true);
    expect(guard.acquire("encore@ex.fr", "10.3.0.1")).toMatchObject({ allowed: false, reason: "full" });
  });

  it("coût : 1 000 tentatives table pleine (refusées) ou table pleine d'expirées (retraits) ≈ table vide (rapport < 10)", () => {
    const time = (setup: (g: LoginAttemptGuard) => void) => {
      const g = new LoginAttemptGuard({ now: () => f.clock.now, perIp: 1_000_000 });
      setup(g);
      const start = performance.now();
      for (let i = 0; i < 1_000; i++) g.acquire(`mesure-${i}@ex.fr`, `10.4.${i % 250}.1`);
      return performance.now() - start;
    };
    const fill = (g: LoginAttemptGuard) => {
      for (let i = 0; i < LOGIN_LIMITS.maxEntries; i++) g.acquire(`r-${i}@ex.fr`, `10.5.${i % 250}.${Math.floor(i / 250)}`);
    };
    const empty = time(() => undefined);
    const full = time(fill);
    const startClock = f.clock.now;
    const expired = time((g) => {
      fill(g);
      f.clock.now = startClock + WINDOW + 1;
    });
    f.clock.now = startClock;
    expect(full / Math.max(empty, 1)).toBeLessThan(10);
    expect(expired / Math.max(empty, 1)).toBeLessThan(10);
  });
});
