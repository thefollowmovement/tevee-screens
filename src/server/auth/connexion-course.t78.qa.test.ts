// QA T78 — mot de passe changé pendant une connexion : ce que la course donne
// sur un VRAI PostgreSQL (plusieurs connexions, changement pas encore
// enregistré), et les bords côté PGlite. On attend des états de la base
// (verrou posé), jamais une durée.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { clients, sessions, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { createAuth, type Auth } from "./better-auth";
import { upsertAdmin } from "./bootstrap";
import { storePasswordHash } from "./password-storage";
import { hashPassword } from "./passwords";
import { createAuthService, LOGIN_ERROR, type AuthService } from "./session";

const OLD = "ancien-mot-de-passe-2026";
const NEW = "Nouveau-mot-de-passe-2026";
const REFUSED = { ok: false, reason: "invalid", message: LOGIN_ERROR };

/** Exécute `during` une seule fois, juste après la vérification réussie d'un mot de passe. */
async function afterNextVerification(auth: Auth, during: () => Promise<unknown>) {
  const { password } = await auth.$context;
  const verify = password.verify.bind(password);
  vi.spyOn(password, "verify").mockImplementationOnce(async (input) => {
    const ok = await verify(input);
    expect(ok).toBe(true);
    await during();
    return ok;
  });
}

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!POSTGRES_BIN)("QA T78 — vrai PostgreSQL : changement commencé, pas encore enregistré", () => {
  let pg: PostgresReel;
  let handle: DatabaseHandle;
  let auth: Auth;
  let service: AuthService;
  let userId: string;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-78");
    await pg.creerBase("course");
    handle = createDatabase(pg.url("course"));
    await handle.migrate();
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [user] = await handle.db
      .insert(users)
      .values({ email: EMAILS.a, name: "Gérant A", role: "client", clientId: client!.id })
      .returning();
    userId = user!.id;
    auth = createAuth(handle.db, { baseURL: "http://localhost:3000" });
  }, 120_000);
  afterAll(async () => {
    await handle?.close();
    await pg?.arreter();
  }, 60_000);
  beforeEach(async () => {
    service = createAuthService({ db: handle.db, auth });
    await storePasswordHash(handle.db, userId, await hashPassword(auth, OLD));
  });

  const login = (password: string, ip = "203.0.113.50") => service.signIn({ email: EMAILS.a, password, ip });
  const open = () => handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId));

  /** Changement arrêté juste avant son enregistrement : empreinte écrite, sessions déjà fermées. */
  async function startChange() {
    const hash = await hashPassword(auth, NEW);
    let finish!: (how: "commit" | "rollback") => void;
    const decision = new Promise<"commit" | "rollback">((resolve) => (finish = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = handle.db
      .transaction(async (tx) => {
        await storePasswordHash(tx, userId, hash);
        ready();
        if ((await decision) === "rollback") throw new Error("abandon");
      })
      .catch((error: Error) => expect(error.message).toBe("abandon"));
    await Promise.race([started, done]);
    return async (how: "commit" | "rollback") => {
      finish(how);
      await done;
    };
  }
  /** Attend que la connexion soit arrêtée sur un verrou ; false si elle a répondu avant. */
  async function blockedOnLock(login: Promise<unknown>): Promise<boolean> {
    let answered = false;
    void login.finally(() => (answered = true)).catch(() => undefined);
    for (;;) {
      const [row] = await handle.db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      ) as unknown as { n: number }[];
      if (row!.n > 0) return true;
      if (answered) return false;
    }
  }

  it.each([
    ["enregistré ensuite : connexion refusée, aucune session", "commit"],
    ["abandonné ensuite : l'ancien mot de passe vaut toujours, connexion acceptée", "rollback"],
  ] as const)("%s", async (_what, how) => {
    let end!: (how: "commit" | "rollback") => Promise<void>;
    await afterNextVerification(auth, async () => {
      end = await startChange();
    });
    const answer = login(OLD);
    // La session existe déjà quand la connexion attend : le changement ne l'a pas vue.
    expect(await blockedOnLock(answer)).toBe(true);
    expect(await open()).toHaveLength(1);
    await end(how);
    if (how === "commit") expect(await answer).toEqual(REFUSED);
    else expect(await answer).toMatchObject({ ok: true, userId });
    expect(await open()).toHaveLength(how === "commit" ? 0 : 1);
    expect((await login(how === "commit" ? NEW : OLD)).ok).toBe(true);
  }, 60_000);

  it("deux connexions en même temps avec l'ancien : les deux sont refusées", async () => {
    let end!: (how: "commit" | "rollback") => Promise<void>;
    const first = new Promise<void>((resolve, reject) => {
      void afterNextVerification(auth, async () => {
        end = await startChange();
        resolve();
      }).catch(reject);
    });
    const answers = [login(OLD, "203.0.113.51")];
    await first;
    // La seconde lit encore l'ancienne empreinte : le changement n'est pas enregistré.
    answers.push(login(OLD, "203.0.113.52"));
    expect(await blockedOnLock(answers[1]!)).toBe(true);
    while ((await open()).length < 2) await Promise.resolve();
    await end("commit");
    expect(await Promise.all(answers)).toEqual([REFUSED, REFUSED]);
    expect(await open()).toHaveLength(0);
  }, 60_000);

  it("connexions normales en même temps : toutes acceptées, elles ne se bloquent pas", async () => {
    const answers = await Promise.all([1, 2, 3, 4, 5].map((n) => login(OLD, `203.0.113.${60 + n}`)));
    expect(answers.every((a) => a.ok)).toBe(true);
    expect(await open()).toHaveLength(5);
  }, 60_000);
});

describe("QA T78 — bords (PGlite)", () => {
  let f: AuthFixture;
  beforeEach(async () => {
    f = await createAuthFixture();
  });
  afterEach(() => f.close());
  const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
  const resetA = () => f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: f.ids.userA });
  const all = () => f.handle.db.select({ userId: sessions.userId }).from(sessions);
  const pglite = () => (f.handle.db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client;

  it("le cookie posé pendant la connexion refusée n'ouvre rien ; la réponse n'en porte aucun", async () => {
    const real = f.auth.api.signInEmail;
    let given: Headers | undefined;
    vi.spyOn(f.auth.api, "signInEmail").mockImplementationOnce((async (input: Parameters<typeof real>[0]) => {
      const result = (await real(input)) as unknown as { headers: Headers };
      given = result.headers;
      return result;
    }) as never);
    await afterNextVerification(f.auth, resetA);
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.70" });
    expect(result).toEqual(REFUSED);
    expect(given!.getSetCookie().join()).toContain("session_token=");
    expect(await f.service.getSession(requestHeadersFrom(given!))).toBeNull();
  });

  it("autre client : sa session et sa connexion ne sont pas touchées par la course de A", async () => {
    await f.login("b", "203.0.113.71");
    await afterNextVerification(f.auth, resetA);
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.72" })).ok).toBe(false);
    expect(await all()).toEqual([{ userId: f.ids.userB }]);
    await f.login("b", "203.0.113.73");
    expect(await all()).toHaveLength(2);
  });

  it("relecture impossible (base en panne) : pas connecté, et aucune session ne reste", async () => {
    const query = pglite().query.bind(pglite());
    let failed = 0;
    vi.spyOn(pglite(), "query").mockImplementation((...args) => {
      if (/ for share$/.test(String(args[0])) && /"accounts"/.test(String(args[0]))) {
        failed += 1;
        return Promise.reject(new Error("connexion perdue"));
      }
      return query(...args);
    });
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.74" }).catch(() => "erreur");
    expect(failed).toBe(1);
    expect(result === "erreur" || !(result as { ok: boolean }).ok).toBe(true);
    expect(await all()).toEqual([]);
  });

  it("adresse avec majuscules et espaces : connexion normale, un seul calcul ; message anglais en cas de course", async () => {
    const verify = vi.spyOn((await f.auth.$context).password, "verify");
    const typed = `  ${EMAILS.a.toUpperCase()} `;
    expect((await f.service.signIn({ email: typed, password: PASSWORDS.a, ip: "203.0.113.75" })).ok).toBe(true);
    expect(verify).toHaveBeenCalledTimes(1);
    const wrong = await f.service.signIn({ email: typed, password: "pas-le-bon-mot", ip: "203.0.113.75", locale: "en" });
    vi.restoreAllMocks();
    await afterNextVerification(f.auth, resetA);
    expect(await f.service.signIn({ email: typed, password: PASSWORDS.a, ip: "203.0.113.75", locale: "en" })).toEqual(wrong);
    expect(await all()).toEqual([]);
  });

  it("l'empreinte est écrite AVANT la fermeture des sessions (ordre dont dépend la relecture)", async () => {
    const query = vi.spyOn(pglite(), "query");
    const hash = await hashPassword(f.auth, NEW);
    await storePasswordHash(f.handle.db, f.ids.userA, hash);
    const statements = query.mock.calls.map(([text]) => String(text));
    const written = statements.findIndex((s) => /^update "accounts"/.test(s));
    const closed = statements.findIndex((s) => /^delete from "sessions"/.test(s));
    expect(written).toBeGreaterThan(-1);
    expect(closed).toBeGreaterThan(written);
  });

  it("create-admin relancé deux fois pendant la connexion : seul le dernier mot de passe marche", async () => {
    await afterNextVerification(f.auth, async () => {
      await upsertAdmin(f.handle.db, { email: EMAILS.admin, password: "Intermediaire-2026-ok" });
      await upsertAdmin(f.handle.db, { email: EMAILS.admin, password: NEW });
    });
    const login = (password: string) => f.service.signIn({ email: EMAILS.admin, password, ip: "203.0.113.76" });
    expect(await login(PASSWORDS.admin)).toEqual(REFUSED);
    expect(await all()).toEqual([]);
    expect(await login("Intermediaire-2026-ok")).toEqual(REFUSED);
    expect(await login(NEW)).toMatchObject({ ok: true, home: "/admin" });
  });
});
