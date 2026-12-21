// T81 — journal du serveur pendant une panne de la base : ni jeton de session,
// ni adresse e-mail, ni mot de passe, ni empreinte, dans AUCUNE sortie de la
// console. Journal de better-auth actif, comme en production (il est coupé par
// défaut en test). La panne est injectée requête par requête dans la base
// PGlite : Drizzle fabrique sa vraie erreur, qui contient les valeurs envoyées.
import { inspect } from "node:util";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { createAuth, type Auth } from "./better-auth";
import { logBetterAuth, safeErrorLabel } from "./safe-log";
import { createAuthService, type AuthService } from "./session";

const METHODS = ["error", "warn", "log", "info", "debug", "trace", "dir"] as const;

let f: AuthFixture;
let auth: Auth;
let service: AuthService;
beforeEach(async () => {
  f = await createAuthFixture();
  auth = createAuth(f.handle.db, { baseURL: "http://localhost:3000", log: true });
  service = createAuthService({ db: f.handle.db, auth });
  await auth.$context;
  for (const method of METHODS) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const everything = (value: unknown) => inspect(value, { depth: null, showHidden: true, maxStringLength: null, maxArrayLength: null });
/** Tout ce qui est parti dans la console, objets dépliés en entier. */
const written = () => METHODS.flatMap((m) => vi.mocked(console[m]).mock.calls.map((args) => args.map(everything).join(" "))).join("\n");
type Query = (...args: unknown[]) => Promise<unknown>;
interface Client {
  query: Query;
  transaction: (work: (tx: { query: Query }) => Promise<unknown>) => Promise<unknown>;
}

/** La base refuse les requêtes choisies, transactions comprises ; `values` : tout ce qu'elles contenaient. */
function breakDown(broken: (text: string, index: number) => boolean) {
  const client = (f.handle.db as unknown as { $client: Client }).$client;
  const down = { hits: 0, count: 0, values: "", repair: () => undefined as void };
  const through = (query: Query): Query => async (...args) => {
    down.values += `${everything(args[1])}\n`;
    if (!broken(String(args[0]), down.count++)) return query(...args);
    down.hits++;
    throw Object.assign(new Error("connexion refusée"), { code: "ECONNREFUSED" });
  };
  const query = client.query.bind(client);
  const transaction = client.transaction.bind(client);
  const spies = [
    vi.spyOn(client, "query").mockImplementation(through(query)),
    vi.spyOn(client, "transaction").mockImplementation((work) =>
      transaction((tx) => {
        const inTransaction = through(tx.query.bind(tx));
        return work(new Proxy(tx, { get: (target, key) => (key === "query" ? inTransaction : Reflect.get(target, key, target)) }));
      }),
    ),
  ];
  down.repair = () => spies.forEach((spy) => spy.mockRestore());
  return down;
}
async function openSession(who: "a" | "admin" = "a") {
  const headers = await f.login(who, "203.0.113.200");
  const userId = who === "a" ? f.ids.userA : f.ids.admin;
  const [row] = await f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId));
  return { headers, token: row!.token };
}
const hashOf = async (userId: string) =>
  (await f.handle.db.select({ hash: accounts.password }).from(accounts).where(eq(accounts.accountId, userId)))[0]!.hash!;

function expectNothingSecret(text: string, secrets: string[]) {
  for (const secret of secrets) expect(text).not.toContain(secret);
  // Forme de l'empreinte de better-auth (sel:clé) et message de Drizzle.
  expect(text).not.toMatch(/[0-9a-f]{32}:[0-9a-f]{64}/);
  expect(text).not.toMatch(/Failed query|params/i);
}

describe("T81 — base en panne, journal de better-auth actif", () => {
  it("lecture de la session (chaque page) : la panne est notée, sans le jeton", async () => {
    const { headers, token } = await openSession();
    const down = breakDown(() => true);
    expect(await service.getSession(headers)).toBeNull();
    // La requête en panne portait bien le jeton : la vérification n'est pas vide.
    expect(down.values).toContain(token);
    expectNothingSecret(written(), [token, EMAILS.a]);
    expect(written()).toContain("Connexion (better-auth, error) : INTERNAL_SERVER_ERROR — cause : ECONNREFUSED");
  });

  it("déconnexion : la session n'a pas pu être supprimée, c'est noté sans le jeton", async () => {
    const { headers, token } = await openSession();
    const down = breakDown((text) => /^delete from "sessions"/.test(text));
    await service.signOut(headers);
    expect(down.hits).toBeGreaterThan(0);
    expectNothingSecret(written(), [token, EMAILS.a]);
    expect(written()).toContain("Failed to delete session from database — cause : ECONNREFUSED");
  });

  it("connexion, panne à chaque requête l'une après l'autre : rien de secret, erreur jamais levée", async () => {
    const { headers, token } = await openSession();
    const hash = await hashOf(f.ids.userA);
    let refused = 0;
    for (let failing = 0; ; failing++) {
      // Limiteur neuf à chaque tour : chaque panne compte comme un essai raté.
      service = createAuthService({ db: f.handle.db, auth });
      const down = breakDown((_text, index) => index === failing);
      const result = await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: `203.0.113.${failing}`, headers });
      down.repair();
      // Jetons passés dans les requêtes, y compris celui d'une session refusée, déjà supprimée.
      const created = [...down.values.matchAll(/'([A-Za-z0-9]{32})'/g)].map((m) => m[1]!);
      expectNothingSecret(written(), [token, ...created, EMAILS.a, PASSWORDS.a, hash]);
      if (down.hits === 0) {
        expect(result.ok).toBe(true);
        expect(created).not.toEqual([]);
        break;
      }
      if (!result.ok) refused++;
    }
    expect(refused).toBeGreaterThan(5);
  });

  it("mauvais mot de passe et adresse inconnue : notés, sans l'adresse ni le mot de passe", async () => {
    const password = "pas-le-bon-mot-de-passe";
    await service.signIn({ email: EMAILS.a, password, ip: "203.0.113.201" });
    await service.signIn({ email: "inconnu@example.com", password, ip: "203.0.113.201" });
    expect(written()).toContain("Connexion (better-auth, warn) : Invalid password");
    expect(written()).toContain("Connexion (better-auth, warn) : User not found");
    expectNothingSecret(written(), [EMAILS.a, "inconnu@example.com", password]);
  });

  it("fermeture de l'espace client à la connexion : la cause est notée, pas l'erreur", async () => {
    const { headers, token } = await openSession("admin");
    await service.openClientSpace((await service.getSession(headers))!, f.ids.A);
    const down = breakDown((text) => /^update "sessions" set "acting_as_client_id"/.test(text));
    expect(await service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: "203.0.113.202", headers })).toMatchObject({ ok: true });
    expect(down.hits).toBe(1);
    expect(written()).toMatch(/impossible de fermer l'espace client .*Cause : ECONNREFUSED\./);
    expectNothingSecret(written(), [token, EMAILS.admin]);
  });

  it("sans l'option : coupé pendant les tests", async () => {
    const { headers } = await openSession();
    breakDown(() => true);
    expect(await f.service.getSession(headers)).toBeNull();
    expect(written()).toBe("");
  });
});

describe("T81 — mots de passe : l'erreur que Next écrirait ne contient aucun secret", () => {
  const NEXT = "Nouveau-mot-de-passe-2026";
  it.each(["changement par la personne", "nouveau mot de passe par l'équipe", "création d'un compte"])("%s, panne à chaque requête", async (which) => {
    const { headers, token } = await openSession();
    const session = (await service.getSession(headers))!;
    const admin = { userId: f.ids.admin, role: "admin" as const, clientId: null };
    const hash = await hashOf(f.ids.userA);
    let thrown = 0;
    let values = "";
    for (let failing = 0; ; failing++) {
      service = createAuthService({ db: f.handle.db, auth });
      const down = breakDown((_text, index) => index === failing);
      const error = await (
        which === "changement par la personne"
          ? service.changeOwnPassword(session, { current: PASSWORDS.a, next: NEXT, confirm: NEXT })
          : which === "création d'un compte"
            ? service.createClientUser(admin, { clientId: f.ids.A, email: "zoe@example.com", name: "Zoé" })
            : service.resetClientUserPassword(admin, { clientId: f.ids.A, userId: f.ids.userA })
      ).then(() => null, (e: unknown) => e);
      down.repair();
      values += down.values;
      if (down.hits === 0) {
        expect(error).toBeNull();
        break;
      }
      expect(error).not.toBeNull();
      thrown++;
      const text = `${everything(error)}\n${written()}`;
      for (const secret of [token, hash, PASSWORDS.a, NEXT]) expect(text).not.toContain(secret);
      expect(text).not.toMatch(/[0-9a-f]{32}:[0-9a-f]{64}/);
    }
    expect(thrown).toBeGreaterThan(3);
    // Des empreintes sont bien passées dans ces requêtes.
    expect(values).toMatch(/[0-9a-f]{32}:[0-9a-f]{64}/);
  });
});

describe("T81 — textes du journal", () => {
  it("texte non prévu de better-auth : masqué ; erreur donnée à la place du texte : code seul", () => {
    logBetterAuth("info", "Sign-up attempt for existing email: lea@example.com");
    logBetterAuth("error", Object.assign(new Error("params: jeton-factice"), { code: "57P01" }));
    logBetterAuth("error", "Invalid origin: jeton-factice", { url: "jeton-factice" });
    const text = written();
    expect(text).not.toMatch(/lea@|jeton-factice/);
    expect(text).toContain("message masqué");
    expect(text).toContain("cause : 57P01");
  });

  it("cause : code le plus proche, sinon nom, sinon « inconnue » ; jamais une valeur libre", () => {
    const code = Object.assign(new Error("x"), { code: "ETIMEDOUT" });
    expect(safeErrorLabel(new Error("requête", { cause: new Error("y", { cause: code }) }))).toBe("ETIMEDOUT");
    expect(safeErrorLabel(new TypeError("secret"))).toBe("TypeError");
    expect(safeErrorLabel(Object.assign(new Error("x"), { code: "jeton factice", name: "jeton factice" }))).toBe("inconnue");
    expect(safeErrorLabel("jeton factice")).toBe("inconnue");
    const loop = new Error("boucle");
    loop.cause = loop;
    expect(safeErrorLabel(loop)).toBe("Error");
  });
});
