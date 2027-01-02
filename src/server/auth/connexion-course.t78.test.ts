// T78 — le mot de passe change PENDANT une connexion, juste après que l'ancien
// a été vérifié et avant que la session existe : la session créée avec
// l'ancien mot de passe ne doit pas survivre. Vraie connexion better-auth,
// vrais changements de mot de passe ; aucune attente de durée.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { upsertAdmin } from "./bootstrap";
import { LOGIN_ERROR } from "./session";

const NEW = "Nouveau-mot-de-passe-2026";
const IP = "203.0.113.40";

let f: AuthFixture;
beforeEach(async () => {
  f = await createAuthFixture();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const signIn = (who: keyof typeof EMAILS, password: string, headers?: Headers) =>
  f.service.signIn({ email: EMAILS[who], password, ip: IP, ...(headers ? { headers } : {}) });
const sessionsOf = (userId: string) => f.handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId));

/** Exécute `during` une seule fois, entre la vérification réussie d'un mot de passe et la suite de la connexion. */
async function afterNextVerification(during: () => Promise<unknown>) {
  const { password } = await f.auth.$context;
  const verify = password.verify.bind(password);
  vi.spyOn(password, "verify").mockImplementationOnce(async (input) => {
    const ok = await verify(input);
    expect(ok).toBe(true);
    await during();
    return ok;
  });
}

const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });

/** Les trois façons de changer un mot de passe ; `kept` : sessions que le changement laisse ouvertes. */
const WAYS = [
  {
    what: "le commerçant, dans ses réglages",
    who: "a",
    prepare: async () => {
      const session = await f.service.getSession(await f.login("a", "203.0.113.41"));
      return async () =>
        expect(await f.service.changeOwnPassword(session!, { current: PASSWORDS.a, next: NEW, confirm: NEW })).toEqual({ ok: true });
    },
    kept: 1,
  },
  {
    what: "l'équipe Tevee, « Nouveau mot de passe initial »",
    who: "a",
    prepare: async () => () => f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: f.ids.userA }),
    kept: 0,
  },
  {
    what: "le script create-admin",
    who: "admin",
    prepare: async () => () => upsertAdmin(f.handle.db, { email: EMAILS.admin, password: NEW }),
    kept: 0,
  },
] as const;

describe.each(WAYS)("T78 — mot de passe changé pendant la connexion : $what", ({ who, prepare, kept }) => {
  it("connexion refusée comme un mot de passe faux, aucune session ouverte avec l'ancien", async () => {
    const userId = who === "admin" ? f.ids.admin : f.ids.userA;
    await afterNextVerification(await prepare());
    const result = await signIn(who, PASSWORDS[who]);
    expect(result).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    expect(await sessionsOf(userId)).toHaveLength(kept);
    // Le compte marche toujours avec les règles habituelles.
    expect(await signIn(who, PASSWORDS[who])).toMatchObject({ ok: false, reason: "invalid" });
    expect(await sessionsOf(userId)).toHaveLength(kept);
  });
});

const reset = () => f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: f.ids.userA });

describe("T78 — autour de cette course", () => {
  it("l'échec compte comme les autres : avec lui, cinq échecs bloquent la suite", async () => {
    for (let i = 0; i < 4; i += 1) expect(await signIn("a", "pas-le-bon-mot-de-passe")).toMatchObject({ reason: "invalid" });
    await afterNextVerification(reset);
    expect(await signIn("a", PASSWORDS.a)).toMatchObject({ ok: false, reason: "invalid" });
    // T131 : le nouveau mot de passe initial oublie les 4 échecs d'avant, pas
    // celui de cette connexion, encore en cours pendant le changement : 4 de plus suffisent.
    for (let i = 0; i < 4; i += 1) expect(await signIn("a", PASSWORDS.a)).toMatchObject({ ok: false, reason: "invalid" });
    expect(await signIn("a", PASSWORDS.a)).toMatchObject({ ok: false, reason: "rate_limited" });
  });

  it("la session déjà ouverte sur l'appareil et celles des autres restent", async () => {
    const device = await f.login("b", "203.0.113.42");
    await afterNextVerification(reset);
    expect((await signIn("a", PASSWORDS.a, device)).ok).toBe(false);
    expect((await f.service.getSession(device))?.user.id).toBe(f.ids.userB);
  });

  it("changé juste AVANT la vérification : la connexion avec le nouveau mot de passe est acceptée", async () => {
    const real = f.auth.api.signInEmail;
    vi.spyOn(f.auth.api, "signInEmail").mockImplementationOnce((async (input: Parameters<typeof real>[0]) => {
      await upsertAdmin(f.handle.db, { email: EMAILS.admin, password: NEW });
      return real(input);
    }) as never);
    expect(await signIn("admin", NEW)).toMatchObject({ ok: true, home: "/admin" });
    expect(await sessionsOf(f.ids.admin)).toHaveLength(1);
  });

  it("empreinte refaite pour le MÊME mot de passe pendant la connexion : acceptée", async () => {
    await afterNextVerification(() => upsertAdmin(f.handle.db, { email: EMAILS.admin, password: PASSWORDS.admin }));
    expect(await signIn("admin", PASSWORDS.admin)).toMatchObject({ ok: true, home: "/admin" });
    expect(await sessionsOf(f.ids.admin)).toHaveLength(1);
  });

  it("moyen de connexion supprimé pendant la connexion : refusée, sans session", async () => {
    await afterNextVerification(() => f.handle.db.delete(accounts).where(eq(accounts.userId, f.ids.userA)));
    expect(await signIn("a", PASSWORDS.a)).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    expect(await sessionsOf(f.ids.userA)).toEqual([]);
  });

  it("connexion normale : un seul calcul du mot de passe ; l'empreinte est relue sous verrou APRÈS la création de la session", async () => {
    const verify = vi.spyOn((await f.auth.$context).password, "verify");
    const pglite = (f.handle.db as unknown as { $client: { query: (...args: unknown[]) => unknown } }).$client;
    const query = vi.spyOn(pglite, "query");
    expect(await signIn("a", PASSWORDS.a)).toMatchObject({ ok: true, userId: f.ids.userA, home: "/ecrans" });
    expect(verify).toHaveBeenCalledTimes(1);
    const statements = query.mock.calls.map(([text]) => String(text));
    const created = statements.findIndex((s) => /^insert into "sessions"/.test(s));
    const locked = statements.findIndex((s) => /from "accounts".* for share$/.test(s));
    expect(created).toBeGreaterThan(-1);
    expect(locked).toBeGreaterThan(created);
  });
});
