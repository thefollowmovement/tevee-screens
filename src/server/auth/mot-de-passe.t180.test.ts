// T180 — nouveau mot de passe initial : si l'oubli des essais ratés
// (`forgetEmail`, T131) lève APRÈS la transaction validée, le mot de passe
// changé est quand même renvoyé (sinon il serait changé en base sans être
// affiché à l'équipe Tevee). Une ligne au journal, sans e-mail, sans mot de
// passe ni identifiant. Changement refusé : `forgetEmail` n'est jamais appelé.
// Connexions better-auth réelles, base PGlite jetable par test.
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { clients, users } from "@/server/db/schema";
import type { AccessContext } from "./index";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { LOGIN_LIMITS, LoginAttemptGuard, LoginRateLimiter } from "./login-rate-limit";
import { createAuthService, type AuthService } from "./session";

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
const AT = "198.51.100.80";

/** Toutes les sorties de la console, coupées et relevées. */
function captureConsole() {
  const spies: MockInstance[] = (["log", "info", "warn", "error", "debug", "trace"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => undefined),
  );
  return {
    error: spies[3]!,
    lines: () => spies.flatMap((s) => s.mock.calls.map((args) => args.map(String).join(" "))),
  };
}

/** La ligne ne dit rien du compte : ni e-mail (toutes casses), ni mot de passe, ni identifiant. */
function expectNothingPersonal(line: string, initialPassword: string) {
  for (const secret of [
    EMAILS.a,
    EMAILS.a.toUpperCase(),
    EMAILS.a.split("@")[0]!,
    initialPassword,
    PASSWORDS.a,
    f.ids.userA,
    f.ids.A,
  ]) {
    expect(line).not.toContain(secret);
    expect(line.toLowerCase()).not.toContain(secret.toLowerCase());
  }
}

async function failA(service: AuthService, times: number) {
  for (let i = 0; i < times; i++) {
    expect(await service.signIn({ email: EMAILS.a, password: WRONG, ip: AT })).toMatchObject({ ok: false, reason: "invalid" });
  }
}

describe("T180 — l'oubli des essais ratés lève : le nouveau mot de passe est quand même renvoyé", () => {
  it("forgetEmail lève une erreur qui cite l'e-mail : mot de passe renvoyé, utilisable, une seule ligne sans donnée", async () => {
    await failA(f.service, 3);
    const forget = vi.spyOn(f.limiter, "forgetEmail").mockImplementation((email: string) => {
      throw new Error(`oubli impossible pour ${email} (${email.toUpperCase()})`);
    });
    const output = captureConsole();
    const result = await f.service.resetClientUserPassword(admin, { clientId: f.ids.A, userId: f.ids.userA });
    expect(forget).toHaveBeenCalledTimes(1);
    expect(result.user.id).toBe(f.ids.userA);
    expect(typeof result.initialPassword).toBe("string");
    expect(result.initialPassword.length).toBeGreaterThan(10);
    const lines = output.lines();
    expect(lines).toHaveLength(1);
    expect(output.error).toHaveBeenCalledTimes(1);
    expect(lines[0]).toMatch(/^Nouveau mot de passe initial\u00a0: enregistré, mais les essais ratés du compte n'ont pas pu être oubliés/);
    expect(lines[0]).toContain("Cause\u00a0: Error");
    expectNothingPersonal(lines[0]!, result.initialPassword);
    vi.restoreAllMocks();
    // Rien n'a été oublié (3 échecs toujours comptés), mais il reste des essais :
    // le nouveau mot de passe marche, l'ancien non.
    expect(f.limiter.byEmailAndIp.check(LoginRateLimiter.key(EMAILS.a, AT)).allowed).toBe(true);
    expect(f.limiter.byEmail.size).toBe(1);
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: AT })).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(await f.service.signIn({ email: EMAILS.a, password: result.initialPassword, ip: AT })).toMatchObject({
      ok: true,
      userId: f.ids.userA,
    });
  });

  it("e-mail enregistré en majuscules : la ligne ne le contient sous aucune forme", async () => {
    await f.handle.db.update(users).set({ email: EMAILS.a.toUpperCase() }).where(eq(users.id, f.ids.userA));
    vi.spyOn(f.limiter, "forgetEmail").mockImplementation((email: string) => {
      throw new TypeError(`${email} ${email.toLowerCase()}`);
    });
    const output = captureConsole();
    const result = await f.service.resetClientUserPassword(admin, { clientId: f.ids.A, userId: f.ids.userA });
    expect(result.user.id).toBe(f.ids.userA);
    const lines = output.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Cause\u00a0: TypeError");
    expectNothingPersonal(lines[0]!, result.initialPassword);
    // (Pas de connexion ici : une adresse enregistrée en majuscules ne se
    // connecte pas, hors du sujet de T180 ; la connexion est vérifiée ailleurs.)
  });

  it("limiteur gardé d'avant un rechargement à chaud (sans forgetEmail) : mot de passe renvoyé et utilisable", async () => {
    const clock = { now: f.clock.now };
    const stale = new LoginAttemptGuard({ now: () => clock.now });
    Object.defineProperty(stale, "forgetEmail", { value: undefined });
    const service = createAuthService({ db: f.handle.db, auth: f.auth, limiter: stale });
    await failA(service, LOGIN_LIMITS.perEmailAndIp - 1);
    const output = captureConsole();
    const result = await service.resetClientUserPassword(admin, { clientId: f.ids.A, userId: f.ids.userA });
    const lines = output.lines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Cause\u00a0: TypeError");
    expectNothingPersonal(lines[0]!, result.initialPassword);
    vi.restoreAllMocks();
    expect(await service.signIn({ email: EMAILS.a, password: result.initialPassword, ip: AT })).toMatchObject({
      ok: true,
      userId: f.ids.userA,
    });
  });

  it("oubli qui marche : aucune ligne au journal (contre-épreuve)", async () => {
    const output = captureConsole();
    await f.service.resetClientUserPassword(admin, { clientId: f.ids.A, userId: f.ids.userA });
    expect(output.lines()).toEqual([]);
  });
});

describe("T180 — changement refusé : forgetEmail n'est jamais appelé", () => {
  it("accès refusé, autre client, utilisateur ou client désactivé, panne de la transaction", async () => {
    const forget = vi.spyOn(f.limiter, "forgetEmail");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const reset = (ctx: AccessContext, clientId: string, userId: string) =>
      f.service.resetClientUserPassword(ctx, { clientId, userId });

    await expect(
      reset({ userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.A }, f.ids.A, f.ids.userA),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(reset({ userId: f.ids.userB, role: "client", clientId: f.ids.B }, f.ids.A, f.ids.userA)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    // Utilisateur d'un autre client : introuvable chez B.
    await expect(reset(admin, f.ids.B, f.ids.userA)).rejects.toBeInstanceOf(NotFoundError);

    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    await expect(reset(admin, f.ids.A, f.ids.userA)).rejects.toBeInstanceOf(ValidationError);
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, f.ids.userA));

    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    await expect(reset(admin, f.ids.A, f.ids.userA)).rejects.toBeInstanceOf(ValidationError);
    await f.handle.db.update(clients).set({ active: true }).where(eq(clients.id, f.ids.A));

    const { db } = f.handle;
    await db.execute(sql.raw(`create function t180() returns trigger language plpgsql as $$ begin raise exception 'panne'; end $$`));
    await db.execute(sql.raw("create trigger t180 after insert on audit_log for each row execute function t180()"));
    await expect(reset(admin, f.ids.A, f.ids.userA)).rejects.toBeInstanceOf(Error);
    await db.execute(sql.raw("drop trigger t180 on audit_log"));

    expect(forget).not.toHaveBeenCalled();
    // Le même appel, autorisé : l'espion voit bien l'oubli.
    await reset(admin, f.ids.A, f.ids.userA);
    expect(forget).toHaveBeenCalledTimes(1);
  });
});
