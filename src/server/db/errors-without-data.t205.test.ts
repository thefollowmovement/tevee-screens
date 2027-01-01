// T205 (tour 2) : dans l'app web, toute erreur de requête est remplacée par
// l'erreur sans donnée de T84a (`hideQueryData`). Elle garde maintenant le nom
// de la contrainte violée (un identifiant seulement, sous `constraint`, lu au
// maillon du code), avec PGlite comme avec postgres.js (`constraint_name`).
// Sans lui, un doublon d'empreinte d'invitation était lu « adresse déjà prise »
// dans les pages et actions de l'admin. Les services sont montés comme dans
// `src/server/auth/next.ts`, sur la base enveloppée comme `getSystemDatabase`.
// Aucune date fixe : l'heure de la base est la vraie.
import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "@/server/auth/better-auth";
import { hidingDbError } from "@/server/auth/db-error";
import { ValidationError } from "@/server/auth/errors";
import { hashInvitationToken } from "@/server/auth/invitation-token";
import { createInvitationService } from "@/server/auth/invitations";
import { INVITATION_WRITE_FAILED, isUniqueViolation } from "@/server/auth/repositories/users";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createDatabase, type DatabaseHandle } from "./client";
import { hideQueryData } from "./errors-without-data";
import { clients, invitations, serviceState, users } from "./schema";

// Jetons tirés notés ; un test peut imposer le prochain (empreinte déjà prise).
const seen = vi.hoisted(() => ({ tokens: [] as string[], links: [] as string[], forced: [] as string[] }));
vi.mock("@/server/auth/invitation-token", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/auth/invitation-token")>();
  return {
    ...actual,
    generateInvitationToken: () => {
      const token = seen.forced.shift() ?? actual.generateInvitationToken();
      seen.tokens.push(token);
      return token;
    },
    sealInvitationToken: (secret: string, invitationId: string, token: string) => {
      const sealed = actual.sealInvitationToken(secret, invitationId, token);
      seen.links.push(sealed);
      return sealed;
    },
  };
});

const MARKER = "marqueur-secret-t205-7c6b5a49";
const LINK_SECRET = "secret-de-test-invitations-t205-0123456789abcdef";
const EMAIL_INDEX = "users_email_lower_idx";
const TOKEN_INDEX = "invitations_token_hash_idx";
const ids = { A: "t205-client-a", admin: "t205-admin", userA: "t205-user-a" };
const admin = () => ({ userId: ids.admin, role: "admin" as const, clientId: null });

const everything = (value: unknown): string =>
  inspect(value, { depth: null, showHidden: true, maxStringLength: null, maxArrayLength: null });

async function failure(promise: PromiseLike<unknown>): Promise<Error> {
  const error = await Promise.resolve(promise).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

/** Rien de ce qui a été envoyé ou refusé : ni marqueur, ni jeton, empreinte, lien, adresse, détail, requête. */
function expectNoData(error: unknown, extra: string[] = []) {
  const printed = [everything(error), JSON.stringify(error)].join("\n");
  const secrets = [MARKER, ...seen.tokens, ...seen.tokens.map(hashInvitationToken), ...seen.links, ...extra];
  for (const secret of secrets) expect(printed.includes(secret), `${secret.slice(0, 12)}…`).toBe(false);
  expect(printed).not.toMatch(/Key \(|Failed query|insert into|constraint_name|detail|\$\d/);
}

function forDriver(open: () => Promise<DatabaseHandle>) {
  let handle: DatabaseHandle;
  let n = 0;
  const address = (prefix: string) => `${prefix}-t205-${(n += 1)}@example.com`;
  const invitationService = () => createInvitationService({ db: handle.db, auth: createAuth(handle.db), secret: LINK_SECRET });

  beforeAll(async () => {
    handle = hideQueryData(await open());
    const { db } = handle;
    await db.insert(clients).values({ id: ids.A, name: "Le Comptoir" });
    await db.insert(users).values([
      { id: ids.admin, email: "admin-t205@example.com", name: "Admin Tevee", role: "admin" },
      { id: ids.userA, email: "gerant-a-t205@example.com", name: "Gérant A", role: "client", clientId: ids.A },
    ]);
    await db.insert(serviceState).values({ id: 1, emailEnabled: true });
  }, 180_000);
  afterAll(() => handle?.close());
  beforeEach(() => {
    seen.tokens.length = 0;
    seen.links.length = 0;
    seen.forced.length = 0;
  });

  /** Déclencheur temporaire avant l'insertion dans `table` (retiré après `run`). */
  async function withTrigger<T>(table: string, body: string, run: () => Promise<T>): Promise<T> {
    const name = `t205_${(n += 1)}`;
    await handle.db.execute(sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$`));
    await handle.db.execute(sql.raw(`CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`));
    try {
      return await run();
    } finally {
      await handle.db.execute(sql.raw(`DROP TRIGGER ${name} ON ${table}`));
      await handle.db.execute(sql.raw(`DROP FUNCTION ${name}()`));
    }
  }

  const insertInvitationRow = (tokenHash: string) =>
    handle.db.insert(invitations).values({ userId: ids.userA, clientId: ids.A, tokenHash, linkCiphertext: `lien-${MARKER}`, expiresAt: sql`now()` as never });

  it("empreinte en double (index unique réel) : erreur sans donnée avec la contrainte, puis neutre d'invitation, pas « adresse déjà prise »", async () => {
    const hash = `empreinte-${MARKER}`;
    await insertInvitationRow(hash);
    const raw = await failure(insertInvitationRow(hash));
    expect(raw.message).toBe("Requête à la base (insert invitations) impossible\u00a0: 23505.");
    expect(raw.cause).toEqual({ code: "23505", severity: "ERROR", constraint: TOKEN_INDEX });
    expectNoData(raw, [hash]);
    expect(isUniqueViolation(raw, EMAIL_INDEX)).toBe(false);

    const error = await failure(hidingDbError(() => insertInvitationRow(hash), { message: INVITATION_WRITE_FAILED, keepConstraint: true }));
    expect(error.message).toBe(INVITATION_WRITE_FAILED);
    expect({ ...error }).toEqual({ code: "23505", constraint: TOKEN_INDEX });
    expect(isUniqueViolation(error, EMAIL_INDEX)).toBe(false);
    expect(isUniqueViolation(error, TOKEN_INDEX)).toBe(true);
    expectNoData(error, [hash]);
  });

  it("adresse en double (index unique réel) : la contrainte est gardée, « adresse déjà prise » reconnue", async () => {
    const email = address(MARKER);
    await handle.db.insert(users).values({ email, name: "Premier", role: "client", clientId: ids.A });
    const raw = await failure(handle.db.insert(users).values({ email: email.toUpperCase(), name: "Doublon", role: "client", clientId: ids.A }));
    expect(raw.cause).toEqual({ code: "23505", severity: "ERROR", constraint: EMAIL_INDEX });
    expect(isUniqueViolation(raw, EMAIL_INDEX)).toBe(true);
    expectNoData(raw, [email, email.toUpperCase()]);
  });

  it("parcours de l'app web : invitation dont l'empreinte est déjà prise → erreur neutre d'invitation, pas « adresse déjà prise »", async () => {
    await invitationService().createInvitation(admin(), { clientId: ids.A, email: address("existante"), name: "Existante" });
    const token = seen.tokens.at(-1)!;
    seen.tokens.length = 0;
    seen.links.length = 0;
    seen.forced.push(token);
    const email = address("nouvelle");
    const error = await failure(invitationService().createInvitation(admin(), { clientId: ids.A, email, name: "Nouvelle" }));
    expect(seen.forced).toEqual([]);
    expect(error).not.toBeInstanceOf(ValidationError);
    expect(error.message).toBe(INVITATION_WRITE_FAILED);
    expect({ ...error }).toEqual({ code: "23505", constraint: TOKEN_INDEX });
    expectNoData(error, [token]);
    const [row] = await handle.db.select({ n: sql<number>`count(*)::int` }).from(users).where(sql`lower(${users.email}) = ${email}`);
    expect(row!.n).toBe(0);
  });

  it("parcours de l'app web : adresse prise entre-temps (index unique) → toujours « adresse déjà prise »", async () => {
    const email = address("course");
    const body = `IF lower(NEW.email) = '${email}' THEN RAISE EXCEPTION USING ERRCODE = 'unique_violation', CONSTRAINT = '${EMAIL_INDEX}', MESSAGE = 'duplicate key'; END IF; RETURN NEW;`;
    const error = await withTrigger("users", body, () => failure(invitationService().createInvitation(admin(), { clientId: ids.A, email, name: "Course" })));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).messageRef?.key).toBe("admin.error.emailTaken");
  });

  it.each([
    ["texte avec une valeur", `Key (token_hash)=(${MARKER})`],
    ["tiret", `index-${MARKER}`],
    ["espace", "users email"],
    ["trop long (64 caractères)", `a${"b".repeat(63)}`],
    ["commence par un chiffre", "1_idx"],
  ])("nom de contrainte qui n'est pas un identifiant (%s) : pas gardé, le code reste", async (_label, name) => {
    const body = `RAISE EXCEPTION USING ERRCODE = 'unique_violation', CONSTRAINT = '${name}', MESSAGE = 'refus ${MARKER}', DETAIL = '${MARKER}'; RETURN NEW;`;
    const neutral = () => hidingDbError(() => insertInvitationRow(`h-${MARKER}`), { message: INVITATION_WRITE_FAILED, keepConstraint: true });
    const [raw, error] = await withTrigger("invitations", body, async () => [await failure(insertInvitationRow(`h-${MARKER}`)), await failure(neutral())]);
    expect(raw!.cause).toEqual({ code: "23505", severity: "ERROR" });
    expectNoData(raw, [name]);
    // Pas de nom : règle T151a, un 23505 sans nom est pris pour l'index demandé.
    expect(isUniqueViolation(raw, EMAIL_INDEX)).toBe(true);
    expectNoData(error, [name]);
    expect({ ...error }).toEqual({ code: "23505" });
  });
}

describe("T205 — erreur sans donnée et contrainte : PGlite", () => {
  forDriver(async () => {
    const handle = createDatabase("pglite:memory");
    await handle.migrate();
    return handle;
  });
});

describe.skipIf(!POSTGRES_BIN)("T205 — erreur sans donnée et contrainte : vrai PostgreSQL (postgres.js, `constraint_name`)", () => {
  let pg: PostgresReel;
  afterAll(async () => {
    await pg?.arreter();
  }, 60_000);
  forDriver(async () => {
    pg = await demarrerPostgres("Mdp-Factice-T205-B");
    await pg.creerBase("erreurs_t205");
    const handle = createDatabase(pg.url("erreurs_t205"));
    await handle.migrate();
    return handle;
  });
});

describe("T205 — erreur sans donnée : la contrainte n'est lue qu'au maillon du code", () => {
  /** Le client de la base lève `error` : Drizzle l'enveloppe, puis l'erreur sans donnée la remplace. */
  async function replaced(error: unknown): Promise<Error> {
    const handle = hideQueryData(createDatabase("pglite:memory"));
    try {
      await handle.migrate();
      const fail = () => Promise.reject(error);
      Object.assign((handle.db as unknown as { $client: object }).$client, { query: fail, transaction: fail });
      return await failure(handle.db.select().from(users));
    } finally {
      await handle.close();
    }
  }

  it("maillon sans code qui porte un nom, autour du maillon du code sans nom : aucun nom gardé", async () => {
    const inner = { code: "23505", severity: "ERROR" };
    const error = await replaced(Object.assign(new Error(MARKER), { constraint: EMAIL_INDEX, constraint_name: TOKEN_INDEX, cause: inner }));
    expect(error.cause).toEqual({ cause: { code: "23505", severity: "ERROR" } });
    expect(everything(error)).not.toContain(EMAIL_INDEX);
    expect(everything(error)).not.toContain(TOKEN_INDEX);
  });

  it("`constraint` avant `constraint_name`, toujours rendu sous `constraint` ; code invalide : rien", async () => {
    expect((await replaced(Object.assign(new Error(MARKER), { code: "23505", constraint: TOKEN_INDEX, constraint_name: EMAIL_INDEX }))).cause).toEqual({
      code: "23505",
      constraint: TOKEN_INDEX,
    });
    expect((await replaced(Object.assign(new Error(MARKER), { code: "23505", constraint_name: TOKEN_INDEX }))).cause).toEqual({ code: "23505", constraint: TOKEN_INDEX });
    expect((await replaced(Object.assign(new Error(MARKER), { code: `23505 ${MARKER}`, constraint: TOKEN_INDEX }))).cause).toEqual({});
  });
});
