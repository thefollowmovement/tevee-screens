// QA T80 — cookie de la session refusée et pannes après la relecture.
// La réponse de Next est simulée par la vraie classe de cookies de Next
// (`ResponseCookies`, celle de `cookies()` dans une action serveur) : on lit
// l'en-tête Set-Cookie final, tel que le navigateur le reçoit. Cas limites :
// cookie « Secure » (préfixe __Secure-, production), domaine et attributs
// conservés, plusieurs cookies dans un même en-tête, jamais la valeur au
// journal ; double panne à chaque étape ; compteur de tentatives remis à zéro
// seulement par une vraie connexion ; panne qui ne lève pas une Error ; panne
// lente ; admin dans l'espace d'un client sur l'appareil ; connexion normale
// inchangée (session valable). Aucune date fixe.
import { ResponseCookies } from "next/dist/compiled/@edge-runtime/cookies";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { auditLog, sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { LOGIN_LIMITS } from "./login-rate-limit";
import { expireResponseCookies } from "./session-cookie";

/** Réponse simulée : les cookies écrits par `cookies().set()` finissent dans ces en-têtes. */
const response = vi.hoisted(() => ({
  headers: new Headers(),
  store: null as unknown as { set: (...args: unknown[]) => unknown },
  broken: false,
  outside: false,
}));
vi.mock("next/headers", () => ({
  cookies: async () => {
    if (response.outside) throw new Error("`cookies` was called outside a request scope.");
    return {
      set: (...args: unknown[]) => {
        if (response.broken) throw new Error("Cookies can only be modified in a Server Action or Route Handler.");
        return response.store.set(...args);
      },
    };
  },
}));

function resetResponse() {
  response.headers = new Headers();
  response.store = new ResponseCookies(response.headers) as unknown as typeof response.store;
  response.broken = false;
  response.outside = false;
}

/** En-têtes Set-Cookie finaux de la réponse pour ce nom (attributs en minuscules). */
function finalCookies(name: string): { value: string; attrs: Map<string, string> }[] {
  return response.headers
    .getSetCookie()
    .filter((c) => c.startsWith(`${name}=`))
    .map((c) => {
      const [pair, ...rest] = c.split(";").map((p) => p.trim());
      const attrs = new Map<string, string>();
      for (const r of rest) {
        const [k, ...v] = r.split("=");
        attrs.set(k!.toLowerCase(), v.join("="));
      }
      return { value: pair!.slice(name.length + 1), attrs };
    });
}

const UNAVAILABLE = { ok: false, reason: "unavailable", message: fr["error.login.unavailable"] };
const errorsLogged = () =>
  [console.error, console.warn]
    .flatMap((fn) => vi.mocked(fn).mock.calls.flat())
    .map((v) => (v instanceof Error ? `${v.message} ${String(v.stack)}` : String(v)))
    .join("\n");

beforeEach(() => {
  resetResponse();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("QA T80 — expireResponseCookies, attributs conservés", () => {
  it("cookie __Secure- avec Secure, domaine, SameSite strict, Partitioned : remplacé par un cookie vide expiré, mêmes attributs", async () => {
    const setBy = new Headers();
    setBy.append(
      "set-cookie",
      "__Secure-tevee.session_token=jeton-secret.signature; Max-Age=604800; Domain=ecrans.example.com; Path=/; HttpOnly; Secure; SameSite=Strict; Partitioned",
    );
    // Comme better-auth (nextCookies) : le cookie est d'abord posé dans la réponse.
    response.store.set("__Secure-tevee.session_token", "jeton-secret.signature", {
      maxAge: 604800,
      domain: "ecrans.example.com",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      partitioned: true,
    });
    await expireResponseCookies(setBy);
    const written = finalCookies("__Secure-tevee.session_token");
    // Un seul en-tête pour ce nom : le dernier écrit remplace le premier.
    expect(written).toHaveLength(1);
    const [c] = written;
    expect(c!.value).toBe("");
    expect(c!.attrs.get("max-age")).toBe("0");
    expect(new Date(c!.attrs.get("expires")!).getTime()).toBeLessThanOrEqual(0);
    expect(c!.attrs.get("domain")).toBe("ecrans.example.com");
    expect(c!.attrs.get("path")).toBe("/");
    expect(c!.attrs.has("secure")).toBe(true);
    expect(c!.attrs.has("httponly")).toBe(true);
    expect(c!.attrs.get("samesite")?.toLowerCase()).toBe("strict");
    expect(c!.attrs.has("partitioned")).toBe(true);
    expect(response.headers.getSetCookie().join("\n")).not.toContain("jeton-secret");
  });

  it("plusieurs cookies dans le même en-tête (dont une date Expires avec virgule) : chacun expiré, chemin propre à chacun", async () => {
    const setBy = new Headers();
    setBy.append("set-cookie", "tevee.session_token=jeton-1; Path=/; HttpOnly; SameSite=Lax");
    setBy.append("set-cookie", "tevee.session_data=donnees-2; Expires=Wed, 21 Oct 2099 07:28:00 GMT; Path=/admin; HttpOnly");
    setBy.append("set-cookie", "tevee.dont_remember=true; Path=/; SameSite=Lax");
    await expireResponseCookies(setBy);
    for (const [name, path] of [
      ["tevee.session_token", "/"],
      ["tevee.session_data", "/admin"],
      ["tevee.dont_remember", "/"],
    ] as const) {
      const [c] = finalCookies(name);
      expect(c, name).toBeDefined();
      expect(c!.value).toBe("");
      expect(c!.attrs.get("max-age")).toBe("0");
      expect(c!.attrs.get("path")).toBe(path);
    }
    const all = response.headers.getSetCookie().join("\n");
    for (const v of ["jeton-1", "donnees-2", "2099"]) expect(all).not.toContain(v);
  });

  it("aucun Set-Cookie : cookies() n'est même pas appelé, rien n'est écrit", async () => {
    response.outside = true;
    await expect(expireResponseCookies(new Headers())).resolves.toBeUndefined();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("hors d'une requête Next : ne lève pas d'erreur", async () => {
    response.outside = true;
    const setBy = new Headers({ "set-cookie": "tevee.session_token=jeton-hors-requete; Path=/" });
    await expect(expireResponseCookies(setBy)).resolves.toBeUndefined();
  });

  it("écriture refusée (page rendue, pas une action) : ne lève pas d'erreur, journal avec le nom seul, jamais la valeur", async () => {
    response.broken = true;
    const setBy = new Headers({ "set-cookie": "tevee.session_token=jeton-tres-secret-123; Path=/; HttpOnly" });
    await expect(expireResponseCookies(setBy)).resolves.toBeUndefined();
    const text = errorsLogged();
    expect(text).toContain("tevee.session_token");
    expect(text).not.toContain("jeton-tres-secret-123");
  });
});

// --- Connexion complète (PGlite, vraie connexion better-auth) -----------------

const pgliteOf = (f: AuthFixture) => (f.handle.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
const RELECTURE = (q: string) => /"accounts"/.test(q) && / for share$/.test(q);
const DELETE_NEW = (q: string) => /^delete from "sessions" where "sessions"\."token"/.test(q);
const STEPS = {
  "lecture du compte de l'ancienne session": (q: string) => /^select .* from "users" left join "clients"/.test(q),
  "fermeture de l'ancienne session": (q: string) => /^delete from "sessions" where "sessions"\."id"/.test(q),
  "lecture du rôle": (q: string) => /^select "role" from "users"/.test(q),
} as const;
type Step = keyof typeof STEPS;

/** Panne injectée après la relecture : `failure` construit ce qui est levé (pas forcément une Error). */
function breakAfterRelecture(
  f: AuthFixture,
  options: { step: Step; times?: number; deleteFailures?: number; failure?: (q: string) => unknown; delayMs?: number },
) {
  const client = pgliteOf(f);
  const query = client.query.bind(client);
  const hits = { step: 0, delete: 0 };
  let afterRelecture = false;
  vi.spyOn(client, "query").mockImplementation(async (...args) => {
    const text = String(args[0]);
    if (afterRelecture && STEPS[options.step](text) && hits.step < (options.times ?? 1)) {
      hits.step++;
      if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
      throw options.failure ? options.failure(text) : new Error(`connexion perdue pendant ${text}`);
    }
    if (DELETE_NEW(text) && hits.delete < (options.deleteFailures ?? 0)) {
      hits.delete++;
      throw new Error(`connexion perdue pendant ${text}`);
    }
    const out = await query(...args);
    if (RELECTURE(text)) afterRelecture = true;
    return out;
  });
  return { hits, repair: () => vi.mocked(client.query).mockRestore() };
}

describe("QA T80 — connexion, cookie final vu par le navigateur", () => {
  let f: AuthFixture;
  let cookieName: string;
  beforeEach(async () => {
    f = await createAuthFixture();
    cookieName = (await f.auth.$context).authCookies.sessionToken.name;
  });
  afterEach(async () => {
    await f.close();
  });
  const tokensOf = async (userId: string) =>
    (await f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId))).map((s) => s.token);
  const signIn = (over: { ip?: string; headers?: Headers; password?: string; email?: string } = {}) =>
    f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.170", ...over });
  /** Comme le plugin nextCookies de better-auth : le cookie de la session est posé dans la réponse. */
  const postAsBetterAuth = (headers: Headers) => {
    for (const c of headers.getSetCookie()) {
      const [pair] = c.split(";");
      const name = pair!.slice(0, pair!.indexOf("="));
      response.store.set(name, pair!.slice(name.length + 1), { path: "/", httpOnly: true, sameSite: "lax", maxAge: 604800 });
    }
  };

  it("connexion normale : session valable avec le cookie renvoyé, une seule session, aucun cookie effacé par nous", async () => {
    const result = await signIn();
    expect(result).toMatchObject({ ok: true, userId: f.ids.userA, home: "/ecrans" });
    if (!result.ok) throw new Error("connexion refusée");
    expect(response.headers.getSetCookie()).toEqual([]);
    const set = result.headers.getSetCookie().find((c) => c.startsWith(`${cookieName}=`));
    expect(set).toBeDefined();
    expect(set).not.toMatch(/Max-Age=0/i);
    const session = await f.service.getSession(requestHeadersFrom(result.headers));
    expect(session?.user.id).toBe(f.ids.userA);
    expect(await tokensOf(f.ids.userA)).toHaveLength(1);
  });

  it("admin : connexion normale vers /admin, inchangée", async () => {
    expect(await f.service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: "203.0.113.171" })).toMatchObject({
      ok: true,
      home: "/admin",
    });
  });

  it.each(Object.keys(STEPS) as Step[])(
    "%s en panne, suppression de la session refusée deux fois : « réessayez », pas d'erreur levée, le cookie final est vide et expiré",
    async (step) => {
      const headers = await f.login("a", "203.0.113.172");
      const down = breakAfterRelecture(f, { step, deleteFailures: Infinity });
      // better-auth pose le cookie pendant signInEmail : simulé juste après lui, avant nos vérifications.
      const original = f.auth.api.signInEmail;
      vi.spyOn(f.auth.api, "signInEmail").mockImplementation((async (args: never) => {
        const out = (await (original as (a: never) => Promise<{ headers: Headers }>)(args));
        postAsBetterAuth(out.headers);
        return out;
      }) as never);
      const result = await signIn({ headers });
      expect(result).toEqual(UNAVAILABLE);
      expect(down.hits.step).toBe(1);
      expect(down.hits.delete).toBe(2);
      const written = finalCookies(cookieName);
      expect(written).toHaveLength(1);
      expect(written[0]!.value).toBe("");
      expect(written[0]!.attrs.get("max-age")).toBe("0");
      expect(written[0]!.attrs.get("path")).toBe("/");
      expect(written[0]!.attrs.has("httponly")).toBe(true);
      // Jetons restés en base (limite écrite) : ni dans la réponse ni au journal.
      const sent = response.headers.getSetCookie().join("\n");
      const text = errorsLogged();
      for (const token of await tokensOf(f.ids.userA)) {
        expect(sent).not.toContain(token);
        expect(text).not.toContain(token);
      }
    },
  );

  it("panne qui lève autre chose qu'une Error (chaîne) à la lecture du rôle : « réessayez », aucune session", async () => {
    breakAfterRelecture(f, { step: "lecture du rôle", failure: () => "base partie" });
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(await tokensOf(f.ids.userA)).toEqual([]);
    expect(finalCookies(cookieName)[0]?.value).toBe("");
  });

  it("panne lente (la base répond une erreur après un délai) : « réessayez », aucune session", async () => {
    breakAfterRelecture(f, { step: "lecture du rôle", delayMs: 300 });
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(await tokensOf(f.ids.userA)).toEqual([]);
  });

  it("4 pannes après la relecture puis une vraie connexion : le compteur repart de zéro", async () => {
    const down = breakAfterRelecture(f, { step: "lecture du rôle", times: LOGIN_LIMITS.perEmailAndIp - 1 });
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp - 1; i++) expect(await signIn()).toEqual(UNAVAILABLE);
    expect(await signIn()).toMatchObject({ ok: true });
    down.repair();
    // Remis à zéro : 5 mauvais mots de passe de plus sont encore jugés (pas bloqués).
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp; i++) {
      expect(await signIn({ password: "pas-le-bon-mot-de-passe" })).toMatchObject({ reason: "invalid" });
    }
    expect(await signIn()).toMatchObject({ reason: "rate_limited" });
  });

  it("5 pannes après la relecture : bloqué même avec le bon mot de passe, sans session, et le message n'est pas « identifiants incorrects »", async () => {
    breakAfterRelecture(f, { step: "fermeture de l'ancienne session", times: Infinity });
    const headers = await f.login("a", "203.0.113.173");
    resetResponse();
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp; i++) {
      const r = await signIn({ headers });
      expect(r).toEqual(UNAVAILABLE);
    }
    const blocked = await signIn({ headers });
    expect(blocked).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(blocked).not.toMatchObject({ message: fr["error.login.invalid"] });
  });

  it("admin dans l'espace d'un client sur l'appareil, fermeture de l'ancienne session en panne : « réessayez », espace fermé et tracé, nouvelle session retirée", async () => {
    const headers = await f.login("admin", "203.0.113.174");
    const previous = (await f.service.getSession(headers))!;
    await f.handle.db.update(sessions).set({ actingAsClientId: f.ids.A }).where(eq(sessions.id, previous.sessionId));
    const before = await tokensOf(f.ids.admin);
    breakAfterRelecture(f, { step: "fermeture de l'ancienne session" });
    expect(await f.service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: "203.0.113.175", headers })).toEqual(UNAVAILABLE);
    expect(await tokensOf(f.ids.admin)).toEqual(before);
    const [row] = await f.handle.db.select({ acting: sessions.actingAsClientId }).from(sessions).where(eq(sessions.id, previous.sessionId));
    expect(row?.acting).toBeNull();
    const audits = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "space.close"));
    expect(audits).toHaveLength(1);
  });

  it("panne pour A : B, connecté sur un autre appareil, garde sa session et peut s'en servir", async () => {
    const headersB = await f.login("b", "203.0.113.176");
    breakAfterRelecture(f, { step: "lecture du rôle" });
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect((await f.service.getSession(headersB))?.user.id).toBe(f.ids.userB);
  });

  it("e-mail en majuscules et espaces : même comportement en panne (« réessayez », aucune session)", async () => {
    breakAfterRelecture(f, { step: "lecture du rôle" });
    expect(await signIn({ email: `  ${EMAILS.a.toUpperCase()}  ` })).toEqual(UNAVAILABLE);
    expect(await tokensOf(f.ids.userA)).toEqual([]);
  });
});

describe("QA T80 — panne pendant la lecture de l'ancienne session par better-auth", () => {
  // Première requête après la relecture : better-auth cherche la session de
  // l'appareil par son jeton. docs/decisions.md (T80) : « lecture de
  // l'ancienne session de l'appareil » en panne → « Réessayez dans un instant ».
  let f: AuthFixture;
  beforeEach(async () => {
    f = await createAuthFixture();
  });
  afterEach(async () => {
    await f.close();
  });

  it("base en panne quand better-auth relit la session de l'appareil : « réessayez », pas de session de plus, cookie effacé", async () => {
    const headers = await f.login("a", "203.0.113.180");
    const before = (await f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, f.ids.userA))).map((s) => s.token);
    expect(before).toHaveLength(1);
    const client = pgliteOf(f);
    const query = client.query.bind(client);
    let afterRelecture = false;
    let hit = 0;
    vi.spyOn(client, "query").mockImplementation(async (...args) => {
      const text = String(args[0]);
      if (afterRelecture && hit === 0 && /^select .* from "sessions" where "sessions"\."token" = /.test(text)) {
        hit++;
        throw new Error("connexion perdue pendant la lecture de la session de l'appareil");
      }
      const out = await query(...args);
      if (RELECTURE(text)) afterRelecture = true;
      return out;
    });
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.181", headers });
    expect(hit).toBe(1);
    expect(result).toEqual(UNAVAILABLE);
    const after = (await f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, f.ids.userA))).map((s) => s.token);
    // Jamais deux sessions ouvertes pour une seule connexion (« il n'en reste qu'une »).
    expect(after.filter((t) => !before.includes(t))).toEqual([]);
    expect(response.headers.getSetCookie().some((c) => /^tevee\.session_token=;/.test(c) && /Max-Age=0/i.test(c))).toBe(true);
  });
});
