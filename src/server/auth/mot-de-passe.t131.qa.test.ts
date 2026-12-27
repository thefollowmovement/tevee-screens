// QA T131 — nouveau mot de passe initial : les essais ratés du compte sont
// oubliés. Cas limites : tentatives simultanées avant / pendant / après
// l'oubli (jamais plus que la limite), table du limiteur pleine, e-mails qui
// se ressemblent, réinitialisations répétées, autre utilisateur du même
// client, autre client, liste des tentatives en cours qui ne grossit pas
// (erreurs à chaque étape de la connexion), sessions d'avant fermées.
// Connexions better-auth réelles, base PGlite jetable par test. Aucun
// caractère invisible brut : ils sont écrits en échappements (\u00a0…).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessions, users } from "@/server/db/schema";
import type { AccessContext } from "./index";
import { breakQueries, createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError, NotFoundError } from "./errors";
import { LOGIN_LIMITS, LoginAttemptGuard, LoginRateLimiter } from "./login-rate-limit";
import { hashPassword, storePasswordHash } from "./passwords";
import { createAuthService } from "./session";

const COLLEGUE = { email: "collegue@comptoir.example.com", password: "collegue-mot-de-passe" };
const WRONG = "mauvais-mot-de-passe";
const blocked = { ok: false, reason: "rate_limited" };
const invalid = { ok: false, reason: "invalid" };

let f: AuthFixture;
let admin: AccessContext;
let collegue: string;

beforeEach(async () => {
  f = await createAuthFixture();
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
  const [row] = await f.handle.db
    .insert(users)
    .values({ email: COLLEGUE.email, name: "Collègue", role: "client", clientId: f.ids.A })
    .returning();
  collegue = row!.id;
  await storePasswordHash(f.handle.db, collegue, await hashPassword(f.auth, COLLEGUE.password));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const signIn = (email: string, password: string, ip: string) => f.service.signIn({ email, password, ip });
const reset = (userId: string = f.ids.userA, clientId: string = f.ids.A, ctx: AccessContext = admin) =>
  f.service.resetClientUserPassword(ctx, { clientId, userId });
async function fail(email: string, ip: string, times: number) {
  for (let i = 0; i < times; i++) expect(await signIn(email, WRONG, ip)).toMatchObject(invalid);
}
/** Clés du limiteur liées à cet e-mail (clé « e-mail » comprise si présente). */
function countersOf(email: string) {
  const key = email.trim().toLowerCase();
  return {
    email: f.limiter.byEmail.check(key).allowed,
    pairs: f.limiter.byEmailAndIp.pairKeysOf(key).length,
  };
}

/**
 * Retient les connexions dans better-auth jusqu'à `release()` : les
 * tentatives sont réservées (limiteur) mais pas conclues.
 */
function holdSignIns() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const real = f.auth.api.signInEmail.bind(f.auth.api);
  const spy = vi.spyOn(f.auth.api, "signInEmail").mockImplementation((async (...args: Parameters<typeof real>) => {
    await gate;
    return real(...args);
  }) as typeof real);
  return {
    release,
    waitCalls: (n: number) => vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(n)),
    restore: () => spy.mockRestore(),
  };
}

/**
 * Liste des tentatives en cours du limiteur (champ privé) : retrouvée en
 * observant `Set.prototype.add` pendant `work`. Si la garde ne range plus ses
 * réservations dans un `Set`, ce test le dit au lieu de passer en silence.
 */
async function captureInFlight<T>(work: () => Promise<T> | T): Promise<{ result: T; sets: Set<Set<unknown>> }> {
  const sets = new Set<Set<unknown>>();
  const original = Set.prototype.add;
  Set.prototype.add = function (this: Set<unknown>, value: unknown) {
    if (value && typeof value === "object" && "pairKey" in value && "emailKey" in value) sets.add(this);
    return original.call(this, value);
  } as typeof original;
  try {
    return { result: await work(), sets };
  } finally {
    Set.prototype.add = original;
  }
}

describe("QA T131 — tentatives simultanées autour de l'oubli : jamais plus que la limite", () => {
  it("AVANT : 5 tentatives réservées, pas conclues, au moment du changement ; elles comptent encore après", async () => {
    const at = "198.51.100.1";
    const hold = holdSignIns();
    const pending = Array.from({ length: LOGIN_LIMITS.perEmailAndIp }, () => signIn(EMAILS.a, WRONG, at));
    await hold.waitCalls(LOGIN_LIMITS.perEmailAndIp);
    // La 6e est refusée tout de suite (réservations pleines).
    expect(await signIn(EMAILS.a, WRONG, at)).toMatchObject(blocked);
    const { initialPassword } = await reset();
    // Pendant qu'elles sont encore en cours : une 6e tentative depuis cette IP reste refusée.
    const probe = signIn(EMAILS.a, WRONG, at);
    hold.release();
    expect(await probe).toMatchObject(blocked);
    for (const p of pending) expect(await p).toMatchObject(invalid);
    hold.restore();
    // 5 échecs « d'après l'oubli » : bloqué depuis cette IP, libre ailleurs.
    expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject(blocked);
    expect(await signIn(EMAILS.a, initialPassword, "198.51.100.2")).toMatchObject({ ok: true, userId: f.ids.userA });
  });

  it("PENDANT : 4 échecs, puis 6 tentatives et le changement lancés ensemble : 5 essais au plus après l'oubli", async () => {
    const at = "198.51.100.3";
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp - 1);
    const hold = holdSignIns();
    const attempts = Array.from({ length: 6 }, () => signIn(EMAILS.a, WRONG, at));
    const changing = reset();
    await hold.waitCalls(1);
    const { initialPassword } = await changing;
    hold.release();
    const results = await Promise.all(attempts);
    hold.restore();
    expect(results.filter((r) => !r.ok && r.reason === "invalid")).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "rate_limited")).toHaveLength(5);
    // La tentative en cours a compté une fois : encore 4, pas 5.
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp - 1);
    expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject(blocked);
  });

  it("APRÈS : changement, puis 10 tentatives simultanées : exactement 5 essayées, 5 refusées", async () => {
    const at = "198.51.100.4";
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    const { initialPassword } = await reset();
    const results = await Promise.all(Array.from({ length: 10 }, () => signIn(EMAILS.a, WRONG, at)));
    expect(results.filter((r) => !r.ok && r.reason === "invalid")).toHaveLength(5);
    expect(results.filter((r) => !r.ok && r.reason === "rate_limited")).toHaveLength(5);
    expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject(blocked);
  });

  it("limite par e-mail : 20 tentatives en cours sur 4 IP au moment de l'oubli, une IP neuve reste refusée", () => {
    const clock = { now: 5_000_000 };
    const g = new LoginAttemptGuard({ now: () => clock.now });
    const inFlight: Array<{ finished: () => void }> = [];
    for (let i = 0; i < LOGIN_LIMITS.perEmail; i++) {
      clock.now += 1;
      const a = g.acquire("a@x.fr", `10.0.1.${i % 4}`);
      if (!a.allowed) throw new Error(`refusé trop tôt (${i})`);
      inFlight.push(a);
    }
    g.forgetEmail("a@x.fr");
    expect(g.acquire("a@x.fr", "10.0.1.200")).toMatchObject({ allowed: false, reason: "limit" });
    for (const a of inFlight) expect(() => a.finished()).not.toThrow();
    expect(g.acquire("a@x.fr", "10.0.1.200")).toMatchObject({ allowed: false, reason: "limit" });
    // Une moitié conclue avant un 2e oubli : seules les 10 encore en cours restent.
    const g2 = new LoginAttemptGuard({ now: () => clock.now });
    const half: Array<{ finished: () => void }> = [];
    for (let i = 0; i < LOGIN_LIMITS.perEmail; i++) {
      const a = g2.acquire("a@x.fr", `10.0.2.${i % 4}`);
      if (!a.allowed) throw new Error("refusé trop tôt");
      if (i % 2 === 0) a.finished();
      else half.push(a);
    }
    g2.forgetEmail("a@x.fr");
    for (let i = 0; i < LOGIN_LIMITS.perEmail / 2; i++) {
      const a = g2.acquire("a@x.fr", `10.0.3.${i}`);
      expect(a.allowed, `essai ${i}`).toBe(true);
      if (a.allowed) a.finished();
    }
    expect(g2.acquire("a@x.fr", "10.0.3.250")).toMatchObject({ allowed: false, reason: "limit" });
  });
});

describe("QA T131 — table du limiteur pleine", () => {
  it("l'oubli libère les entrées de cet e-mail, jamais celles des IP ni d'un autre e-mail ; tentative en cours gardée", () => {
    const clock = { now: 9_000_000 };
    const g = new LoginAttemptGuard({ now: () => clock.now, maxEntries: 2 });
    const a = g.acquire("a@x.fr", "10.0.0.1");
    const b = g.acquire("b@x.fr", "10.0.0.2");
    if (!a.allowed || !b.allowed) throw new Error("refusé trop tôt");
    a.finished();
    b.finished();
    expect(g.acquire("c@x.fr", "10.0.0.3")).toMatchObject({ allowed: false, reason: "full" });
    expect(() => g.forgetEmail("a@x.fr")).not.toThrow();
    expect(g.byEmail.size).toBe(1);
    expect(g.byEmailAndIp.size).toBe(1);
    expect(g.byIp.size).toBe(2);
    // Table des IP toujours pleine : une IP neuve reste refusée…
    expect(g.acquire("c@x.fr", "10.0.0.3")).toMatchObject({ allowed: false, reason: "full" });
    // …une IP déjà connue passe (place libérée dans les tables e-mail).
    const c = g.acquire("c@x.fr", "10.0.0.1");
    expect(c.allowed).toBe(true);
    if (c.allowed) c.finished();
    // b n'a rien perdu.
    expect(g.byEmail.check("b@x.fr")).toEqual({ allowed: true });
    expect(g.byEmailAndIp.pairKeysOf("b@x.fr")).toEqual(["b@x.fr|10.0.0.2"]);
  });

  it("table pleine avec une tentative en cours : l'oubli la garde, rien ne plante, la table reste pleine", () => {
    const g = new LoginAttemptGuard({ now: () => 1_000, maxEntries: 2 });
    const a = g.acquire("a@x.fr", "10.0.0.1");
    const b = g.acquire("b@x.fr", "10.0.0.2");
    if (!a.allowed || !b.allowed) throw new Error("refusé trop tôt");
    b.finished();
    g.forgetEmail("a@x.fr");
    expect(g.byEmailAndIp.size).toBe(2);
    expect(g.acquire("c@x.fr", "10.0.0.1")).toMatchObject({ allowed: false, reason: "full" });
    expect(() => a.finished()).not.toThrow();
    g.forgetEmail("a@x.fr");
    expect(g.byEmailAndIp.size).toBe(1);
    expect(() => g.forgetEmail("")).not.toThrow();
    expect(() => g.forgetEmail("   ")).not.toThrow();
  });

  it("par la vraie connexion : table pleine, le nouveau mot de passe passe après l'oubli", async () => {
    const tiny = new LoginAttemptGuard({ now: () => f.clock.now, maxEntries: 2 });
    const service = createAuthService({ db: f.handle.db, auth: f.auth, limiter: tiny });
    const at = "198.51.100.5";
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp; i++) {
      expect(await service.signIn({ email: EMAILS.a, password: WRONG, ip: at })).toMatchObject(invalid);
    }
    expect(await service.signIn({ email: EMAILS.b, password: WRONG, ip: at })).toMatchObject(invalid);
    // Deux e-mails : table pleine pour un troisième.
    expect(await service.signIn({ email: COLLEGUE.email, password: COLLEGUE.password, ip: at })).toMatchObject(blocked);
    const { initialPassword } = await service.resetClientUserPassword(admin, { clientId: f.ids.A, userId: f.ids.userA });
    expect(await service.signIn({ email: EMAILS.a, password: initialPassword, ip: at })).toMatchObject({ ok: true });
    expect(await service.signIn({ email: COLLEGUE.email, password: COLLEGUE.password, ip: at })).toMatchObject({ ok: true });
  });
});

describe("QA T131 — e-mails qui se ressemblent", () => {
  const at = "198.51.100.10";
  const lookalikes = [
    `${EMAILS.a}.evil`,
    `x${EMAILS.a}`,
    EMAILS.a.slice(0, -1),
    `${EMAILS.a}|${at}`,
    `${EMAILS.a}|x@y.fr`,
    "g\u00e9rant@comptoir.example.com",
    `${EMAILS.a}\u200b`,
    `${EMAILS.a.replace("@", "@\u00ad")}`,
  ];

  it("les essais de faux e-mails proches ne sont pas oubliés ; celui du compte, si", async () => {
    // Une IP par faux e-mail : la limite par IP (30) n'intervient pas.
    const ipOf = (i: number) => `198.51.100.${110 + i}`;
    for (const [i, email] of lookalikes.entries()) {
      await fail(email, ipOf(i), LOGIN_LIMITS.perEmailAndIp);
      await fail(email, at, 1);
    }
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    const { initialPassword } = await reset();
    expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject({ ok: true });
    for (const [i, email] of lookalikes.entries()) {
      const what = JSON.stringify(email);
      expect(f.limiter.byEmailAndIp.check(LoginRateLimiter.key(email, ipOf(i))).allowed, what).toBe(false);
      expect(f.limiter.byEmailAndIp.pairKeysOf(email).length, what).toBe(2);
      expect(await signIn(email, WRONG, ipOf(i)), what).toMatchObject(blocked);
    }
  });

  it("majuscules et espaces (y compris insécables, tabulation) à la saisie : oubliés avec le compte", async () => {
    const typed = [
      EMAILS.a.toUpperCase(),
      `\u00a0${EMAILS.a}\t`,
      ` \u3000Gerant@Comptoir.EXAMPLE.com\ufeff `,
      `\n${EMAILS.a}\r\n`,
    ];
    // 4 × 4 + 1 = 17 échecs : sous la limite par e-mail (20).
    for (const [i, email] of typed.entries()) await fail(email, `198.51.100.${20 + i}`, LOGIN_LIMITS.perEmailAndIp - 1);
    await fail(EMAILS.a, "198.51.100.30", 1);
    expect(countersOf(EMAILS.a).pairs).toBe(typed.length + 1);
    const { initialPassword } = await reset();
    expect(countersOf(EMAILS.a)).toEqual({ email: true, pairs: 0 });
    for (const [i, email] of typed.entries()) {
      expect(await signIn(email, initialPassword, `198.51.100.${20 + i}`), JSON.stringify(email)).toMatchObject({ ok: true });
    }
  });

  it("e-mail du compte en Unicode (é) : essais saisis en majuscules oubliés ; la forme décomposée reste à part", async () => {
    const unicode = "g\u00e9rant@comptoir.example.com";
    const decomposed = "ge\u0301rant@comptoir.example.com";
    await f.handle.db.update(users).set({ email: unicode }).where(eq(users.id, f.ids.userA));
    await fail(unicode.toUpperCase(), at, LOGIN_LIMITS.perEmailAndIp);
    await fail(decomposed, at, LOGIN_LIMITS.perEmailAndIp);
    expect(f.limiter.byEmailAndIp.check(LoginRateLimiter.key(unicode, at)).allowed).toBe(false);
    const { user } = await reset();
    expect(user.email).toBe(unicode);
    // Limiteur seulement : better-auth refuse lui-même ces e-mails à la connexion (hors T131).
    expect(countersOf(unicode)).toEqual({ email: true, pairs: 0 });
    expect(f.limiter.byEmailAndIp.check(LoginRateLimiter.key(decomposed, at)).allowed).toBe(false);
  });

  it("e-mail enregistré avec des majuscules (ancienne donnée) : ses essais en minuscules sont oubliés", async () => {
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    await f.handle.db.update(users).set({ email: "Gerant@Comptoir.Example.com" }).where(eq(users.id, f.ids.userA));
    await reset();
    expect(countersOf(EMAILS.a)).toEqual({ email: true, pairs: 0 });
    // Clé « e-mail » retirée elle aussi (seul cet e-mail a essayé).
    expect(f.limiter.byEmail.size).toBe(0);
  });
});

describe("QA T131 — réinitialisations répétées, autres comptes, autres clients", () => {
  it("plusieurs réinitialisations de suite : à chaque fois le dernier mot de passe marche tout de suite", async () => {
    const at = "198.51.100.40";
    let previous = PASSWORDS.a as string;
    for (let round = 0; round < 3; round++) {
      await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
      expect(await signIn(EMAILS.a, previous, at)).toMatchObject(blocked);
      const { initialPassword } = await reset();
      expect(await signIn(EMAILS.a, previous, at)).toMatchObject(invalid);
      expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject({ ok: true });
      previous = initialPassword;
    }
    // Deux réinitialisations sans essai entre elles : aucune erreur.
    await reset();
    const { initialPassword } = await reset();
    expect(await signIn(EMAILS.a, initialPassword, at)).toMatchObject({ ok: true });
  });

  it("deux réinitialisations simultanées : le mot de passe retenu marche aussitôt, malgré 5 erreurs avant", async () => {
    const at = "198.51.100.41";
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    const [one, two] = await Promise.all([reset(), reset()]);
    const results = [await signIn(EMAILS.a, one.initialPassword, at), await signIn(EMAILS.a, two.initialPassword, at)];
    // L'un des deux est l'ancien (refusé, compté), l'autre marche ; jamais « trop de tentatives ».
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "rate_limited")).toHaveLength(0);
  });

  it("autre utilisateur du même client : seul celui qui reçoit le nouveau mot de passe est libéré", async () => {
    const at = "198.51.100.42";
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    await fail(COLLEGUE.email, at, LOGIN_LIMITS.perEmailAndIp);
    const { user, initialPassword } = await reset(collegue);
    expect(user.email).toBe(COLLEGUE.email);
    expect(await signIn(COLLEGUE.email, initialPassword, at)).toMatchObject({ ok: true, userId: collegue });
    expect(await signIn(EMAILS.a, PASSWORDS.a, at)).toMatchObject(blocked);
    expect(countersOf(EMAILS.a).pairs).toBe(1);
  });

  it("autre client et compte Tevee : la réinitialisation chez B ne libère ni A ni l'admin", async () => {
    const at = "198.51.100.43";
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    await fail(EMAILS.admin, at, LOGIN_LIMITS.perEmailAndIp);
    await fail(EMAILS.b, at, LOGIN_LIMITS.perEmailAndIp);
    const { initialPassword } = await reset(f.ids.userB, f.ids.B);
    expect(await signIn(EMAILS.b, initialPassword, at)).toMatchObject({ ok: true, userId: f.ids.userB });
    expect(await signIn(EMAILS.a, PASSWORDS.a, at)).toMatchObject(blocked);
    expect(await signIn(EMAILS.admin, PASSWORDS.admin, at)).toMatchObject(blocked);
  });

  it("refus qui croisent les clients ou les rôles : rien n'est oublié", async () => {
    const at = "198.51.100.44";
    await fail(EMAILS.a, at, LOGIN_LIMITS.perEmailAndIp);
    await fail(EMAILS.b, at, LOGIN_LIMITS.perEmailAndIp);
    const before = { a: countersOf(EMAILS.a), b: countersOf(EMAILS.b), ip: f.limiter.byIp.check(at) };
    const refused: Array<[string, () => Promise<unknown>, unknown]> = [
      ["utilisateur de B demandé chez A", () => reset(f.ids.userB, f.ids.A), NotFoundError],
      ["compte Tevee demandé chez A", () => reset(f.ids.admin, f.ids.A), NotFoundError],
      ["gérant A pour lui-même", () => reset(f.ids.userA, f.ids.A, { userId: f.ids.userA, role: "client", clientId: f.ids.A }), AccessDeniedError],
      ["collègue de A", () => reset(f.ids.userA, f.ids.A, { userId: collegue, role: "client", clientId: f.ids.A }), AccessDeniedError],
      ["admin dans l'espace de B", () => reset(f.ids.userA, f.ids.A, { ...admin, actingAsClientId: f.ids.B }), AccessDeniedError],
      ["identifiant vide", () => reset("", f.ids.A), NotFoundError],
      ["identifiant piégé", () => reset(`${f.ids.userA}' or '1'='1`, f.ids.A), Error],
    ];
    for (const [what, run, kind] of refused) {
      const error = await run().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error, what).toBeInstanceOf(kind as new () => Error);
      expect({ a: countersOf(EMAILS.a), b: countersOf(EMAILS.b), ip: f.limiter.byIp.check(at) }, what).toEqual(before);
    }
    expect(await signIn(EMAILS.a, PASSWORDS.a, at)).toMatchObject(blocked);
    expect(await signIn(EMAILS.b, PASSWORDS.b, at)).toMatchObject(blocked);
  });
});

describe("QA T131 — la liste des tentatives en cours ne grossit pas", () => {
  it("connexion qui casse à chacune de ses requêtes, puis réussie : aucune tentative ne reste « en cours »", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let steps = 0;
    for (let at = 0; ; at++) {
      expect(at).toBeLessThan(40);
      await f.handle.db.delete(sessions);
      const down = breakQueries(f.handle, (_text, index) => index >= at);
      const { result, sets } = await captureInFlight(() => signIn(EMAILS.a, PASSWORDS.a, `203.0.113.${at}`));
      down.repair();
      expect(sets.size, `requête ${at}`).toBe(1);
      const [inFlight] = [...sets];
      expect(inFlight!.size, `requête ${at} : tentative restée en cours`).toBe(0);
      // Oubli de l'e-mail : plus rien de compté (une réservation restée en cours serait gardée).
      f.limiter.forgetEmail(EMAILS.a);
      expect(countersOf(EMAILS.a), `requête ${at}`).toEqual({ email: true, pairs: 0 });
      expect(f.limiter.byEmail.size, `requête ${at}`).toBe(0);
      if (down.hits === 0) {
        expect(result.ok).toBe(true);
        break;
      }
      expect(result.ok, `requête ${at}`).toBe(false);
      steps++;
    }
    expect(steps).toBeGreaterThan(3);
  });

  it("erreur inattendue levée dans la connexion (réponse de better-auth inattendue) : tentative conclue quand même", async () => {
    vi.spyOn(f.auth.api, "signInEmail").mockResolvedValue({} as never);
    const { result, sets } = await captureInFlight(() =>
      signIn(EMAILS.a, PASSWORDS.a, "198.51.100.50").then(
        () => "résolu",
        () => "levé",
      ),
    );
    expect(result).toBe("levé");
    const [inFlight] = [...sets];
    expect(inFlight!.size).toBe(0);
    f.limiter.forgetEmail(EMAILS.a);
    expect(f.limiter.byEmail.size).toBe(0);
  });

  it("mauvais mot de passe, e-mail inconnu, compte désactivé, ancien mot de passe : chaque tentative est conclue", async () => {
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, collegue));
    const { sets } = await captureInFlight(async () => {
      await signIn(EMAILS.a, WRONG, "198.51.100.51");
      await signIn("personne@nulle-part.example.com", WRONG, "198.51.100.51");
      await signIn(COLLEGUE.email, COLLEGUE.password, "198.51.100.51");
      await signIn(EMAILS.b, PASSWORDS.b, "198.51.100.51");
    });
    const [inFlight] = [...sets];
    expect(inFlight!.size).toBe(0);
  });

  it("succeeded() seul conclut aussi la tentative (sans finished)", async () => {
    const g = new LoginAttemptGuard({ now: () => 1_000 });
    const { sets } = await captureInFlight(() => {
      const a = g.acquire("a@x.fr", "10.0.0.1");
      if (a.allowed) a.succeeded();
      return undefined;
    });
    const [inFlight] = [...sets];
    expect(inFlight!.size).toBe(0);
  });

  it("une tentative en cours d'un AUTRE e-mail, au même instant, ne fait rien garder pour celui-ci", () => {
    const g = new LoginAttemptGuard({ now: () => 2_000, perEmail: 5 });
    for (let i = 0; i < 4; i++) {
      const a = g.acquire("a@x.fr", `10.0.4.${i}`);
      if (!a.allowed) throw new Error("refusé trop tôt");
      a.finished();
    }
    const other = g.acquire("b@x.fr", "10.0.4.9");
    const prefixed = g.acquire("a@x.fr.evil", "10.0.4.9");
    expect(other.allowed && prefixed.allowed).toBe(true);
    g.forgetEmail("a@x.fr");
    // Oubli complet : 5 essais de nouveau (même instant que les réservations des autres).
    for (let i = 0; i < 5; i++) {
      const a = g.acquire("a@x.fr", `10.0.5.${i}`);
      expect(a.allowed, `essai ${i}`).toBe(true);
      if (a.allowed) a.finished();
    }
    expect(g.acquire("a@x.fr", "10.0.5.9")).toMatchObject({ allowed: false, reason: "limit" });
    // Les autres gardent leur réservation.
    expect(g.byEmailAndIp.pairKeysOf("b@x.fr")).toEqual(["b@x.fr|10.0.4.9"]);
    expect(g.byEmailAndIp.pairKeysOf("a@x.fr.evil")).toEqual(["a@x.fr.evil|10.0.4.9"]);
  });

  it("réservations jamais conclues (appel direct) : retirées une fois sorties de la fenêtre, et plus gardées par l'oubli", async () => {
    const clock = { now: 50_000_000 };
    const g = new LoginAttemptGuard({ now: () => clock.now });
    const { sets } = await captureInFlight(() => {
      for (let i = 0; i < 1000; i++) {
        clock.now += 1;
        const a = g.acquire(`u${i}@x.fr`, `10.9.${i % 200}.${i % 7}`);
        if (!a.allowed) throw new Error(`refusé ${i}`);
      }
      return undefined;
    });
    const [inFlight] = [...sets];
    expect(inFlight!.size).toBe(1000);
    clock.now += LOGIN_LIMITS.windowMs + 1;
    const last = g.acquire("dernier@x.fr", "10.9.250.1");
    expect(last.allowed).toBe(true);
    expect(inFlight!.size).toBe(1);
    if (last.allowed) last.finished();
    expect(inFlight!.size).toBe(0);
    // Une réservation abandonnée puis expirée ne compte plus après un oubli.
    const left = g.acquire("a@x.fr", "10.0.0.1");
    expect(left.allowed).toBe(true);
    clock.now += LOGIN_LIMITS.windowMs + 1;
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp; i++) {
      const a = g.acquire("a@x.fr", "10.0.0.1");
      if (!a.allowed) throw new Error("refusé trop tôt");
      a.finished();
    }
    g.forgetEmail("a@x.fr");
    expect(g.byEmailAndIp.check("a@x.fr|10.0.0.1").allowed).toBe(true);
    expect(g.byEmail.size).toBe(0);
  });
});

describe("QA T131 — sessions d'avant le changement", () => {
  it("fermées comme avant, même quand les essais ratés sont oubliés ; celles des autres restent", async () => {
    const telephone = await f.login("a", "198.51.100.60");
    const autre = await f.login("b", "198.51.100.60");
    await fail(EMAILS.a, "198.51.100.61", LOGIN_LIMITS.perEmailAndIp);
    expect((await f.service.getSession(telephone))?.user.id).toBe(f.ids.userA);
    const { initialPassword } = await reset();
    expect(await f.service.getSession(telephone)).toBeNull();
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userA))).toEqual([]);
    expect((await f.service.getSession(autre))?.user.id).toBe(f.ids.userB);
    const again = await signIn(EMAILS.a, initialPassword, "198.51.100.61");
    expect(again).toMatchObject({ ok: true, userId: f.ids.userA });
    // L'ancien cookie ne revient pas avec la nouvelle connexion.
    expect(await f.service.getSession(telephone)).toBeNull();
  });
});
