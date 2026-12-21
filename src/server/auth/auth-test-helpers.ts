// Outils de test pour la connexion : base PGlite en mémoire avec deux clients,
// un admin et un utilisateur par client, tous avec un mot de passe connu.
import "server-only";
import { clients, restaurants, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createAuth, type Auth } from "./better-auth";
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

/** Texte visible de la page (balises retirées, espaces insécables ramenés à des espaces). */
export const visible = (html: string): string =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\s+/g, " ");

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Page sans ses identifiants aléatoires (UUID) : ils peuvent contenir n'importe quels chiffres. */
export const withoutIds = (html: string): string => html.replace(UUID, "<id>");
