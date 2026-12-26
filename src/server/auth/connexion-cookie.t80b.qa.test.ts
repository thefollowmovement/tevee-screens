// QA T80, tour 2 — session de l'appareil relue par better-auth pendant la
// connexion, et cookie final vu par le navigateur.
// La réponse de Next est la vraie classe de cookies de Next (`ResponseCookies`) ;
// le plugin nextCookies de better-auth est reproduit autour de `signInEmail` et
// `getSession` (chaque Set-Cookie renvoyé est écrit dans la réponse), comme dans
// `connexion-cookie-appareil.t80.test.ts`. Cas limites : panne qui lève une
// chaîne ou un objet ; cookie mal signé, illisible ou absent (connexion
// normale) ; ancienne session expirée (un seul Set-Cookie final, celui de la
// nouvelle) et panne pendant sa suppression par better-auth ; ancienne session
// pas prolongée quand la connexion échoue ensuite ; admin dans l'espace d'un
// client sur l'appareil ; `getSession` inchangé pour ses autres appelants.
// Aucune date fixe.
import { parseSetCookieHeader, toCookieOptions } from "better-auth/cookies";
import { ResponseCookies } from "next/dist/compiled/@edge-runtime/cookies";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { auditLog, sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";

const response = vi.hoisted(() => ({
  headers: new Headers(),
  store: null as unknown as { set: (...args: unknown[]) => unknown },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: (...args: unknown[]) => response.store.set(...args) }),
}));

const UNAVAILABLE = { ok: false, reason: "unavailable", message: fr["error.login.unavailable"] };

let f: AuthFixture;
let cookieName: string;
beforeEach(async () => {
  response.headers = new Headers();
  response.store = new ResponseCookies(response.headers) as unknown as typeof response.store;
  f = await createAuthFixture();
  cookieName = (await f.auth.$context).authCookies.sessionToken.name;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

function postAsNextCookies(headers: Headers | undefined) {
  const setCookie = headers?.get("set-cookie");
  if (!setCookie) return;
  for (const [name, attributes] of parseSetCookieHeader(setCookie)) {
    response.store.set(name, attributes.value, toCookieOptions(attributes));
  }
}
/** Comme le plugin nextCookies, même quand l'appel lève une erreur après avoir écrit (rien n'est écrit alors). */
function emulateNextCookies() {
  const api = f.auth.api as unknown as Record<"signInEmail" | "getSession", (args: unknown) => Promise<unknown>>;
  for (const name of ["signInEmail", "getSession"] as const) {
    const original = api[name].bind(f.auth.api);
    vi.spyOn(api, name).mockImplementation(async (args) => {
      const out = await original(args);
      const returned = (out as { headers?: unknown } | null)?.headers;
      if (returned instanceof Headers) postAsNextCookies(returned);
      return out;
    });
  }
  return api;
}
/** Lignes Set-Cookie finales de la réponse pour le cookie de session. */
const sessionLines = () => response.headers.getSetCookie().filter((c) => c.startsWith(`${cookieName}=`));
const valueOf = (line: string) => line.split(";")[0]!.slice(cookieName.length + 1);
const tokensOf = async (userId: string) =>
  (await f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId))).map((s) => s.token);
const allTokens = async () => (await f.handle.db.select({ token: sessions.token }).from(sessions)).map((s) => s.token);
const logged = () =>
  [console.error, console.warn]
    .flatMap((fn) => vi.mocked(fn).mock.calls.flat())
    .map((v) => (v instanceof Error ? `${v.message} ${String(v.stack)}` : typeof v === "object" ? JSON.stringify(v) : String(v)))
    .join("\n");

const pgliteOf = () => (f.handle.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
const RELECTURE = (q: string) => /"accounts"/.test(q) && / for share$/.test(q);
const DEVICE_READ = (q: string) => /^select .* from "sessions" where "sessions"\."token" = /.test(q);

/** Après la relecture du mot de passe, `match` lève `failure()` (au plus `times` fois). */
function breakAfterRelecture(match: (q: string, params: unknown) => boolean, failure: () => unknown, times = 1) {
  const client = pgliteOf();
  const query = client.query.bind(client);
  const hits = { n: 0 };
  let after = false;
  vi.spyOn(client, "query").mockImplementation(async (...args) => {
    const text = String(args[0]);
    if (after && hits.n < times && match(text, args[1])) {
      hits.n++;
      throw failure();
    }
    const out = await query(...args);
    if (RELECTURE(text)) after = true;
    return out;
  });
  return { hits, repair: () => vi.mocked(client.query).mockRestore() };
}

/** Cookie de session réel (signé) de `headers`, valeur décodée : « jeton.signature ». */
const signedValue = (headers: Headers) => {
  const pair = headers.get("cookie")!.split("; ").find((c) => c.startsWith(`${cookieName}=`))!;
  return decodeURIComponent(pair.slice(cookieName.length + 1));
};

describe("QA T80b — panne quand better-auth relit la session de l'appareil", () => {
  it.each([
    ["une chaîne", () => "base partie"],
    ["un objet qui n'est pas une Error", () => ({ code: "57P01", detail: "terminating connection" })],
    ["une Error sans message", () => new Error()],
  ])("panne qui lève %s : « réessayez », aucune session de plus, ancienne gardée, un seul cookie final vide et expiré", async (_label, failure) => {
    const headers = await f.login("a", "203.0.113.200");
    const before = await allTokens();
    expect(before).toHaveLength(1);
    emulateNextCookies();
    const down = breakAfterRelecture(DEVICE_READ, failure);
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.201", headers });
    expect(down.hits.n).toBe(1);
    expect(result).toEqual(UNAVAILABLE);
    down.repair();
    expect(await allTokens()).toEqual(before);
    const lines = sessionLines();
    expect(lines).toHaveLength(1);
    expect(valueOf(lines[0]!)).toBe("");
    expect(lines[0]).toMatch(/Max-Age=0/i);
    // L'ancienne session de l'appareil reste utilisable (elle n'a pas été fermée).
    expect((await f.service.getSession(headers))?.user.id).toBe(f.ids.userA);
    const text = logged();
    for (const t of before) expect(text).not.toContain(t);
    expect(text).not.toMatch(/session (retirée|supprimée)/);
  });

  it("panne puis nouvel essai, base revenue : connexion, une seule session (l'ancienne est fermée)", async () => {
    const headers = await f.login("a", "203.0.113.202");
    const [old] = await allTokens();
    const down = breakAfterRelecture(DEVICE_READ, () => new Error("connexion perdue"));
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.203", headers })).toEqual(UNAVAILABLE);
    down.repair();
    response.headers = new Headers();
    response.store = new ResponseCookies(response.headers) as unknown as typeof response.store;
    emulateNextCookies();
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.203", headers })).toMatchObject({ ok: true });
    const after = await allTokens();
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(old);
    const lines = sessionLines();
    expect(lines).toHaveLength(1);
    expect(valueOf(lines[0]!)).not.toBe("");
    expect((await f.service.getSession(requestHeadersFrom(response.headers)))?.user.id).toBe(f.ids.userA);
  });

  it("ancienne session à prolonger, puis fermeture en panne : « réessayez », l'ancienne n'a pas été prolongée", async () => {
    const headers = await f.login("a", "203.0.113.204");
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    const expiresAt = new Date(old.getTime() + 7 * 24 * 3600 * 1000);
    await f.handle.db.update(sessions).set({ updatedAt: old, expiresAt }).where(eq(sessions.userId, f.ids.userA));
    const [before] = await f.handle.db.select().from(sessions);
    emulateNextCookies();
    const down = breakAfterRelecture((q) => /^delete from "sessions" where "sessions"\."id"/.test(q), () => new Error("connexion perdue"));
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.205", headers })).toEqual(UNAVAILABLE);
    expect(down.hits.n).toBe(1);
    down.repair();
    const rows = await f.handle.db.select().from(sessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token).toBe(before!.token);
    expect(rows[0]!.expiresAt.getTime()).toBe(expiresAt.getTime());
    expect(rows[0]!.updatedAt.getTime()).toBe(old.getTime());
    // Aucun cookie de l'ancienne session réécrit dans la réponse.
    expect(response.headers.getSetCookie().join("\n")).not.toContain(before!.token);
  });
});

describe("QA T80b — cookie de l'appareil absent, invalide ou expiré : connexion normale", () => {
  it("pas de cookie : connexion, un seul Set-Cookie de session (celui de better-auth), non vide, utilisable", async () => {
    const api = emulateNextCookies();
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.210" })).toMatchObject({ ok: true, home: "/ecrans" });
    expect(api.getSession).toHaveBeenCalledTimes(1);
    const lines = sessionLines();
    expect(lines).toHaveLength(1);
    expect(valueOf(lines[0]!)).not.toBe("");
    expect(await allTokens()).toHaveLength(1);
  });

  it("cookie avec le vrai jeton de B mais une signature fausse : connexion de A, la session de B n'est PAS fermée", async () => {
    const ofB = await f.login("b", "203.0.113.211");
    const [tokenB] = await tokensOf(f.ids.userB);
    const forgedSig = "A".repeat(43) + "=";
    const forged = new Headers({ cookie: `${cookieName}=${encodeURIComponent(`${tokenB}.${forgedSig}`)}` });
    emulateNextCookies();
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.212", headers: forged })).toMatchObject({ ok: true });
    expect(await tokensOf(f.ids.userB)).toEqual([tokenB]);
    expect((await f.service.getSession(ofB))?.user.id).toBe(f.ids.userB);
    const lines = sessionLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(tokenB!);
    const session = await f.service.getSession(requestHeadersFrom(response.headers));
    expect(session?.user.id).toBe(f.ids.userA);
    expect(session?.client?.id).toBe(f.ids.A);
  });

  it.each([
    ["sans signature", (v: string) => v.slice(0, v.lastIndexOf("."))],
    ["signature tronquée", (v: string) => v.slice(0, -5)],
    ["encodage illisible (%E0%A4%A)", () => "%E0%A4%A"],
    ["valeur vide", () => ""],
    ["caractères étranges", () => "\"jeton\".=;=="],
  ])("cookie %s : connexion normale, une seule session, cookie final utilisable", async (_label, mangle) => {
    const real = await f.login("a", "203.0.113.213");
    const [oldToken] = await allTokens();
    const value = mangle(signedValue(real));
    const headers = new Headers({ cookie: `${cookieName}=${value}` });
    emulateNextCookies();
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.214", headers })).toMatchObject({ ok: true });
    // L'ancienne n'est pas reconnue (cookie invalide) : elle reste, la nouvelle s'ajoute.
    const after = await allTokens();
    expect(after).toContain(oldToken);
    expect(after).toHaveLength(2);
    const lines = sessionLines();
    expect(lines).toHaveLength(1);
    expect(valueOf(lines[0]!)).not.toBe("");
    expect((await f.service.getSession(requestHeadersFrom(response.headers)))?.user.id).toBe(f.ids.userA);
  });

  it("ancienne session expirée en base : connexion, la ligne expirée est retirée, un seul Set-Cookie final pour la nouvelle session", async () => {
    const headers = await f.login("a", "203.0.113.215");
    const [expired] = await allTokens();
    await f.handle.db.update(sessions).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(sessions.token, expired!));
    const api = emulateNextCookies();
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.216", headers });
    expect(result).toMatchObject({ ok: true, userId: f.ids.userA });
    if (!result.ok) throw new Error("connexion refusée");
    // better-auth a bien expiré le cookie en relisant l'ancienne session…
    const read = await (vi.mocked(api.getSession).mock.results[0]!.value as Promise<{ headers: Headers }>);
    expect(read.headers.getSetCookie().some((c) => c.startsWith(`${cookieName}=;`))).toBe(true);
    // … mais le navigateur ne reçoit qu'un en-tête pour ce cookie : la nouvelle session.
    const lines = sessionLines();
    expect(lines).toHaveLength(1);
    expect(valueOf(lines[0]!)).not.toBe("");
    expect(lines[0]).not.toMatch(/Max-Age=0/i);
    const after = await allTokens();
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(expired);
    expect(lines[0]).toContain(encodeURIComponent(after[0]!).slice(0, 10));
    // Mêmes attributs que le cookie posé par better-auth à la création.
    const created = result.headers.getSetCookie().find((c) => c.startsWith(`${cookieName}=`))!;
    expect(valueOf(lines[0]!)).toBe(valueOf(created));
    for (const attr of [/Path=\//i, /HttpOnly/i, /SameSite=Lax/i]) {
      expect(created).toMatch(attr);
      expect(lines[0]).toMatch(attr);
    }
    expect((await f.service.getSession(requestHeadersFrom(response.headers)))?.user.id).toBe(f.ids.userA);
  });

  it("ancienne session expirée et sa suppression par better-auth en panne : « réessayez », aucune nouvelle session, cookie final vide", async () => {
    const headers = await f.login("a", "203.0.113.217");
    const [expired] = await allTokens();
    await f.handle.db.update(sessions).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(sessions.token, expired!));
    emulateNextCookies();
    const down = breakAfterRelecture(
      (q, params) => /^delete from "sessions"/.test(q) && JSON.stringify(params ?? []).includes(expired!),
      () => new Error("connexion perdue"),
    );
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.218", headers })).toEqual(UNAVAILABLE);
    expect(down.hits.n).toBe(1);
    down.repair();
    expect(await allTokens()).toEqual([expired]);
    const lines = sessionLines();
    expect(lines).toHaveLength(1);
    expect(valueOf(lines[0]!)).toBe("");
    expect(lines[0]).toMatch(/Max-Age=0/i);
  });
});

describe("QA T80b — admin dans l'espace d'un client sur l'appareil", () => {
  const actAsA = async (headers: Headers) => {
    const previous = (await f.service.getSession(headers))!;
    await f.handle.db.update(sessions).set({ actingAsClientId: f.ids.A }).where(eq(sessions.id, previous.sessionId));
    return previous;
  };

  it("l'admin se reconnecte : espace fermé et tracé, ancienne session fermée, cookie final = nouvelle session hors espace", async () => {
    const headers = await f.login("admin", "203.0.113.220");
    const previous = await actAsA(headers);
    emulateNextCookies();
    expect(await f.service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: "203.0.113.221", headers })).toMatchObject({
      ok: true,
      home: "/admin",
    });
    const rows = await f.handle.db.select().from(sessions);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).not.toBe(previous.sessionId);
    expect(rows[0]!.actingAsClientId).toBeNull();
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "space.close"))).toHaveLength(1);
    const lines = sessionLines();
    expect(lines).toHaveLength(1);
    const session = await f.service.getSession(requestHeadersFrom(response.headers));
    expect(session?.user.id).toBe(f.ids.admin);
    expect(session?.actingAs).toBe(false);
    expect(await f.service.getSession(headers)).toBeNull();
  });

  it("le gérant de B se connecte sur l'appareil de l'admin (dans l'espace de A) : cookie final de B, jamais l'espace de A", async () => {
    const headers = await f.login("admin", "203.0.113.222");
    await actAsA(headers);
    emulateNextCookies();
    expect(await f.service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: "203.0.113.223", headers })).toMatchObject({
      ok: true,
      home: "/ecrans",
    });
    expect(await tokensOf(f.ids.admin)).toEqual([]);
    const lines = sessionLines();
    expect(lines).toHaveLength(1);
    const session = await f.service.getSession(requestHeadersFrom(response.headers));
    expect(session?.user.id).toBe(f.ids.userB);
    expect(session?.client?.id).toBe(f.ids.B);
    expect(session?.actingAs).toBe(false);
  });

  it("admin dans l'espace de A, relecture de sa session par better-auth en panne : « réessayez », espace toujours ouvert (rien fermé), aucune session de plus", async () => {
    const headers = await f.login("admin", "203.0.113.224");
    const previous = await actAsA(headers);
    emulateNextCookies();
    const down = breakAfterRelecture(DEVICE_READ, () => "base partie");
    expect(await f.service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: "203.0.113.225", headers })).toEqual(UNAVAILABLE);
    down.repair();
    const rows = await f.handle.db.select().from(sessions);
    expect(rows.map((r) => r.id)).toEqual([previous.sessionId]);
    expect(rows[0]!.actingAsClientId).toBe(f.ids.A);
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "space.close"))).toHaveLength(0);
  });
});

describe("QA T80b — getSession inchangé pour ses autres appelants", () => {
  it("base en panne : getSession répond « pas de session » (ne lève pas)", async () => {
    const headers = await f.login("a", "203.0.113.230");
    const client = pgliteOf();
    vi.spyOn(client, "query").mockRejectedValue(new Error("connexion perdue"));
    await expect(f.service.getSession(headers)).resolves.toBeNull();
  });

  it("panne qui lève une chaîne : getSession répond « pas de session »", async () => {
    const headers = await f.login("a", "203.0.113.231");
    const client = pgliteOf();
    vi.spyOn(client, "query").mockImplementation(() => Promise.reject("base partie"));
    await expect(f.service.getSession(headers)).resolves.toBeNull();
  });

  it("session à prolonger : getSession la prolonge toujours (pas de disableRefresh hors connexion)", async () => {
    const headers = await f.login("a", "203.0.113.232");
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    const expiresAt = new Date(old.getTime() + 7 * 24 * 3600 * 1000);
    await f.handle.db.update(sessions).set({ updatedAt: old, expiresAt }).where(eq(sessions.userId, f.ids.userA));
    expect((await f.service.getSession(headers))?.user.id).toBe(f.ids.userA);
    const [row] = await f.handle.db.select().from(sessions);
    expect(row!.expiresAt.getTime()).toBeGreaterThan(expiresAt.getTime());
  });
});
