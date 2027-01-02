// T79b QA — base en panne pendant la connexion, cas limites : l'essai reste
// compté par le limiteur (une panne ne donne pas d'essais en plus), la session
// déjà ouverte sur l'appareil n'est pas touchée, deux connexions en même temps,
// e-mail inconnu, anglais, et un journal sans jeton même quand l'erreur de la
// base cite la requête et ses valeurs. Pannes injectées dans la base PGlite,
// vraie connexion better-auth.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { accounts, sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { LOGIN_LIMITS } from "./login-rate-limit";

let f: AuthFixture;
beforeEach(async () => {
  f = await createAuthFixture();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const UNAVAILABLE = { ok: false, reason: "unavailable", message: fr["error.login.unavailable"] };
const INVALID = { ok: false, reason: "invalid", message: fr["error.login.invalid"] };
const pglite = () => (f.handle.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
const tokensOf = async (userId: string) =>
  (await f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId))).map((s) => s.token);
const signIn = (over: { email?: string; password?: string; ip?: string; locale?: "fr" | "en"; headers?: Headers } = {}) =>
  f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.120", ...over });

const QUERIES = {
  relecture: (q: string) => /"accounts"/.test(q) && / for share$/.test(q),
  avant: (q: string) => /"accounts"/.test(q) && /"users"/.test(q) && !/ for share$/.test(q),
  suppression: (q: string) => /^delete from "sessions"/.test(q),
};
/**
 * Requêtes visées en panne (`times` fois chacune, toujours si Infinity). L'erreur
 * reprend la requête et ses valeurs, comme certains pilotes le font.
 */
function breakDown(which: (keyof typeof QUERIES)[], times = 1) {
  const client = pglite();
  const query = client.query.bind(client);
  const failures: Record<string, number> = {};
  vi.spyOn(client, "query").mockImplementation((...args) => {
    const text = String(args[0]);
    const hit = which.find((w) => QUERIES[w](text) && (failures[w] ?? 0) < times);
    if (hit) {
      failures[hit] = (failures[hit] ?? 0) + 1;
      return Promise.reject(new Error(`connexion perdue pendant ${text} avec ${JSON.stringify(args[1] ?? [])}`));
    }
    return query(...args);
  });
  return {
    failures,
    repair: () => vi.mocked(client.query).mockRestore(),
  };
}
const logged = () =>
  [console.error, console.warn, console.log]
    .flatMap((fn) => vi.mocked(fn).mock.calls.flat())
    .map((v) => (v instanceof Error ? `${v.message} ${String(v.stack)}` : typeof v === "string" ? v : JSON.stringify(v)))
    .join("\n");

describe("T79b QA — l'essai en panne reste compté par le limiteur", () => {
  it(`${LOGIN_LIMITS.perEmailAndIp} pannes de suite (relecture) : la tentative suivante est bloquée, même avec la base revenue et le bon mot de passe`, async () => {
    const down = breakDown(["relecture"], Infinity);
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp; i++) expect(await signIn()).toEqual(UNAVAILABLE);
    down.repair();
    const after = await signIn();
    expect(after).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(await tokensOf(f.ids.userA)).toEqual([]);
  });

  it(`${LOGIN_LIMITS.perEmailAndIp} pannes de suite (lecture d'avant) : de même bloqué ensuite`, async () => {
    const down = breakDown(["avant"], Infinity);
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp; i++) expect(await signIn()).toEqual(UNAVAILABLE);
    down.repair();
    expect(await signIn()).toMatchObject({ ok: false, reason: "rate_limited" });
  });

  it("mauvais mots de passe puis une panne : la panne ne remet pas le compteur à zéro", async () => {
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp - 1; i++) expect(await signIn({ password: "pas-le-bon-mot-de-passe" })).toEqual(INVALID);
    const down = breakDown(["relecture"]);
    expect(await signIn()).toEqual(UNAVAILABLE);
    down.repair();
    expect(await signIn()).toMatchObject({ ok: false, reason: "rate_limited" });
  });

  it("témoin : une panne puis une connexion réussie depuis la même adresse ne bloque rien", async () => {
    const down = breakDown(["relecture"]);
    expect(await signIn()).toEqual(UNAVAILABLE);
    down.repair();
    expect(await signIn()).toMatchObject({ ok: true, userId: f.ids.userA });
  });
});

describe("T79b QA — ce que la panne ne doit pas toucher", () => {
  it("session déjà ouverte sur l'appareil : une nouvelle connexion en panne ne la ferme pas", async () => {
    const headers = await f.login("a", "203.0.113.121");
    const before = await tokensOf(f.ids.userA);
    expect(before).toHaveLength(1);
    breakDown(["relecture"]);
    expect(await signIn({ headers })).toEqual(UNAVAILABLE);
    expect(await tokensOf(f.ids.userA)).toEqual(before);
    expect(await f.service.getSession(headers)).toMatchObject({ user: { id: f.ids.userA } });
  });

  it("session d'un autre client ouverte sur l'appareil : intacte après la panne de A", async () => {
    const headersB = await f.login("b", "203.0.113.122");
    const tokensB = await tokensOf(f.ids.userB);
    breakDown(["relecture"]);
    expect(await signIn({ headers: headersB })).toEqual(UNAVAILABLE);
    expect(await tokensOf(f.ids.userB)).toEqual(tokensB);
    expect(await tokensOf(f.ids.userA)).toEqual([]);
  });

  it("deux connexions de A en même temps, une seule tombe sur la panne : seule celle qui a réussi garde sa session", async () => {
    breakDown(["relecture"]);
    const results = await Promise.all([signIn({ ip: "203.0.113.123" }), signIn({ ip: "203.0.113.124" })]);
    const ok = results.filter((r) => r.ok);
    expect(ok).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([UNAVAILABLE]);
    const kept = await tokensOf(f.ids.userA);
    expect(kept).toHaveLength(1);
    const okResult = ok[0]!;
    if (!okResult.ok) throw new Error("impossible");
    expect(await f.service.getSession(requestHeadersFrom(okResult.headers))).toMatchObject({ user: { id: f.ids.userA } });
  });
});

describe("T79b QA — messages", () => {
  it("lecture d'avant en panne, e-mail inconnu : même message que pour un compte existant (rien n'est révélé)", async () => {
    breakDown(["avant"]);
    const unknown = await signIn({ email: "personne@inconnu.example.com", ip: "203.0.113.125" });
    breakDown(["avant"]);
    const known = await signIn({ ip: "203.0.113.126" });
    expect(unknown).toEqual(UNAVAILABLE);
    expect(known).toEqual(unknown);
  });

  it("lecture d'avant en panne, en anglais : message anglais", async () => {
    breakDown(["avant"]);
    expect(await signIn({ locale: "en" })).toEqual({ ok: false, reason: "unavailable", message: en["error.login.unavailable"] });
  });

  it("e-mail en majuscules et espaces : même message « réessayez »", async () => {
    breakDown(["relecture"]);
    expect(await signIn({ email: `  ${EMAILS.a.toUpperCase()}  ` })).toEqual(UNAVAILABLE);
    expect(await tokensOf(f.ids.userA)).toEqual([]);
  });

  it("mauvais mot de passe pendant une panne de la relecture : refus ordinaire (la relecture n'a pas lieu)", async () => {
    const down = breakDown(["relecture"]);
    expect(await signIn({ password: "pas-le-bon-mot-de-passe" })).toEqual(INVALID);
    expect(down.failures).toEqual({});
  });
});

describe("T79b QA — journal sans jeton ni mot de passe, même si l'erreur de la base cite la requête", () => {
  it.each([
    [["relecture"] as const],
    [["avant"] as const],
    [["relecture", "suppression"] as const],
  ])("panne de %j", async (which) => {
    const down = breakDown([...which]);
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(Object.keys(down.failures).sort()).toEqual([...which].sort());
    const text = logged();
    expect(text).toContain("Connexion");
    expect(text).not.toContain("connexion perdue");
    expect(text).not.toContain(PASSWORDS.a);
    const all = (await f.handle.db.select({ token: sessions.token }).from(sessions)).map((s) => s.token);
    for (const token of all) expect(text).not.toContain(token);
  });

  it("panne de la suppression seule (mot de passe changé pendant la connexion) : réponse, pas d'erreur levée, pas de jeton au journal", async () => {
    // L'empreinte change entre la lecture d'avant et la relecture : la session doit être supprimée, et la suppression échoue.
    const client = pglite();
    const query = client.query.bind(client);
    let swapped = false;
    let deleteFailedWith = "";
    vi.spyOn(client, "query").mockImplementation(async (...args) => {
      const text = String(args[0]);
      if (QUERIES.relecture(text) && !swapped) {
        swapped = true;
        // Changement écrit par un autre onglet (empreinte seule : la fermeture des sessions est en panne elle aussi).
        const { hashPassword } = await import("./passwords");
        await f.handle.db
          .update(accounts)
          .set({ password: await hashPassword(f.auth, "Tout-nouveau-mot-de-passe-2026") })
          .where(eq(accounts.accountId, f.ids.userA));
      }
      if (QUERIES.suppression(text)) {
        deleteFailedWith = JSON.stringify(args[1] ?? []);
        throw new Error(`connexion perdue pendant ${text} avec ${deleteFailedWith}`);
      }
      return query(...args);
    });
    const result = await signIn();
    expect(swapped).toBe(true);
    expect(result).toMatchObject({ ok: false });
    expect(result).not.toMatchObject({ ok: true });
    const text = logged();
    expect(text).not.toContain(PASSWORDS.a);
    expect(text).not.toContain("connexion perdue");
    for (const token of await tokensOf(f.ids.userA)) expect(text).not.toContain(token);
  });
});
