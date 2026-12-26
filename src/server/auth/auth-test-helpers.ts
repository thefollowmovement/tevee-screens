// Outils de test pour la connexion : base PGlite en mémoire avec deux clients,
// un admin et un utilisateur par client, tous avec un mot de passe connu.
import "server-only";
import { inspect } from "node:util";
import { clients, restaurants, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createAuth, type Auth } from "./better-auth";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { LoginAttemptGuard, LoginRateLimiter } from "./login-rate-limit";
import { hashPassword, storePasswordHash } from "./passwords";
import { createAuthService, type AuthService } from "./session";

export const PASSWORDS = {
  admin: "admin-mot-de-passe-solide",
  a: "gerant-a-mot-de-passe",
  b: "gerant-b-mot-de-passe",
} as const;

export const EMAILS = {
  admin: "admin@tevee.example.com",
  a: "gerant@comptoir.example.com",
  b: "gerant@martin.example.com",
} as const;

export interface AuthFixture {
  handle: DatabaseHandle;
  auth: Auth;
  service: AuthService;
  limiter: LoginAttemptGuard;
  clock: { now: number };
  ids: { A: string; B: string; admin: string; userA: string; userB: string };
  /** Se connecte et renvoie les en-têtes d'une requête qui porte le cookie de session. */
  login: (who: keyof typeof EMAILS, ip?: string) => Promise<Headers>;
  close: () => Promise<void>;
}

/** En-têtes de requête avec les cookies posés par une réponse (Set-Cookie). */
export function requestHeadersFrom(responseHeaders: Headers): Headers {
  const cookie = responseHeaders
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .filter((c) => !c.endsWith("="))
    .join("; ");
  return new Headers({ cookie });
}

export async function createAuthFixture(): Promise<AuthFixture> {
  const handle = createDatabase("pglite:memory");
  await handle.migrate();
  const { db } = handle;
  // T84b : heure de la base à la microseconde, comme PostgreSQL et le banc du worker.
  // `Date.now` relu à chaque fois : un test peut le figer.
  reglerHorlogeBase(db, () => Date.now());
  const [clientA] = await db.insert(clients).values({ name: "Le Comptoir", city: "Paris" }).returning();
  const [clientB] = await db.insert(clients).values({ name: "Boulangerie Martin", city: "Lyon" }).returning();
  await db.insert(restaurants).values([
    { clientId: clientA!.id, name: "Le Comptoir" },
    { clientId: clientB!.id, name: "Boulangerie Martin" },
  ]);
  const [admin] = await db.insert(users).values({ email: EMAILS.admin, name: "Admin Tevee", role: "admin" }).returning();
  const [userA] = await db
    .insert(users)
    .values({ email: EMAILS.a, name: "Gérant A", role: "client", clientId: clientA!.id })
    .returning();
  const [userB] = await db
    .insert(users)
    .values({ email: EMAILS.b, name: "Gérant B", role: "client", clientId: clientB!.id })
    .returning();

  const auth = createAuth(db, { baseURL: "http://localhost:3000" });
  await storePasswordHash(db, admin!.id, await hashPassword(auth, PASSWORDS.admin));
  await storePasswordHash(db, userA!.id, await hashPassword(auth, PASSWORDS.a));
  await storePasswordHash(db, userB!.id, await hashPassword(auth, PASSWORDS.b));

  const clock = { now: Date.UTC(2026, 10, 19, 9, 0, 0) };
  const limiter = new LoginAttemptGuard({ now: () => clock.now });
  const service = createAuthService({
    db,
    auth,
    limiter,
    passwordLimiter: new LoginRateLimiter({ now: () => clock.now }),
  });

  return {
    handle,
    auth,
    service,
    limiter,
    clock,
    ids: { A: clientA!.id, B: clientB!.id, admin: admin!.id, userA: userA!.id, userB: userB!.id },
    async login(who, ip = "203.0.113.10") {
      const result = await service.signIn({ email: EMAILS[who], password: PASSWORDS[who], ip });
      if (!result.ok) throw new Error(`connexion de test refusée : ${result.message}`);
      return requestHeadersFrom(result.headers);
    },
    close: () => handle.close(),
  };
}

// Lecture d'une page rendue en HTML (T79b, T80 ; mis en commun par T81). Ici et
// non dans src/test-utils/ : le lint interdit ce dossier aux tests de src/app.

/** Texte visible de la page (balises retirées, espaces regroupés ; l'espace insécable est gardée telle quelle, T100b). */
export const visible = (html: string): string =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/[^\S\u00a0]+/g, " ");

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Page sans ses identifiants aléatoires (UUID) : ils peuvent contenir n'importe quels chiffres. */
export const withoutIds = (html: string): string => html.replace(UUID, "<id>");

// Panne de la base (T81 ; mis en commun par T82).

/** Tout le contenu d'une valeur : propriétés cachées, causes et textes en entier. */
export const everything = (value: unknown): string =>
  inspect(value, { depth: null, showHidden: true, maxStringLength: null, maxArrayLength: null });

type Query = (...args: unknown[]) => Promise<unknown>;
interface Client {
  query: Query;
  transaction: (work: (tx: { query: Query }) => Promise<unknown>) => Promise<unknown>;
}

/**
 * La base PGlite refuse les requêtes choisies, transactions comprises, jusqu'à
 * `repair` : Drizzle fabrique sa vraie erreur, qui contient les valeurs
 * envoyées, avec `failure` pour cause : son code, ou ses champs (T85a : code et cause). `hits` : requêtes refusées ; `values` : ce que toutes contenaient.
 */
export function breakQueries(handle: Pick<DatabaseHandle, "db">, broken: (text: string, index: number) => boolean, failure: string | object = "ECONNREFUSED") {
  const client = (handle.db as unknown as { $client: Client }).$client;
  const query = client.query;
  const transaction = client.transaction;
  const down = {
    hits: 0,
    count: 0,
    values: "",
    repair: () => void Object.assign(client, { query, transaction }),
  };
  const through = (run: Query): Query => async (...args) => {
    down.values += `${everything(args[1])}\n`;
    if (!broken(String(args[0]), down.count++)) return run(...args);
    down.hits++;
    throw Object.assign(new Error("connexion refusée"), typeof failure === "string" ? { code: failure } : failure);
  };
  client.query = through(query.bind(client));
  client.transaction = (work) =>
    transaction.call(client, (tx) => {
      const inTransaction = through(tx.query.bind(tx));
      return work(new Proxy(tx, { get: (target, key) => (key === "query" ? inTransaction : Reflect.get(target, key, target)) }));
    });
  return down;
}
