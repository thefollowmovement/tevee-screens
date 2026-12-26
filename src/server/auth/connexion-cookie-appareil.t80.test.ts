// T80, tour 2 — connexion sur un appareil qui a déjà un cookie de session.
// (1) better-auth relit la session de l'appareil après la création de la
//     nouvelle : s'il écrit un cookie en la lisant (cookie expiré quand elle
//     n'existe plus), le cookie de la nouvelle session doit rester le dernier
//     écrit dans la réponse, sinon la personne doit se connecter deux fois.
//     L'ancienne session n'est pas prolongée en passant.
// (2) Journal quand les deux suppressions de la session refusée échouent : il
//     dit que la session reste en base, jamais « retirée », jamais le jeton.
// La réponse de Next est la vraie classe de cookies de Next ; le plugin
// nextCookies de better-auth (hors de portée des simulations de Vitest) est
// reproduit autour des deux appels, comme il le fait : chaque Set-Cookie
// renvoyé est écrit dans la réponse.
import { parseSetCookieHeader, toCookieOptions } from "better-auth/cookies";
import { ResponseCookies } from "next/dist/compiled/@edge-runtime/cookies";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";

const response = vi.hoisted(() => ({
  headers: new Headers(),
  store: null as unknown as { set: (...args: unknown[]) => unknown },
  /** Chaque cookie écrit, dans l'ordre (la réponse ne garde que le dernier de chaque nom). */
  writes: [] as { name: string; value: string; maxAge: unknown }[],
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: (...args: unknown[]) => response.store.set(...args) }),
}));

let f: AuthFixture;
let cookieName: string;
beforeEach(async () => {
  response.headers = new Headers();
  const store = new ResponseCookies(response.headers) as unknown as typeof response.store;
  response.writes = [];
  response.store = {
    set: (...args) => {
      const [name, value, options] = args as [string, string, { maxAge?: number } | undefined];
      response.writes.push({ name, value, maxAge: options?.maxAge });
      return store.set(...args);
    },
  };
  f = await createAuthFixture();
  cookieName = (await f.auth.$context).authCookies.sessionToken.name;
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

/** Comme le plugin nextCookies : chaque Set-Cookie renvoyé par better-auth est écrit dans la réponse. */
function postAsNextCookies(headers: Headers | undefined) {
  const setCookie = headers?.get("set-cookie");
  if (!setCookie) return;
  for (const [name, attributes] of parseSetCookieHeader(setCookie)) {
    response.store.set(name, attributes.value, toCookieOptions(attributes));
  }
}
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
/** Cookie de session final de la réponse, tel que le navigateur le reçoit. */
function finalSessionCookie() {
  const lines = response.headers.getSetCookie().filter((c) => c.startsWith(`${cookieName}=`));
  expect(lines).toHaveLength(1);
  return lines[0]!;
}
const tokensOf = async (userId: string) =>
  (await f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId))).map((s) => s.token);

describe("T80 — le cookie de la nouvelle connexion reste le dernier écrit", () => {
  it("cookie d'une session qui n'existe plus sur l'appareil : better-auth l'expire en la relisant, la nouvelle session reste utilisable", async () => {
    const stale = await f.login("a", "203.0.113.190");
    await f.handle.db.delete(sessions).where(eq(sessions.userId, f.ids.userA));
    const api = emulateNextCookies();
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.191", headers: stale });
    expect(result).toMatchObject({ ok: true, userId: f.ids.userA });
    // La relecture de l'ancienne session a bien écrit un cookie expiré (le défaut d'avant T80)…
    expect(api.getSession).toHaveBeenCalled();
    const [created, expired, restored, ...others] = response.writes.filter((w) => w.name === cookieName);
    expect(expired).toEqual({ name: cookieName, value: "", maxAge: 0 });
    expect(restored).toEqual(created);
    expect(others).toEqual([]);
    // … mais le dernier écrit est celui de la nouvelle session.
    const cookie = finalSessionCookie();
    expect(cookie).not.toMatch(/Max-Age=0/i);
    expect(cookie.split(";")[0]).not.toBe(`${cookieName}=`);
    const session = await f.service.getSession(requestHeadersFrom(response.headers));
    expect(session?.user.id).toBe(f.ids.userA);
    expect(await tokensOf(f.ids.userA)).toHaveLength(1);
  });

  it("session encore valable sur l'appareil (à prolonger) : pas prolongée, fermée ; le cookie final est celui de la nouvelle", async () => {
    const previous = await f.login("a", "203.0.113.192");
    // Ancienne session vieille de deux jours : better-auth la prolongerait (cookie de l'ancienne réécrit).
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    await f.handle.db
      .update(sessions)
      .set({ updatedAt: old, expiresAt: new Date(old.getTime() + 7 * 24 * 3600 * 1000) })
      .where(eq(sessions.userId, f.ids.userA));
    const [before] = await tokensOf(f.ids.userA);
    emulateNextCookies();
    const client = (f.handle.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
    const queries = vi.spyOn(client, "query");
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.193", headers: previous });
    expect(result).toMatchObject({ ok: true });
    // Pas prolongée (T81) : ni écrite en base, ni son cookie renvoyé, même un instant.
    const texts = queries.mock.calls.map(([text]) => String(text));
    expect(texts.some((t) => /^delete from "sessions"/.test(t))).toBe(true);
    expect(texts.filter((t) => /^update "sessions"/.test(t))).toEqual([]);
    expect(response.writes.filter((w) => w.value.includes(before!))).toEqual([]);
    expect(response.writes.filter((w) => w.name === cookieName)).toHaveLength(1);
    const after = await tokensOf(f.ids.userA);
    expect(after).toHaveLength(1);
    expect(after[0]).not.toBe(before);
    expect(finalSessionCookie()).not.toContain(before!);
    expect((await f.service.getSession(requestHeadersFrom(response.headers)))?.user.id).toBe(f.ids.userA);
  });

  it("autre client connecté sur l'appareil : sa session est fermée, le cookie final ouvre l'espace de A, jamais celui de B", async () => {
    const ofB = await f.login("b", "203.0.113.194");
    emulateNextCookies();
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.195", headers: ofB })).toMatchObject({ ok: true });
    expect(await tokensOf(f.ids.userB)).toEqual([]);
    const session = await f.service.getSession(requestHeadersFrom(response.headers));
    expect(session?.user.id).toBe(f.ids.userA);
    expect(session?.client?.id).toBe(f.ids.A);
  });
});

describe("T80 — journal quand la session refusée reste en base", () => {
  const pglite = () => (f.handle.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
  it("relecture en panne et deux suppressions refusées : « reste en base », jamais « retirée » ni le jeton", async () => {
    const client = pglite();
    const query = client.query.bind(client);
    vi.spyOn(client, "query").mockImplementation(async (...args) => {
      const text = String(args[0]);
      if ((/"accounts"/.test(text) && / for share$/.test(text)) || /^delete from "sessions" where "sessions"\."token"/.test(text)) {
        throw new Error(`connexion perdue pendant ${text}`);
      }
      return query(...args);
    });
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.196" })).toEqual({
      ok: false,
      reason: "unavailable",
      message: fr["error.login.unavailable"],
    });
    vi.mocked(client.query).mockRestore();
    const left = await tokensOf(f.ids.userA);
    expect(left).toHaveLength(1);
    const text = vi.mocked(console.error).mock.calls.flat().map(String).join("\n");
    expect(text).toContain("reste en base");
    expect(text).not.toMatch(/session (retirée|supprimée)/);
    expect(text).not.toContain(left[0]!);
    expect(text).not.toContain(PASSWORDS.a);
  });
});
