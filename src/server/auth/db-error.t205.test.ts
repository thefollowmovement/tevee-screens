// T205 : en production, le pilote postgres.js nomme la contrainte violée
// `constraint_name` (PGlite : `constraint`). `hidingDbError` (option
// `keepConstraint`) et `isUniqueViolation` lisent les deux ; l'erreur neutre
// garde la contrainte sous le nom `constraint` et ne recopie aucune autre
// propriété ni valeur. Effet : un doublon d'empreinte d'invitation n'est plus
// lu « adresse déjà prise » sur le vrai PostgreSQL.
import { inspect } from "node:util";
import { sql } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { clients, invitations, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { constraintOf, hidingDbError } from "./db-error";
import { INVITATION_WRITE_FAILED, isUniqueViolation } from "./repositories/users";

const SECRET = "empreinte-secrete-t205-0f1e2d3c";
/** Marqueur du champ `schema_name` du pilote : ne doit jamais être recopié. */
const SECRET_SCHEMA = "schema-marqueur-t205-9a8b7c";
const PASSWORD_MESSAGE = "Enregistrement du mot de passe impossible\u00a0: erreur de la base de données.";
const INVITATION = { message: INVITATION_WRITE_FAILED, keepConstraint: true };

/** Tout le contenu d'une valeur : propriétés cachées, causes et textes en entier. */
const everything = (value: unknown): string =>
  inspect(value, { depth: null, showHidden: true, maxStringLength: null, maxArrayLength: null });

/** Erreur du pilote postgres.js (vraie classe), enveloppée par Drizzle comme lors d'une vraie requête. */
function postgresJsError(fields: Record<string, unknown>): DrizzleQueryError {
  const pgError = new postgres.PostgresError({
    message: `duplicate key value violates unique constraint ${SECRET}`,
    severity: "ERROR",
    code: "23505",
    detail: `Key (token_hash)=(${SECRET}) already exists.`,
    schema_name: `schema-${SECRET_SCHEMA}`,
    table_name: "invitations",
    ...fields,
  });
  return new DrizzleQueryError(`insert into "invitations" values ($1) -- ${SECRET}`, [SECRET], pgError);
}

/** Erreur levée par `promise` (échec attendu). */
async function failure(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

const hidden = (value: unknown, options: { message?: string; keepConstraint?: boolean } = INVITATION) =>
  failure(hidingDbError(() => Promise.reject(value), options));

/** Erreur neutre : ce message, exactement ces propriétés, ni cause ni valeur d'origine. */
function expectNeutral(error: Error, message: string, own: Record<string, string>) {
  expect(error.message).toBe(message);
  expect(error.cause).toBeUndefined();
  expect(Object.fromEntries(Object.keys(error).map((key) => [key, (error as unknown as Record<string, unknown>)[key]]))).toEqual(own);
  expect("constraint_name" in error).toBe(false);
  const all = everything(error);
  for (const leak of [SECRET, "Key (", "duplicate key", "insert into", "constraint_name", SECRET_SCHEMA, "pas_celle_ci"]) {
    expect(all).not.toContain(leak);
  }
}

describe("T205 : erreur de la forme postgres.js (`constraint_name`), enveloppée par Drizzle", () => {
  it("témoin : la forme construite est bien celle du pilote (contrainte sous `constraint_name`, pas `constraint`)", () => {
    const error = postgresJsError({ constraint_name: "invitations_token_hash_idx" });
    const cause = error.cause as unknown as Record<string, unknown>;
    expect(cause.name).toBe("PostgresError");
    expect(cause.constraint_name).toBe("invitations_token_hash_idx");
    expect("constraint" in cause).toBe(false);
    expect(everything(error)).toContain(SECRET);
  });

  it("hidingDbError avec keepConstraint : code et contrainte gardés, la contrainte sous le nom `constraint`", async () => {
    const error = await hidden(postgresJsError({ constraint_name: "invitations_token_hash_idx" }));
    expectNeutral(error, INVITATION_WRITE_FAILED, { code: "23505", constraint: "invitations_token_hash_idx" });
  });

  it("hidingDbError sans option (mot de passe) : message inchangé, seul le code est gardé", async () => {
    const error = await hidden(postgresJsError({ constraint_name: "accounts_pkey" }), {});
    expectNeutral(error, PASSWORD_MESSAGE, { code: "23505" });
  });

  it("un doublon d'empreinte d'invitation n'est plus lu « adresse déjà prise » (erreur brute comme erreur neutre)", async () => {
    const raw = postgresJsError({ constraint_name: "invitations_token_hash_idx" });
    expect(isUniqueViolation(raw, "users_email_lower_idx")).toBe(false);
    expect(isUniqueViolation(raw, "invitations_token_hash_idx")).toBe(true);
    const neutral = await hidden(raw);
    expect(isUniqueViolation(neutral, "users_email_lower_idx")).toBe(false);
    expect(isUniqueViolation(neutral, "invitations_token_hash_idx")).toBe(true);
  });

  it("isUniqueViolation : bon nom → oui, autre nom → non, pas de nom → oui (comme avant, T151a)", () => {
    expect(isUniqueViolation(postgresJsError({ constraint_name: "users_email_lower_idx" }), "users_email_lower_idx")).toBe(true);
    expect(isUniqueViolation(postgresJsError({ constraint_name: "users_pkey" }), "users_email_lower_idx")).toBe(false);
    expect(isUniqueViolation(postgresJsError({}), "users_email_lower_idx")).toBe(true);
    expect(isUniqueViolation(postgresJsError({ constraint_name: "users_pkey" }))).toBe(true);
    expect(isUniqueViolation(postgresJsError({ code: "23514", constraint_name: "users_email_lower_idx" }), "users_email_lower_idx")).toBe(false);
  });

  it("`constraint_name` qui n'est pas un texte : ignoré, pas recopié (pas de nom : oui, comme avant)", async () => {
    const raw = postgresJsError({ constraint_name: { secret: SECRET } });
    expectNeutral(await hidden(raw), INVITATION_WRITE_FAILED, { code: "23505" });
    expect(isUniqueViolation(raw, "users_email_lower_idx")).toBe(true);
  });
});

describe("T205 : constraintOf ne lève jamais", () => {
  it("null, undefined, texte, nombre, propriété qui lève : aucun nom", () => {
    const trap = Object.defineProperty({}, "constraint", {
      get() {
        throw new Error(SECRET);
      },
    });
    for (const value of [null, undefined, "users_email_lower_idx", 23505, trap]) expect(constraintOf(value)).toBeUndefined();
    expect(constraintOf(Object.assign(() => undefined, { constraint_name: "users_pkey" }))).toBe("users_pkey");
  });
});

describe("T205 : `constraint` prioritaire sur `constraint_name`", () => {
  const both = () => postgresJsError({ constraint: "invitations_token_hash_idx", constraint_name: "users_email_lower_idx" });

  it("hidingDbError garde `constraint`", async () => {
    expectNeutral(await hidden(both()), INVITATION_WRITE_FAILED, { code: "23505", constraint: "invitations_token_hash_idx" });
  });

  it("isUniqueViolation lit `constraint`", () => {
    expect(isUniqueViolation(both(), "invitations_token_hash_idx")).toBe(true);
    expect(isUniqueViolation(both(), "users_email_lower_idx")).toBe(false);
  });

  it("`constraint` qui n'est pas un texte : `constraint_name` est lu", async () => {
    const raw = postgresJsError({ constraint: 42, constraint_name: "invitations_token_hash_idx" });
    expectNeutral(await hidden(raw), INVITATION_WRITE_FAILED, { code: "23505", constraint: "invitations_token_hash_idx" });
    expect(isUniqueViolation(raw, "users_email_lower_idx")).toBe(false);
  });
});

describe("T205 : la contrainte d'un maillon sans code est ignorée", () => {
  /** Enveloppe sans code qui porte un nom de contrainte, autour de l'erreur du pilote. */
  const wrapped = (inner: Record<string, unknown>, outer: Record<string, unknown>) =>
    Object.assign(new Error(`enveloppe ${SECRET}`, { cause: postgresJsError(inner) }), outer);

  it("maillon du code sans contrainte : aucune contrainte gardée (ni `constraint` ni `constraint_name` de l'enveloppe)", async () => {
    const error = wrapped({}, { constraint: "pas_celle_ci", constraint_name: "pas_celle_ci" });
    expectNeutral(await hidden(error), INVITATION_WRITE_FAILED, { code: "23505" });
    expect(isUniqueViolation(error, "users_email_lower_idx")).toBe(true);
  });

  it("maillon du code avec sa contrainte : c'est elle qui est gardée, pas celle de l'enveloppe", async () => {
    const error = wrapped({ constraint_name: "invitations_token_hash_idx" }, { constraint: "users_email_lower_idx" });
    expectNeutral(await hidden(error), INVITATION_WRITE_FAILED, { code: "23505", constraint: "invitations_token_hash_idx" });
    expect(isUniqueViolation(error, "users_email_lower_idx")).toBe(false);
  });
});

describe.skipIf(!POSTGRES_BIN)("T205 : vrai PostgreSQL, pilote de la production", () => {
  let pg: PostgresReel;
  let handle: DatabaseHandle;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-T205");
    await pg.creerBase("t205");
    handle = createDatabase(pg.url("t205"));
    await handle.migrate();
    await handle.db.insert(clients).values({ id: "cA", name: "Le Comptoir" });
    await handle.db.insert(users).values({ id: "uA", email: "gerant@example.com", name: "Gérant", role: "client", clientId: "cA" });
  }, 180_000);
  afterAll(async () => {
    await handle?.close();
    await pg?.arreter();
  }, 60_000);

  it("adresse en double (index unique réel) : isUniqueViolation la reconnaît par son nom `constraint_name`", async () => {
    const raw = await failure(
      Promise.resolve(handle.db.insert(users).values({ id: "uB", email: "GERANT@example.com", name: "Doublon", role: "client", clientId: "cA" })),
    );
    const cause = raw.cause as Record<string, unknown>;
    expect(cause.code).toBe("23505");
    expect(cause.constraint_name).toBe("users_email_lower_idx");
    expect("constraint" in cause).toBe(false);
    expect(isUniqueViolation(raw, "users_email_lower_idx")).toBe(true);
    expect(isUniqueViolation(raw, "invitations_token_hash_idx")).toBe(false);
  });

  it("empreinte d'invitation en double (index unique réel) : erreur neutre avec la contrainte, pas « adresse déjà prise »", async () => {
    const insert = () =>
      handle.db.insert(invitations).values({ userId: "uA", clientId: "cA", tokenHash: SECRET, linkCiphertext: `lien-${SECRET}`, expiresAt: sql`now()` as never });
    await insert();
    const raw = await failure(Promise.resolve(insert()));
    expect(everything(raw)).toContain(SECRET);
    const error = await failure(hidingDbError(insert, INVITATION));
    expectNeutral(error, INVITATION_WRITE_FAILED, { code: "23505", constraint: "invitations_token_hash_idx" });
    expect(isUniqueViolation(error, "users_email_lower_idx")).toBe(false);
    expect(isUniqueViolation(error, "invitations_token_hash_idx")).toBe(true);
  });
});
