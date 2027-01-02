// T79b — base injoignable pendant la connexion (lectures ajoutées par T78) :
// pas « identifiants incorrects » ni une page d'erreur, mais « réessayez dans
// un instant » ; la session à peine créée ne reste pas. Pannes injectées dans
// la base PGlite, vraie connexion better-auth.
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";

let f: AuthFixture;
beforeEach(async () => {
  f = await createAuthFixture();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const UNAVAILABLE = { ok: false, reason: "unavailable", message: fr["error.login.unavailable"] };
const pglite = () => (f.handle.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;
const sessionsOf = (userId: string) => f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId));
const signIn = (locale?: "fr" | "en", ip = "203.0.113.90") =>
  f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip, ...(locale ? { locale } : {}) });

/** Requêtes en panne (une fois chacune) : relecture sous verrou, lecture d'avant, suppression de la session. */
const QUERIES = {
  relecture: (q: string) => /"accounts"/.test(q) && / for share$/.test(q),
  avant: (q: string) => /"accounts"/.test(q) && /"users"/.test(q) && !/ for share$/.test(q),
  suppression: (q: string) => /^delete from "sessions"/.test(q),
};
function breakDown(...which: (keyof typeof QUERIES)[]) {
  const query = pglite().query.bind(pglite());
  const failed: string[] = [];
  vi.spyOn(pglite(), "query").mockImplementation((...args) => {
    const text = String(args[0]);
    const hit = which.find((w) => QUERIES[w](text) && !failed.includes(w));
    if (hit) {
      failed.push(hit);
      return Promise.reject(new Error("connexion perdue"));
    }
    return query(...args);
  });
  return failed;
}

describe("T79b — base en panne pendant la connexion", () => {
  it("pendant la relecture du mot de passe : message « réessayez », aucune session ne reste", async () => {
    const failed = breakDown("relecture");
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(failed).toEqual(["relecture"]);
    expect(await sessionsOf(f.ids.userA)).toEqual([]);
    // Base revenue : la même personne se connecte normalement.
    vi.mocked(pglite().query).mockRestore();
    expect(await signIn()).toMatchObject({ ok: true, userId: f.ids.userA });
    expect(await sessionsOf(f.ids.userA)).toHaveLength(1);
  });

  it("en anglais : le message anglais, jamais « identifiants incorrects »", async () => {
    breakDown("relecture");
    const result = await signIn("en");
    expect(result).toEqual({ ok: false, reason: "unavailable", message: en["error.login.unavailable"] });
    expect(result).not.toMatchObject({ message: en["error.login.invalid"] });
  });

  it("avant la vérification (lecture de l'empreinte) : même message, aucune session créée", async () => {
    const verify = vi.spyOn((await f.auth.$context).password, "verify");
    const failed = breakDown("avant");
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(failed).toEqual(["avant"]);
    expect(verify).not.toHaveBeenCalled();
    expect(await sessionsOf(f.ids.userA)).toEqual([]);
  });

  it("relecture ET suppression en panne : réponse quand même, pas d'erreur levée", async () => {
    const failed = breakDown("relecture", "suppression");
    expect(await signIn()).toEqual(UNAVAILABLE);
    expect(failed).toEqual(["relecture", "suppression"]);
  });

  it("le journal ne contient ni le jeton de la session ni le mot de passe", async () => {
    breakDown("relecture", "suppression");
    await signIn();
    const logged = vi.mocked(console.error).mock.calls.flat().map(String).join("\n");
    expect(logged).toContain("Connexion");
    expect(logged).not.toContain(PASSWORDS.a);
    const tokens = (await f.handle.db.select({ token: sessions.token }).from(sessions)).map((s) => s.token);
    for (const token of tokens) expect(logged).not.toContain(token);
  });

  it("panne pour A : un autre client se connecte sans être touché", async () => {
    await f.login("b", "203.0.113.91");
    breakDown("relecture");
    expect(await signIn()).toEqual(UNAVAILABLE);
    const all = await f.handle.db.select({ userId: sessions.userId }).from(sessions);
    expect(all).toEqual([{ userId: f.ids.userB }]);
  });

  it("textes : français et anglais, sans jargon technique", () => {
    expect(fr["error.login.unavailable"]).toMatch(/Réessayez dans un instant\.$/);
    expect(en["error.login.unavailable"]).toMatch(/try again in a moment\.$/);
    for (const text of [fr["error.login.unavailable"], en["error.login.unavailable"]]) {
      expect(text).not.toMatch(/base|données|database|serveur|server|erreur \d|\d{3}|SQL|session/i);
    }
  });
});
