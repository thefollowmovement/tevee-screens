// T131 — nouveau mot de passe initial (T52) : les essais ratés du compte sont
// oubliés, la personne peut se connecter tout de suite. Seulement ceux de cet
// e-mail (clé « e-mail » et clés « e-mail + IP »), jamais les compteurs par IP
// ni ceux d'un autre e-mail ; rien n'est oublié si le changement est refusé.
// Connexions better-auth réelles, base PGlite jetable par test.
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clients, users } from "@/server/db/schema";
import { translateAdmin } from "@/i18n/admin";
import type { AccessContext } from "./index";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { LOGIN_LIMITS, LoginAttemptGuard, LoginRateLimiter, UNKNOWN_IP } from "./login-rate-limit";
import { createAuthService } from "./session";

let f: AuthFixture;
let admin: AccessContext;

beforeEach(async () => {
  f = await createAuthFixture();
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const WRONG = "mauvais-mot-de-passe";
const signIn = (email: string, password: string, ip: string) => f.service.signIn({ email, password, ip });
const reset = (ctx: AccessContext = admin, clientId: unknown = f.ids.A, userId: unknown = f.ids.userA) =>
  f.service.resetClientUserPassword(ctx, { clientId, userId });
async function fail(email: string, ip: string, times: number) {
  for (let i = 0; i < times; i++) expect(await signIn(email, WRONG, ip)).toMatchObject({ ok: false, reason: "invalid" });
}
const blocked = { ok: false, reason: "rate_limited" };

describe("T131 — le nouveau mot de passe marche tout de suite", () => {
  it("5 erreurs depuis la même IP, nouveau mot de passe : connexion immédiate depuis cette IP", async () => {
    const at = "198.51.100.7";
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    expect(await signIn(EMAILS.a, PASSWORDS.a, at)).toMatchObject(blocked);
    const { initialPassword } = await reset();
    expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject({ ok: true, userId: f.ids.userA });
  });

  it("20 erreurs depuis plusieurs IP (limite par e-mail), nouveau mot de passe : connexion immédiate", async () => {
    for (let i = 0; i < 4; i++) await fail(EMAILS.a, `198.51.100.${10 + i}`, 5);
    // Limite par e-mail atteinte : même une IP neuve est refusée.
    expect(await signIn(EMAILS.a, PASSWORDS.a, "198.51.100.99")).toMatchObject(blocked);
    const { initialPassword } = await reset();
    expect(await signIn(EMAILS.a, initialPassword, "198.51.100.10")).toMatchObject({ ok: true });
    // Les autres couples (e-mail, IP) sont oubliés aussi.
    for (let i = 1; i < 4; i++) {
      expect(f.limiter.byEmailAndIp.check(LoginRateLimiter.key(EMAILS.a, `198.51.100.${10 + i}`)).allowed).toBe(true);
    }
  });

  it("e-mail saisi en majuscules et avec des espaces à la connexion : bien oublié", async () => {
    const at = "198.51.100.20";
    await fail(`  ${EMAILS.a.toUpperCase()} `, at, 3);
    await fail(` Gerant@Comptoir.Example.com`, at, 2);
    expect(await signIn(EMAILS.a, PASSWORDS.a, at)).toMatchObject(blocked);
    const { initialPassword } = await reset();
    expect(await signIn(` ${EMAILS.a.toUpperCase()}  `, initialPassword, at)).toMatchObject({ ok: true });
  });

  it("IP inconnue (TRUSTED_PROXY_HOPS=0) : oublié de même", async () => {
    await fail(EMAILS.a, UNKNOWN_IP, LOGIN_LIMITS.perEmailAndIp);
    const { initialPassword } = await reset();
    expect(await signIn(EMAILS.a, initialPassword, UNKNOWN_IP)).toMatchObject({ ok: true });
  });
});

describe("T131 — ce qui n'est pas oublié", () => {
  it("un autre compte bloqué au même moment, depuis la même IP, reste bloqué", async () => {
    const at = "198.51.100.30";
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    await fail(EMAILS.b, at, LOGIN_LIMITS.perEmailAndIp);
    const { initialPassword } = await reset();
    expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject({ ok: true });
    expect(await signIn(EMAILS.b, PASSWORDS.b, at)).toMatchObject(blocked);
    expect(await signIn(EMAILS.b, PASSWORDS.b, "198.51.100.31")).toMatchObject({ ok: true });
  });

  it("une IP bloquée par 30 échecs sur d'autres e-mails reste bloquée, même pour ce compte", async () => {
    const at = "198.51.100.40";
    await fail(EMAILS.a, at, 2);
    // Échecs notés directement dans le limiteur (tentatives conclues), pour aller vite.
    for (let i = 0; i < LOGIN_LIMITS.perIp - 2; i++) {
      const attempt = f.limiter.acquire(`essai-${i}@ailleurs.example.com`, at);
      if (!attempt.allowed) throw new Error("tentative refusée trop tôt");
      attempt.finished();
    }
    expect(await signIn(EMAILS.b, PASSWORDS.b, at)).toMatchObject(blocked);
    const { initialPassword } = await reset();
    expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject(blocked);
    expect(f.limiter.byIp.check(at).allowed).toBe(false);
    // Depuis une autre IP, le compte n'est plus bloqué.
    expect(await signIn(EMAILS.a, initialPassword, "198.51.100.41")).toMatchObject({ ok: true });
  });

  it("le limiteur des mots de passe actuels (réglages, T67) n'est pas touché", async () => {
    const passwordLimiter = new LoginRateLimiter({ now: () => f.clock.now });
    const forget = vi.spyOn(passwordLimiter, "forget");
    const resetKey = vi.spyOn(passwordLimiter, "reset");
    const service = createAuthService({ db: f.handle.db, auth: f.auth, limiter: f.limiter, passwordLimiter });
    for (let i = 0; i < 3; i++) passwordLimiter.recordFailure(f.ids.userA);
    await service.resetClientUserPassword(admin, { clientId: f.ids.A, userId: f.ids.userA });
    expect(forget).not.toHaveBeenCalled();
    expect(resetKey).not.toHaveBeenCalled();
    expect(passwordLimiter.check(f.ids.userA).allowed).toBe(true);
    passwordLimiter.recordFailure(f.ids.userA);
    passwordLimiter.recordFailure(f.ids.userA);
    expect(passwordLimiter.check(f.ids.userA).allowed).toBe(false);
  });
});

describe("T131 — changement refusé : rien n'est oublié", () => {
  const at = "198.51.100.50";
  /** 5 erreurs, puis un état du limiteur à comparer après le refus. */
  async function blockA() {
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    return {
      pair: f.limiter.byEmailAndIp.check(LoginRateLimiter.key(EMAILS.a, at)),
      email: f.limiter.byEmail.check(EMAILS.a),
      ip: f.limiter.byIp.check(at),
    };
  }
  async function expectStillBlocked(before: Awaited<ReturnType<typeof blockA>>) {
    expect({
      pair: f.limiter.byEmailAndIp.check(LoginRateLimiter.key(EMAILS.a, at)),
      email: f.limiter.byEmail.check(EMAILS.a),
      ip: f.limiter.byIp.check(at),
    }).toEqual(before);
    expect(before.pair.allowed).toBe(false);
  }

  it("utilisateur désactivé", async () => {
    const before = await blockA();
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    await expect(reset()).rejects.toBeInstanceOf(ValidationError);
    await expectStillBlocked(before);
  });

  it("client désactivé", async () => {
    const before = await blockA();
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    await expect(reset()).rejects.toBeInstanceOf(ValidationError);
    await expectStillBlocked(before);
  });

  it("mauvais client : l'ancien mot de passe reste bloqué", async () => {
    const before = await blockA();
    await expect(reset(admin, f.ids.B, f.ids.userA)).rejects.toBeInstanceOf(NotFoundError);
    await expectStillBlocked(before);
    expect(await signIn(EMAILS.a, PASSWORDS.a, at)).toMatchObject(blocked);
  });

  it("admin dans l'espace d'un client, ou compte commerçant : refusé, rien n'est oublié", async () => {
    const before = await blockA();
    const refused: AccessContext[] = [
      { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.A },
      { userId: f.ids.userB, role: "client", clientId: f.ids.B },
    ];
    for (const ctx of refused) await expect(reset(ctx)).rejects.toBeInstanceOf(AccessDeniedError);
    await expectStillBlocked(before);
    expect(await signIn(EMAILS.a, PASSWORDS.a, at)).toMatchObject(blocked);
  });

  it("panne pendant la transaction (annulée) : rien n'est oublié, l'ancien mot de passe reste bloqué", async () => {
    const before = await blockA();
    const { db } = f.handle;
    await db.execute(sql.raw(`create function t131() returns trigger language plpgsql as $$ begin raise exception 'panne'; end $$`));
    await db.execute(sql.raw("create trigger t131 after insert on audit_log for each row execute function t131()"));
    const error = await reset().catch((e: unknown) => e);
    await db.execute(sql.raw("drop trigger t131 on audit_log"));
    expect(error).toBeInstanceOf(Error);
    await expectStillBlocked(before);
    expect(await signIn(EMAILS.a, PASSWORDS.a, at)).toMatchObject(blocked);
  });
});

describe("T131 — tentative en cours pendant le changement", () => {
  it("l'échec d'une tentative réservée avant l'oubli compte après : jamais plus de 5 essais", async () => {
    const at = "198.51.100.60";
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp - 1);
    // La 5e tentative attend dans better-auth pendant que l'équipe Tevee change le mot de passe.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const real = f.auth.api.signInEmail.bind(f.auth.api);
    const spy = vi.spyOn(f.auth.api, "signInEmail").mockImplementationOnce((async (...args: Parameters<typeof real>) => {
      await gate;
      return real(...args);
    }) as typeof real);
    const pending = signIn(EMAILS.a, WRONG, at);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
    const { initialPassword } = await reset();
    release();
    expect(await pending).toMatchObject({ ok: false, reason: "invalid" });
    // Après l'oubli : 1 échec (la tentative en cours) + 4 = la limite.
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp - 1);
    expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject(blocked);
    expect(await signIn(EMAILS.a, initialPassword, "198.51.100.61")).toMatchObject({ ok: true });
  });
});

describe("T131 — texte de l'encadré du nouveau mot de passe", () => {
  it("FR et EN : la personne peut se connecter tout de suite, plus d'attente de 15 minutes", () => {
    expect(translateAdmin("fr", "admin.newPassword.waitHint")).toBe(
      "Ses essais ratés sont oubliés\u00a0: elle peut se connecter tout de suite.",
    );
    expect(translateAdmin("en", "admin.newPassword.waitHint")).toBe(
      "Their failed attempts are cleared: they can sign in right away.",
    );
    for (const locale of ["fr", "en"] as const) expect(translateAdmin(locale, "admin.newPassword.waitHint")).not.toMatch(/15/);
  });
});

describe("T131 — LoginRateLimiter.pairKeysOf / forget et LoginAttemptGuard.forgetEmail", () => {
  // T180 : horloge neuve pour chaque test (aucun test ne dépend de l'ordre).
  let clock = { now: 1_000_000 };
  const now = () => clock.now;
  beforeEach(() => {
    clock = { now: 1_000_000 };
  });

  it("pairKeysOf : seulement les clés « e-mail|IP » de cet e-mail, préfixes piégés exclus", () => {
    const l = new LoginRateLimiter({ now, maxFailures: 99 });
    const keys = [
      "a@x.fr|1.2.3.4",
      "a@x.fr|2001:db8::1",
      `a@x.fr|${UNKNOWN_IP}`,
      "a@x.fr.evil|1.2.3.4",
      "ba@x.fr|1.2.3.4",
      "a@x.fr|y@z.fr|1.2.3.4", // e-mail saisi « a@x.fr|y@z.fr »
      "a@x.fr",
      "a@x.f|1.2.3.4",
      "1.2.3.4",
    ];
    for (const k of keys) l.recordFailure(k);
    expect(l.pairKeysOf("a@x.fr").sort()).toEqual(["a@x.fr|1.2.3.4", "a@x.fr|2001:db8::1", `a@x.fr|${UNKNOWN_IP}`].sort());
    expect(l.pairKeysOf("  A@X.FR ")).toHaveLength(3);
    expect(l.pairKeysOf("a@x.fr.evil")).toEqual(["a@x.fr.evil|1.2.3.4"]);
    expect(l.pairKeysOf("a@x.fr|y@z.fr")).toEqual(["a@x.fr|y@z.fr|1.2.3.4"]);
    expect(l.pairKeysOf("inconnu@x.fr")).toEqual([]);
  });

  it("forget : retire les échecs, garde ceux demandés (une fois chacun), sans effet sur une clé absente", () => {
    const l = new LoginRateLimiter({ now, maxFailures: 3 });
    const s1 = l.recordFailure("k")!;
    l.recordFailure("k");
    clock.now += 1;
    const s3 = l.recordFailure("k")!;
    expect(l.check("k").allowed).toBe(false);
    l.forget("k", [s3]);
    expect(l.check("k").allowed).toBe(true);
    l.recordFailure("k");
    l.recordFailure("k");
    expect(l.check("k").allowed).toBe(false);
    // Trois échecs au même instant, deux demandés : deux gardés, pas trois.
    l.forget("k", [s3, s3]);
    expect(l.check("k").allowed).toBe(true);
    l.recordFailure("k");
    expect(l.check("k").allowed).toBe(false);
    // Instant absent de la liste : rien n'est gardé.
    l.forget("k", [s1]);
    expect(l.size).toBe(0);
    l.recordFailure("k");
    l.forget("k");
    expect(l.size).toBe(0);
    expect(() => l.forget("absente", [s1])).not.toThrow();
  });

  function guard() {
    return new LoginAttemptGuard({ now });
  }
  function failMany(g: LoginAttemptGuard, email: string, ip: string, times: number) {
    for (let i = 0; i < times; i++) {
      const a = g.acquire(email, ip);
      if (!a.allowed) throw new Error(`refusé trop tôt : ${email} ${ip}`);
      a.finished();
    }
  }

  it("forgetEmail : e-mail et toutes ses IP oubliés ; IP, autres e-mails et préfixes piégés gardés", () => {
    const g = guard();
    failMany(g, "a@x.fr", "10.0.0.1", 5);
    failMany(g, "a@x.fr", "10.0.0.2", 5);
    failMany(g, "a@x.fr.evil", "10.0.0.1", 5);
    failMany(g, "ba@x.fr", "10.0.0.1", 5);
    failMany(g, "a@x.fr|y@z.fr", "10.0.0.3", 5);
    expect(g.acquire("a@x.fr", "10.0.0.1").allowed).toBe(false);
    g.forgetEmail(" A@x.FR ");
    expect(g.byEmail.check("a@x.fr").allowed).toBe(true);
    expect(g.byEmailAndIp.check("a@x.fr|10.0.0.1").allowed).toBe(true);
    expect(g.byEmailAndIp.check("a@x.fr|10.0.0.2").allowed).toBe(true);
    for (const [email, ip] of [
      ["a@x.fr.evil", "10.0.0.1"],
      ["ba@x.fr", "10.0.0.1"],
      ["a@x.fr|y@z.fr", "10.0.0.3"],
    ] as const) {
      expect(g.acquire(email, ip).allowed, email).toBe(false);
    }
    // Compteur par IP intact : 15 échecs notés sur 10.0.0.1.
    expect(g.byIp.check("10.0.0.1").allowed).toBe(true);
    failMany(g, "c@x.fr", "10.0.0.1", 5);
    failMany(g, "d@x.fr", "10.0.0.1", 5);
    failMany(g, "e@x.fr", "10.0.0.1", 4);
    const last = g.acquire("f@x.fr", "10.0.0.1");
    expect(last.allowed).toBe(true);
    expect(g.acquire("a@x.fr", "10.0.0.1")).toMatchObject({ allowed: false, reason: "limit" });
  });

  it("tentative réservée avant l'oubli : sa réservation reste ; puis échec ou réussite sans erreur", () => {
    const g = guard();
    failMany(g, "a@x.fr", "10.0.0.1", 4);
    const inFlight = g.acquire("a@x.fr", "10.0.0.1");
    if (!inFlight.allowed) throw new Error("refusé");
    g.forgetEmail("a@x.fr");
    // La tentative en cours compte encore : 4 de plus au maximum.
    failMany(g, "a@x.fr", "10.0.0.1", 4);
    expect(g.acquire("a@x.fr", "10.0.0.1").allowed).toBe(false);
    // Elle échoue (conclue) : rien ne plante, elle reste comptée.
    expect(() => inFlight.finished()).not.toThrow();
    expect(() => inFlight.finished()).not.toThrow();
    expect(g.acquire("a@x.fr", "10.0.0.1").allowed).toBe(false);
  });

  it("tentative réservée avant l'oubli qui réussit ensuite : annulée normalement", () => {
    const g = guard();
    failMany(g, "a@x.fr", "10.0.0.1", 3);
    failMany(g, "a@x.fr", "10.0.0.2", 3);
    const inFlight = g.acquire("a@x.fr", "10.0.0.2");
    if (!inFlight.allowed) throw new Error("refusé");
    g.forgetEmail("a@x.fr");
    expect(() => inFlight.succeeded()).not.toThrow();
    expect(() => inFlight.finished()).not.toThrow();
    expect(g.byEmail.size).toBe(0);
    expect(g.byEmailAndIp.size).toBe(0);
    expect(g.byIp.check("10.0.0.2").allowed).toBe(true);
    // Puis la limite complète de nouveau.
    failMany(g, "a@x.fr", "10.0.0.2", 5);
    expect(g.acquire("a@x.fr", "10.0.0.2").allowed).toBe(false);
  });

  it("tentative conclue avant l'oubli : oubliée comme les autres ; réservation jamais conclue, sortie de la fenêtre : rien ne reste", () => {
    const g = guard();
    failMany(g, "a@x.fr", "10.0.0.1", 5);
    g.forgetEmail("a@x.fr");
    expect(g.byEmailAndIp.size).toBe(0);
    expect(g.byEmail.size).toBe(0);
    // Réservation abandonnée (jamais conclue), puis 15 minutes passent.
    expect(g.acquire("a@x.fr", "10.0.0.1").allowed).toBe(true);
    clock.now += LOGIN_LIMITS.windowMs + 1;
    failMany(g, "b@x.fr", "10.0.0.9", 1);
    failMany(g, "a@x.fr", "10.0.0.1", 5);
    g.forgetEmail("a@x.fr");
    expect(g.byEmailAndIp.size).toBe(1); // b@x.fr seulement
    expect(g.byEmail.check("a@x.fr").allowed).toBe(true);
  });
});
