// T80 — connexion : base en panne juste APRÈS la relecture du mot de passe
// (lecture de l'ancienne session de l'appareil, sa fermeture, lecture du
// rôle) : « Réessayez dans un instant », comme une panne pendant la relecture ;
// jamais « identifiants incorrects » ni une erreur levée (page d'erreur). Et
// quand on répond « réessayez » (ou un refus après la création de la session,
// T78), le cookie de la nouvelle session, déjà posé par better-auth, est
// effacé de la réponse : même si la base refuse aussi de supprimer la session,
// son jeton n'arrive pas au navigateur. Pannes injectées dans la base PGlite,
// vraie connexion better-auth ; la réponse de Next est simulée (cookies()).
import { parseSetCookieHeader } from "better-auth/cookies";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { accounts, sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { LOGIN_LIMITS } from "./login-rate-limit";

/** Cookies écrits dans la réponse simulée, par nom (comme Next : le dernier écrit l'emporte). */
const response = vi.hoisted(() => ({ cookies: new Map<string, { value: string; options: Record<string, unknown> }>() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      response.cookies.set(name, { value, options });
    },
  }),
}));

let f: AuthFixture;
let sessionCookie: string;
beforeEach(async () => {
  f = await createAuthFixture();
  sessionCookie = (await f.auth.$context).authCookies.sessionToken.name;
  response.cookies.clear();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const UNAVAILABLE = { ok: false, reason: "unavailable", message: fr["error.login.unavailable"] };
const pglite = () => (f.handle.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
const tokensOf = async (userId: string) =>
  (await f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId))).map((s) => s.token);
const signIn = (over: { ip?: string; locale?: "fr" | "en"; headers?: Headers } = {}) =>
  f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.160", ...over });

const RELECTURE = (q: string) => /"accounts"/.test(q) && / for share$/.test(q);
const DELETE_NEW = (q: string) => /^delete from "sessions" where "sessions"\."token"/.test(q);
/** Requêtes de `signIn` après la relecture (ancienne session de l'appareil, puis rôle). */
const STEPS = {
  "lecture du compte de l'ancienne session": (q: string) => /^select .* from "users" left join "clients"/.test(q),
  "lecture de l'ancienne session": (q: string) => /^select "acting_as_client_id" from "sessions"/.test(q),
  "fermeture de l'ancienne session": (q: string) => /^delete from "sessions" where "sessions"\."id"/.test(q),
  "lecture du rôle": (q: string) => /^select "role" from "users"/.test(q),
};
type Step = keyof typeof STEPS;

/**
 * Pannes : `step` (une fois, après la relecture), la relecture elle-même si
 * demandé, et la suppression de la nouvelle session `deleteFailures` fois.
 */
function breakDown(options: { step?: Step; relecture?: boolean; deleteFailures?: number; times?: number }) {
  const client = pglite();
  const query = client.query.bind(client);
  const hits = { step: 0, relecture: 0, delete: 0 };
  let afterRelecture = false;
  const lost = (text: string) => new Error(`connexion perdue pendant ${text}`);
  vi.spyOn(client, "query").mockImplementation(async (...args) => {
    const text = String(args[0]);
    if (RELECTURE(text) && options.relecture && hits.relecture === 0) {
      hits.relecture++;
      throw lost(text);
    }
    if (afterRelecture && options.step && STEPS[options.step](text) && hits.step < (options.times ?? 1)) {
      hits.step++;
      throw lost(text);
    }
    if (DELETE_NEW(text) && hits.delete < (options.deleteFailures ?? 0)) {
      hits.delete++;
      throw lost(text);
    }
    const out = await query(...args);
    if (RELECTURE(text)) afterRelecture = true;
    return out;
  });
  return { hits, repair: () => vi.mocked(client.query).mockRestore() };
}

/** Le cookie de session de la réponse est vide et expiré, avec les attributs de celui de better-auth. */
function expectSessionCookieExpired() {
  const written = response.cookies.get(sessionCookie);
  expect(written).toBeDefined();
  expect(written!.value).toBe("");
  expect(written!.options).toMatchObject({ maxAge: 0, path: "/", httpOnly: true, sameSite: "lax" });
}
const logged = () =>
  [console.error, console.warn]
    .flatMap((fn) => vi.mocked(fn).mock.calls.flat())
    .map((v) => (v instanceof Error ? `${v.message} ${String(v.stack)}` : String(v)))
    .join("\n");

describe("T80 — base en panne juste après la relecture du mot de passe", () => {
  it.each(Object.keys(STEPS) as Step[])("%s : « réessayez », aucune erreur levée, la nouvelle session ne reste pas", async (step) => {
    // Session de A déjà ouverte sur l'appareil : toutes les étapes ont lieu.
    const headers = await f.login("a", "203.0.113.161");
    const before = await tokensOf(f.ids.userA);
    const down = breakDown({ step });
    const result = await signIn({ headers });
    expect(down.hits.step).toBe(1);
    expect(result).toEqual(UNAVAILABLE);
    expect(result).not.toMatchObject({ message: fr["error.login.invalid"] });
    // Aucune session de plus que celles d'avant (l'ancienne a pu être fermée avant la panne).
    expect((await tokensOf(f.ids.userA)).filter((t) => !before.includes(t))).toEqual([]);
    expectSessionCookieExpired();
    // Base revenue : la connexion marche, sans rien effacer.
    down.repair();
    response.cookies.clear();
    const again = await signIn({ ip: "203.0.113.162", headers });
    expect(again).toMatchObject({ ok: true, userId: f.ids.userA, home: "/ecrans" });
    if (!again.ok) throw new Error("connexion refusée");
    const [token, ...others] = await tokensOf(f.ids.userA);
    expect(others).toEqual([]);
    // Aucun cookie écrit, ou exactement celui de la nouvelle session (réécrit
    // si l'ancienne avait disparu, tour 2) ; jamais un autre nom (T81).
    const ofNewSession = parseSetCookieHeader(again.headers.get("set-cookie")!).get(sessionCookie)!.value;
    expect(ofNewSession.startsWith(`${token}.`)).toBe(true);
    expect([...response.cookies].map(([name, { value }]) => [name, value])).toEqual(
      response.cookies.size === 0 ? [] : [[sessionCookie, ofNewSession]],
    );
    // Réécrit dans ce seul cas, sinon la vérification ci-dessus serait vide partout.
    expect(response.cookies.size).toBe(step === "lecture du rôle" ? 1 : 0);
  });

  it("lecture du rôle en panne, sans session sur l'appareil : « réessayez », aucune session", async () => {
    const down = breakDown({ step: "lecture du rôle" });
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(down.hits.step).toBe(1);
    expect(await tokensOf(f.ids.userA)).toEqual([]);
    expectSessionCookieExpired();
  });

  it("en anglais : le message anglais", async () => {
    breakDown({ step: "lecture du rôle" });
    expect(await signIn({ locale: "en" })).toEqual({ ok: false, reason: "unavailable", message: en["error.login.unavailable"] });
  });

  it(`${LOGIN_LIMITS.perEmailAndIp} pannes de suite après la relecture : l'essai reste compté, la tentative suivante est bloquée`, async () => {
    const down = breakDown({ step: "lecture du rôle", times: Infinity });
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp; i++) expect(await signIn()).toEqual(UNAVAILABLE);
    down.repair();
    expect(await signIn()).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(await tokensOf(f.ids.userA)).toEqual([]);
  });

  it("panne pour A : la session d'un autre client, sur un autre appareil, n'est pas touchée", async () => {
    await f.login("b", "203.0.113.163");
    const tokensB = await tokensOf(f.ids.userB);
    breakDown({ step: "lecture du rôle" });
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(await tokensOf(f.ids.userB)).toEqual(tokensB);
    expect(await tokensOf(f.ids.userA)).toEqual([]);
  });
});

describe("T80 — « réessayez » : jamais connecté avec la nouvelle session", () => {
  it.each([
    ["panne de la relecture", { relecture: true }],
    ["panne après la relecture", { step: "lecture du rôle" as Step }],
  ])("%s, suppression de la session ratée une fois : refaite, plus aucune session ; cookie effacé", async (_case, options) => {
    const down = breakDown({ ...options, deleteFailures: 1 });
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(down.hits.delete).toBe(1);
    expect(await tokensOf(f.ids.userA)).toEqual([]);
    expectSessionCookieExpired();
  });

  it.each([
    ["panne de la relecture", { relecture: true }],
    ["panne après la relecture", { step: "lecture du rôle" as Step }],
  ])("%s, base qui refuse toute suppression : « réessayez », pas d'erreur levée, le jeton ne part pas au navigateur", async (_case, options) => {
    const down = breakDown({ ...options, deleteFailures: Infinity });
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(down.hits.delete).toBe(2);
    expectSessionCookieExpired();
    // Limite écrite dans docs/decisions.md (T80) : la ligne peut rester en base,
    // mais son jeton n'est ni dans la réponse ni au journal.
    const left = await tokensOf(f.ids.userA);
    const sent = [...response.cookies.values()].map((c) => c.value).join("\n");
    const text = logged();
    for (const token of left) {
      expect(sent).not.toContain(token);
      expect(text).not.toContain(token);
    }
    expect(text).toContain("Connexion");
    expect(text).not.toContain(PASSWORDS.a);
    expect(text).not.toContain("connexion perdue");
  });

  it("mot de passe changé pendant la connexion (T78) : refus ordinaire, cookie effacé aussi", async () => {
    const client = pglite();
    const query = client.query.bind(client);
    let swapped = false;
    vi.spyOn(client, "query").mockImplementation(async (...args) => {
      if (RELECTURE(String(args[0])) && !swapped) {
        swapped = true;
        const { hashPassword } = await import("./passwords");
        await f.handle.db
          .update(accounts)
          .set({ password: await hashPassword(f.auth, "Tout-nouveau-mot-de-passe-2026") })
          .where(eq(accounts.accountId, f.ids.userA));
      }
      return query(...args);
    });
    expect(await signIn()).toEqual({ ok: false, reason: "invalid", message: fr["error.login.invalid"] });
    expect(swapped).toBe(true);
    expect(await tokensOf(f.ids.userA)).toEqual([]);
    expectSessionCookieExpired();
  });

  it("témoin : connexion réussie, aucun cookie effacé ; mauvais mot de passe : rien d'effacé non plus", async () => {
    expect(await signIn()).toMatchObject({ ok: true, userId: f.ids.userA });
    expect(response.cookies.size).toBe(0);
    expect(await f.service.signIn({ email: EMAILS.a, password: "pas-le-bon-mot-de-passe", ip: "203.0.113.164" })).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(response.cookies.size).toBe(0);
  });
});
