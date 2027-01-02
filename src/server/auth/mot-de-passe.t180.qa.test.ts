// QA T180 — nouveau mot de passe initial quand l'oubli des essais ratés
// (`forgetEmail`, T131) lève après la transaction validée : cas limites.
// - erreurs qui ne sont pas des `Error` (chaîne, null, undefined, objet piégé,
//   Proxy), ou dont le message, le nom, le code ou la cause citent l'e-mail
//   ou le mot de passe EN CLAIR : jamais dans le journal ;
// - oubli à moitié fait, accès au membre qui lève, deux réinitialisations de
//   suite dont la première a raté l'oubli ;
// - audit et fermeture des sessions toujours faits ;
// - isolation (admin dans l'espace d'un client, commerçant) : rien d'oublié,
//   rien au journal ;
// - console qui lève elle-même : comportement constaté, décrit plus bas.
// Connexions better-auth réelles, base PGlite jetable par test.
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { auditLog, sessions } from "@/server/db/schema";
import type { AccessContext } from "./index";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError } from "./errors";
import { LOGIN_LIMITS, LoginRateLimiter } from "./login-rate-limit";

let f: AuthFixture;
let admin: AccessContext;
/** Mots de passe en clair passés au hachage pendant le test (dont le nouveau mot de passe initial). */
let plaintexts: string[];

beforeEach(async () => {
  f = await createAuthFixture();
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
  plaintexts = [];
  const ctx = await f.auth.$context;
  const hash = ctx.password.hash.bind(ctx.password);
  vi.spyOn(ctx.password, "hash").mockImplementation(async (password: string) => {
    plaintexts.push(password);
    return hash(password);
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const WRONG = "mauvais-mot-de-passe";
const AT = "198.51.100.181";
const PREFIX =
  /^Nouveau mot de passe initial\u00a0: enregistré, mais les essais ratés du compte n'ont pas pu être oubliés \(la limite de connexion peut s'appliquer jusqu'à 15\u00a0minutes\)\. Cause\u00a0: /;

const reset = (ctx: AccessContext = admin, clientId: string = f.ids.A, userId: string = f.ids.userA) =>
  f.service.resetClientUserPassword(ctx, { clientId, userId });
const signInA = (password: string, ip = AT) => f.service.signIn({ email: EMAILS.a, password, ip });
async function failA(times: number, ip = AT) {
  for (let i = 0; i < times; i++) expect(await signInA(WRONG, ip)).toMatchObject({ ok: false, reason: "invalid" });
}
/** Le mot de passe en clair que le hachage est en train de traiter (le nouveau mot de passe initial). */
const currentPlaintext = () => plaintexts.at(-1) ?? "aucun-mot-de-passe-vu";

/** Toutes les sorties de la console, coupées et relevées. */
function captureConsole() {
  const spies: MockInstance[] = (["log", "info", "warn", "error", "debug", "trace"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  );
  return {
    error: spies[3]!,
    calls: () => spies.reduce((n, s) => n + s.mock.calls.length, 0),
    lines: () => spies.flatMap((s) => s.mock.calls.map((args) => args.map(String).join(" "))),
  };
}

/** Ni e-mail (toutes casses, partie avant « @ », domaine), ni mot de passe, ni identifiant, ni chemin de la machine. */
function expectNothingPersonal(line: string, initialPassword: string) {
  const secrets = [
    EMAILS.a,
    EMAILS.a.split("@")[0]!,
    EMAILS.a.split("@")[1]!,
    initialPassword,
    PASSWORDS.a,
    f.ids.userA,
    f.ids.A,
    f.ids.admin,
    process.cwd(),
    "/home/",
    "@",
  ];
  for (const secret of secrets) expect(line.toLowerCase()).not.toContain(secret.toLowerCase());
  expect(line).not.toMatch(/[\n\r]/);
}

/** Réinitialisation avec un `forgetEmail` qui lève `make(e-mail, mot de passe en clair)`. */
async function resetWithThrowingForget(make: (email: string, password: string) => unknown) {
  // Remplacement à la main, pas `vi.spyOn` : l'espion de vitest lit la valeur
  // levée (un Proxy piégé lèverait alors une autre erreur avant le `catch`).
  const seen: string[] = [];
  Object.defineProperty(f.limiter, "forgetEmail", {
    configurable: true,
    value: (email: string) => {
      seen.push(email);
      throw make(email, currentPlaintext());
    },
  });
  const output = captureConsole();
  const result = await reset();
  const lines = output.lines();
  const calls = output.calls();
  const errorCalls = output.error.mock.calls.length;
  vi.restoreAllMocks();
  delete (f.limiter as { forgetEmail?: unknown }).forgetEmail; // retour à la méthode de la classe
  expect(seen).toEqual([EMAILS.a]);
  // Le mot de passe renvoyé est bien celui qui vient d'être haché, et il marche.
  expect(result.user.id).toBe(f.ids.userA);
  expect(result.initialPassword).toBe(plaintexts.at(-1));
  expect(calls).toBe(1);
  expect(errorCalls).toBe(1);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(PREFIX);
  expectNothingPersonal(lines[0]!, result.initialPassword);
  return { result, line: lines[0]! };
}

/** Erreur piégée : toute lecture lève (y compris `instanceof`, via le prototype). */
const trapped = () =>
  new Proxy(
    {},
    {
      get() {
        throw new Error("lecture piégée");
      },
      getPrototypeOf() {
        throw new Error("prototype piégé");
      },
      has() {
        throw new Error("has piégé");
      },
      ownKeys() {
        throw new Error("clés piégées");
      },
      getOwnPropertyDescriptor() {
        throw new Error("descripteur piégé");
      },
    },
  );

describe("QA T180 — ce qui est levé par l'oubli n'arrive jamais au journal", () => {
  const cases: [string, (email: string, password: string) => unknown, RegExp][] = [
    ["chaîne avec l'e-mail et le mot de passe", (e, p) => `${e} ${p}`, /^inconnue\.$/],
    ["null", () => null, /^inconnue\.$/],
    ["undefined", () => undefined, /^inconnue\.$/],
    ["nombre", () => 42, /^inconnue\.$/],
    [
      "objet dont toString et valueOf lèvent",
      (e, p) => ({
        toString() {
          throw new Error(`${e} ${p}`);
        },
        valueOf() {
          throw new Error(`${e} ${p}`);
        },
        message: `${e} ${p}`,
      }),
      /^inconnue\.$/,
    ],
    [
      "objet qui imite une erreur (name, message, stack), sans en être une",
      (e, p) => ({ name: "TypeError", message: `${e} ${p}`, stack: `TypeError: ${e}\n    at x (/a/src/server/auth/session.ts:1:1)` }),
      /^inconnue\.$/,
    ],
    [
      "Error dont le nom (lecture) lève",
      (e, p) => {
        const error = new Error(`${e} ${p}`);
        Object.defineProperty(error, "name", {
          get() {
            throw new Error(`${e} ${p}`);
          },
        });
        return error;
      },
      /^inconnue/,
    ],
    [
      "Error dont le nom est l'e-mail ou le mot de passe",
      (e, p) => Object.assign(new Error(p), { name: `${e} ${p}` }),
      /^inconnue/,
    ],
    [
      "Error dont le code est l'e-mail",
      (e) => Object.assign(new Error(e), { code: e }),
      /^Error/,
    ],
    [
      "Error dont le code est le mot de passe en majuscules (tirets compris)",
      (_e, p) => Object.assign(new Error(p), { code: p.toUpperCase() }),
      /^Error/,
    ],
    [
      "Error avec une cause qui cite l'e-mail mais a un vrai code",
      (e, p) => new Error(`${e} ${p}`, { cause: { code: "ECONNRESET", message: `${e} ${p}` } }),
      /^ECONNRESET\.$/,
    ],
    [
      "Error dont le message contient l'e-mail, le mot de passe et de faux appels",
      (e, p) => new Error(`${e}\n    at f (/x/src/server/auth/${p}.ts:1:1)\n    at g (/x/src/server/auth/${e}.ts:2:2)`),
      /^Error \(src\/server\/auth\/mot-de-passe\.t180\.qa\.test\.ts:\d+\)\.$/,
    ],
    [
      "TypeError ordinaire dont le message cite l'e-mail : nom et endroit seulement",
      (e, p) => new TypeError(`${e} / ${p}`),
      /^TypeError \(src\/server\/auth\/mot-de-passe\.t180\.qa\.test\.ts:\d+\)\.$/,
    ],
    [
      "AggregateError dont les erreurs citent l'e-mail",
      (e, p) => new AggregateError([new Error(e), new Error(p)], `${e} ${p}`),
      /^AggregateError/,
    ],
    ["Proxy dont toute lecture lève", () => trapped(), /^inconnue\.$/],
  ];

  it.each(cases)("%s : mot de passe renvoyé, une ligne sans donnée", async (_name, make, cause) => {
    const { line } = await resetWithThrowingForget(make);
    expect(line.replace(PREFIX, "")).toMatch(cause);
  });

  it("le membre forgetEmail lui-même lève à la lecture : mot de passe renvoyé, une ligne", async () => {
    Object.defineProperty(f.limiter, "forgetEmail", {
      configurable: true,
      get() {
        throw new Error(`${EMAILS.a} ${currentPlaintext()}`);
      },
    });
    const output = captureConsole();
    const result = await reset();
    const lines = output.lines();
    vi.restoreAllMocks();
    expect(result.initialPassword).toBe(plaintexts.at(-1));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(PREFIX);
    expectNothingPersonal(lines[0]!, result.initialPassword);
  });
});

describe("QA T180 — état après un oubli raté", () => {
  it("oubli à moitié fait (clé « e-mail » oubliée, clés « e-mail + IP » non) : mot de passe renvoyé, la paire reste bloquée", async () => {
    await failA(LOGIN_LIMITS.perEmailAndIp);
    expect(await signInA(PASSWORDS.a)).toMatchObject({ ok: false, reason: "rate_limited" });
    const pairKeys = vi.spyOn(f.limiter.byEmailAndIp, "pairKeysOf").mockImplementation(() => {
      throw new RangeError(EMAILS.a);
    });
    const output = captureConsole();
    const result = await reset();
    const lines = output.lines();
    vi.restoreAllMocks();
    expect(pairKeys).toHaveBeenCalledTimes(1);
    expect(result.initialPassword).toBe(plaintexts.at(-1));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(PREFIX);
    expect(lines[0]).toContain("RangeError");
    expectNothingPersonal(lines[0]!, result.initialPassword);
    // La clé « e-mail » est oubliée, pas la paire : depuis cette IP, encore bloqué ;
    // depuis une autre IP, le nouveau mot de passe marche.
    expect(f.limiter.byEmail.size).toBe(0);
    expect(f.limiter.byEmailAndIp.check(LoginRateLimiter.key(EMAILS.a, AT)).allowed).toBe(false);
    expect(await signInA(result.initialPassword)).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(await signInA(result.initialPassword, "198.51.100.182")).toMatchObject({ ok: true, userId: f.ids.userA });
  });

  it("deux réinitialisations de suite, la première rate l'oubli : la seconde oublie tout, seul le second mot de passe marche", async () => {
    await failA(LOGIN_LIMITS.perEmailAndIp);
    const { result: first } = await resetWithThrowingForget((e) => new Error(e));
    // Rien n'a été oublié : la personne est encore bloquée (jusqu'à 15 minutes, comme avant T131).
    expect(await signInA(first.initialPassword)).toMatchObject({ ok: false, reason: "rate_limited" });

    const output = captureConsole();
    const second = await reset();
    const lines = output.lines();
    vi.restoreAllMocks();
    expect(lines).toEqual([]);
    expect(second.initialPassword).not.toBe(first.initialPassword);
    expect(await signInA(first.initialPassword)).toMatchObject({ ok: false, reason: "invalid" });
    expect(await signInA(second.initialPassword)).toMatchObject({ ok: true, userId: f.ids.userA });
  });

  it("oubli raté : audit écrit une fois, sessions du compte fermées", async () => {
    await f.login("a");
    const { db } = f.handle;
    expect(await db.select().from(sessions).where(eq(sessions.userId, f.ids.userA))).toHaveLength(1);
    await resetWithThrowingForget((e, p) => new Error(`${e} ${p}`));
    const audits = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "user.password_reset"), eq(auditLog.targetId, f.ids.userA)));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorUserId: f.ids.admin, clientId: f.ids.A, targetType: "user" });
    expect(audits[0]!.details).toMatchObject({ via: "admin" });
    // Le mot de passe en clair n'est jamais dans l'audit.
    expect(JSON.stringify(audits[0])).not.toContain(plaintexts.at(-1)!);
    expect(await db.select().from(sessions).where(eq(sessions.userId, f.ids.userA))).toHaveLength(0);
  });

  it("l'oubli raté pour A ne touche pas aux compteurs de B", async () => {
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp; i++) {
      expect(await f.service.signIn({ email: EMAILS.b, password: WRONG, ip: AT })).toMatchObject({ ok: false });
    }
    await resetWithThrowingForget(() => "panne");
    expect(f.limiter.byEmailAndIp.check(LoginRateLimiter.key(EMAILS.b, AT)).allowed).toBe(false);
    expect(await f.service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: AT })).toMatchObject({
      ok: false,
      reason: "rate_limited",
    });
  });
});

describe("QA T180 — isolation : changement refusé, rien d'oublié, rien au journal", () => {
  it.each([
    ["admin dans l'espace du client B, compte de A", () => ({ ...admin, actingAsClientId: f.ids.B }), () => f.ids.A],
    ["admin dans l'espace du client A, compte de A", () => ({ ...admin, actingAsClientId: f.ids.A }), () => f.ids.A],
    ["commerçant de A, son propre compte", () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A }), () => f.ids.A],
    ["commerçant de B, compte de A", () => ({ userId: f.ids.userB, role: "client" as const, clientId: f.ids.B }), () => f.ids.A],
  ])("%s", async (_name, ctx, clientId) => {
    await failA(LOGIN_LIMITS.perEmailAndIp);
    const forget = vi.spyOn(f.limiter, "forgetEmail").mockImplementation(() => {
      throw new Error("ne doit pas être appelé");
    });
    const output = captureConsole();
    await expect(reset(ctx(), clientId(), f.ids.userA)).rejects.toBeInstanceOf(AccessDeniedError);
    const calls = output.calls();
    vi.restoreAllMocks();
    expect(forget).not.toHaveBeenCalled();
    expect(calls).toBe(0);
    expect(plaintexts).toEqual([]);
    // Toujours bloqué, ancien mot de passe inchangé.
    expect(await signInA(PASSWORDS.a)).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(await signInA(PASSWORDS.a, "198.51.100.183")).toMatchObject({ ok: true, userId: f.ids.userA });
    const audits = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.password_reset"));
    expect(audits).toEqual([]);
  });
});

describe("QA T180 — la console elle-même lève (comportement constaté)", () => {
  // Constat, pas une exigence du ticket : la ligne de journal est écrite DANS
  // le `catch`, sans protection. Si `console.error` lève à son tour, l'erreur
  // sort de `resetClientUserPassword` : le mot de passe est déjà changé en base
  // (audit écrit, sessions fermées), mais il n'est pas renvoyé, donc pas
  // affiché. L'équipe Tevee doit alors refaire « Nouveau mot de passe
  // initial ». En pratique, la console de Node ne lève pas sur une sortie
  // fermée (`ignoreErrors`). Si le code est changé pour renvoyer quand même le
  // mot de passe, ce test doit être mis à jour (c'est le comportement voulu).
  it("forgetEmail lève puis console.error lève : erreur levée, mot de passe changé en base sans être renvoyé", async () => {
    vi.spyOn(f.limiter, "forgetEmail").mockImplementation(() => {
      throw new Error("oubli impossible");
    });
    vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("console hors service");
    });
    const outcome = await reset().then(
      () => "renvoyé",
      (error: unknown) => (error instanceof Error ? error.message : "autre"),
    );
    vi.restoreAllMocks();
    expect(outcome).toBe("console hors service");
    const changedTo = plaintexts.at(-1)!;
    expect(await signInA(PASSWORDS.a)).toMatchObject({ ok: false, reason: "invalid" });
    expect(await signInA(changedTo)).toMatchObject({ ok: true, userId: f.ids.userA });
    expect(
      await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.password_reset")),
    ).toHaveLength(1);
  });

  it("oubli qui marche : console.error qui lèverait n'est jamais appelée, mot de passe renvoyé", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("console hors service");
    });
    const result = await reset();
    expect(error).not.toHaveBeenCalled();
    expect(result.initialPassword).toBe(plaintexts.at(-1));
  });
});
