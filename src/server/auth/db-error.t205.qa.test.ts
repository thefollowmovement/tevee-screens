// T205 QA : cas limites de `hidingDbError` / `constraintOf` / `isUniqueViolation`
// (formes d'erreur inhabituelles, chaîne `cause` jusqu'à la limite notée,
// objets qui ne sont pas des Error), puis parcours complets sur un VRAI
// PostgreSQL avec le pilote de la production (postgres.js, contrainte sous
// `constraint_name`) : création d'invitation, renvois, invitation de l'équipe,
// changement d'adresse, comptes avec mot de passe initial.
// - doublon d'adresse (vraie course sur l'index unique) → « adresse déjà prise » ;
// - doublon d'empreinte d'invitation (jeton imposé) → erreur neutre, jamais
//   « adresse déjà prise », rien d'enregistré ;
// - autres refus de la base (check, clé étrangère, code quelconque) → neutre.
// Aucune date fixe : l'heure de la base est la vraie, rien ne dépend de
// l'horloge du test (vert avec TEST_AVANCE_JOURS=366).
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { asc, sql } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { accounts, auditLog, clients, emailChangeNotices, invitations, serviceState, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createAuth, type Auth } from "./better-auth";
import { constraintOf, hidingDbError } from "./db-error";
import { createEmailChangeService } from "./email-change";
import { ValidationError } from "./errors";
import { hashInvitationToken } from "./invitation-token";
import { createInvitationService } from "./invitations";
import { INVITATION_WRITE_FAILED, insertInvitation, isUniqueViolation } from "./repositories/users";
import { createAuthService } from "./session";
import { createTeamService } from "./team";

// Jetons tirés notés ; un test peut imposer le prochain (empreinte déjà prise).
const seen = vi.hoisted(() => ({ tokens: [] as string[], links: [] as string[], forced: [] as string[] }));
vi.mock("./invitation-token", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./invitation-token")>();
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

const SECRET = "valeur-secrete-qa-t205-a1b2c3d4";
const PASSWORD_MESSAGE = "Enregistrement du mot de passe impossible\u00a0: erreur de la base de données.";
const INVITATION = { message: INVITATION_WRITE_FAILED, keepConstraint: true };
const EMAIL_INDEX = "users_email_lower_idx";
const TOKEN_INDEX = "invitations_token_hash_idx";

const everything = (value: unknown): string =>
  inspect(value, { depth: null, showHidden: true, maxStringLength: null, maxArrayLength: null });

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

/** Propriétés propres (énumérables ou non, hors `stack` et `message`) de l'erreur neutre. */
function ownProps(error: Error): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(error)) {
    if (key === "stack" || key === "message") continue;
    out[String(key)] = (error as unknown as Record<PropertyKey, unknown>)[key];
  }
  return out;
}

/** Erreur neutre : ce message, exactement ces propriétés, classe Error simple, rien de l'origine. */
function expectNeutral(error: Error, message: string, own: Record<string, string>) {
  expect(error.message).toBe(message);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(ownProps(error)).toEqual(own);
  expect(error.cause).toBeUndefined();
  const all = [everything(error), String(error), JSON.stringify(error), String(error.stack)].join("\n");
  for (const leak of [SECRET, "Key (", "duplicate key", "insert into", "constraint_name", "table_name", "enveloppe-qa"]) {
    expect(all).not.toContain(leak);
  }
}

/** Erreur du pilote postgres.js (vraie classe) enveloppée par Drizzle. */
function driverError(fields: Record<string, unknown>): DrizzleQueryError {
  const pg = new postgres.PostgresError({
    message: `duplicate key value violates unique constraint ${SECRET}`,
    severity: "ERROR",
    code: "23505",
    detail: `Key (token_hash)=(${SECRET}) already exists.`,
    table_name: "invitations",
    ...fields,
  });
  return new DrizzleQueryError(`insert into "invitations" -- ${SECRET}`, [SECRET], pg);
}

/** `inner` enveloppé `wrappers` fois dans des Error sans code (message avec un secret). */
function nested(inner: unknown, wrappers: number, extra: Record<string, unknown> = {}): unknown {
  let e = inner;
  for (let i = 0; i < wrappers; i++) e = Object.assign(new Error(`enveloppe-qa ${i} ${SECRET}`, { cause: e }), extra);
  return e;
}

// --- constraintOf seul ---------------------------------------------------------

describe("T205 QA : constraintOf", () => {
  it.each<[string, unknown, string | undefined]>([
    ["constraint seul", { constraint: "a_idx" }, "a_idx"],
    ["constraint_name seul", { constraint_name: "b_idx" }, "b_idx"],
    ["les deux : constraint d'abord", { constraint: "a_idx", constraint_name: "b_idx" }, "a_idx"],
    ["constraint null → constraint_name", { constraint: null, constraint_name: "b_idx" }, "b_idx"],
    ["constraint nombre → constraint_name", { constraint: 7, constraint_name: "b_idx" }, "b_idx"],
    ["constraint objet → constraint_name", { constraint: { toString: () => "a_idx" }, constraint_name: "b_idx" }, "b_idx"],
    ["constraint_name objet qui se lit comme un texte → rien", { constraint_name: { toString: () => SECRET } }, undefined],
    ["constraint_name tableau → rien", { constraint_name: ["b_idx"] }, undefined],
    ["aucun", { code: "23505" }, undefined],
    ["objet vide", {}, undefined],
    ["texte (pas un objet)", "users_email_lower_idx", undefined],
    ["nombre", 23505, undefined],
  ])("%s", (_label, value, expected) => {
    expect(constraintOf(value)).toBe(expected);
  });
});

// --- hidingDbError : formes inhabituelles --------------------------------------

describe("T205 QA : hidingDbError face à des formes inhabituelles", () => {
  it("constraint_name vide : aucune valeur recopiée ; lecture identique sur l'erreur brute et l'erreur neutre", async () => {
    const raw = driverError({ constraint_name: "" });
    const error = await hidden(raw);
    expect(error.message).toBe(INVITATION_WRITE_FAILED);
    const own = ownProps(error);
    expect(own.code).toBe("23505");
    expect(Object.keys(own).every((k) => k === "code" || k === "constraint")).toBe(true);
    if ("constraint" in own) expect(own.constraint).toBe("");
    for (const name of [EMAIL_INDEX, TOKEN_INDEX]) expect(isUniqueViolation(error, name)).toBe(isUniqueViolation(raw, name));
  });

  it("constraint non texte, sans constraint_name : code seul, rien d'autre", async () => {
    for (const constraint of [42, null, { nom: SECRET }, [SECRET], true]) {
      expectNeutral(await hidden(driverError({ constraint })), INVITATION_WRITE_FAILED, { code: "23505" });
    }
  });

  it("symbole sous constraint / constraint_name : ignoré, pas d'erreur levée autre que la neutre", async () => {
    expectNeutral(await hidden(driverError({ constraint: Symbol("x"), constraint_name: Symbol("y") })), INVITATION_WRITE_FAILED, { code: "23505" });
  });

  it("code non texte (nombre) : ni code ni contrainte gardés ; isUniqueViolation : non", async () => {
    const raw = driverError({ code: 23505, constraint_name: TOKEN_INDEX });
    expectNeutral(await hidden(raw), INVITATION_WRITE_FAILED, {});
    expect(isUniqueViolation(raw)).toBe(false);
  });

  it("erreur sans code nulle part, mais avec des contraintes à tous les maillons : rien gardé", async () => {
    const inner = Object.assign(new Error(SECRET), { constraint_name: TOKEN_INDEX });
    const raw = nested(inner, 3, { constraint: EMAIL_INDEX, constraint_name: EMAIL_INDEX });
    expectNeutral(await hidden(raw), INVITATION_WRITE_FAILED, {});
    expect(isUniqueViolation(raw, EMAIL_INDEX)).toBe(false);
  });

  it.each([0, 1, 2, 3, 4])("code au maillon %i (limite : 5 maillons) : code et contrainte de CE maillon gardés", async (depth) => {
    const pg = new postgres.PostgresError({ message: SECRET, code: "23505", constraint_name: TOKEN_INDEX });
    const raw = nested(pg, depth, { constraint: EMAIL_INDEX, constraint_name: EMAIL_INDEX });
    expectNeutral(await hidden(raw), INVITATION_WRITE_FAILED, { code: "23505", constraint: TOKEN_INDEX });
    expectNeutral(await hidden(raw, {}), PASSWORD_MESSAGE, { code: "23505" });
  });

  it("code au-delà de la limite (6e maillon) : erreur neutre quand même, aucune valeur, aucune contrainte d'enveloppe", async () => {
    const pg = new postgres.PostgresError({ message: SECRET, code: "23505", constraint_name: TOKEN_INDEX });
    const raw = nested(pg, 5, { constraint: EMAIL_INDEX });
    const error = await hidden(raw);
    expect(error.message).toBe(INVITATION_WRITE_FAILED);
    expect(ownProps(error).constraint).not.toBe(EMAIL_INDEX);
    expect(everything(error)).not.toContain(SECRET);
  });

  it.each([0, 1, 2, 3])("isUniqueViolation : code au maillon %i (limite : 4 maillons) lu avec sa constraint_name", (depth) => {
    const raw = nested(new postgres.PostgresError({ message: SECRET, code: "23505", constraint_name: TOKEN_INDEX }), depth, { constraint: EMAIL_INDEX });
    expect(isUniqueViolation(raw, EMAIL_INDEX)).toBe(false);
    expect(isUniqueViolation(raw, TOKEN_INDEX)).toBe(true);
  });

  it("isUniqueViolation, doublon sans aucun nom (ni constraint ni constraint_name, ou non texte) : oui quel que soit l'index demandé (T151a)", () => {
    for (const fields of [{}, { constraint: 5 }, { constraint_name: null }, { constraint: null, constraint_name: { n: 1 } }]) {
      const raw = driverError(fields);
      expect(isUniqueViolation(raw, EMAIL_INDEX)).toBe(true);
      expect(isUniqueViolation(raw, TOKEN_INDEX)).toBe(true);
      expect(isUniqueViolation(raw)).toBe(true);
    }
  });

  it("chaîne `cause` circulaire sans code : se termine, neutre, rien gardé", async () => {
    const a = Object.assign(new Error(SECRET), { constraint: EMAIL_INDEX });
    const b = new Error(`enveloppe-qa ${SECRET}`, { cause: a });
    (a as { cause?: unknown }).cause = b;
    expectNeutral(await hidden(b), INVITATION_WRITE_FAILED, {});
    expect(isUniqueViolation(b, EMAIL_INDEX)).toBe(false);
  });

  it.each<[string, unknown, Record<string, string>]>([
    ["texte", `erreur ${SECRET}`, {}],
    ["null", null, {}],
    ["undefined", undefined, {}],
    ["nombre", 23505, {}],
    ["objet simple forme postgres.js", { code: "23505", constraint_name: TOKEN_INDEX, detail: SECRET }, { code: "23505", constraint: TOKEN_INDEX }],
    ["objet simple forme PGlite", { code: "23514", constraint: "t_check", detail: SECRET }, { code: "23514", constraint: "t_check" }],
    ["objet gelé", Object.freeze({ code: "23503", constraint_name: "fk_x", detail: SECRET }), { code: "23503", constraint: "fk_x" }],
    ["objet sans prototype", Object.assign(Object.create(null) as object, { code: "23505", constraint_name: TOKEN_INDEX, where: SECRET }), { code: "23505", constraint: TOKEN_INDEX }],
  ])("valeur rejetée qui n'est pas une Error (%s) : erreur neutre", async (_label, value, own) => {
    expectNeutral(await hidden(value), INVITATION_WRITE_FAILED, own);
  });

  it("option keepConstraint absente ou fausse : jamais de contrainte, même sous constraint_name", async () => {
    for (const options of [{}, { keepConstraint: false }, { message: INVITATION_WRITE_FAILED }]) {
      const error = await hidden(driverError({ constraint_name: TOKEN_INDEX }), options);
      expect(ownProps(error)).toEqual({ code: "23505" });
    }
  });

  it("erreur levée de façon synchrone par l'écriture, forme postgres.js : neutre, contrainte sous `constraint`", async () => {
    const error = await failure(
      hidingDbError(() => {
        throw driverError({ constraint_name: TOKEN_INDEX });
      }, INVITATION),
    );
    expectNeutral(error, INVITATION_WRITE_FAILED, { code: "23505", constraint: TOKEN_INDEX });
  });

  it("raw et neutre se lisent pareil par isUniqueViolation (formes variées, code dans les 4 premiers maillons)", async () => {
    const shapes: unknown[] = [
      driverError({ constraint_name: TOKEN_INDEX }),
      driverError({ constraint_name: EMAIL_INDEX }),
      driverError({}),
      driverError({ constraint: EMAIL_INDEX, constraint_name: TOKEN_INDEX }),
      driverError({ constraint: 1, constraint_name: EMAIL_INDEX }),
      driverError({ code: "23503", constraint_name: EMAIL_INDEX }),
      nested(driverError({ constraint_name: TOKEN_INDEX }), 2, { constraint_name: EMAIL_INDEX }),
      nested({ code: "23505" }, 3, { constraint: EMAIL_INDEX }),
    ];
    for (const raw of shapes) {
      const neutral = await hidden(raw);
      for (const name of [undefined, EMAIL_INDEX, TOKEN_INDEX]) {
        expect(isUniqueViolation(neutral, name), `${everything(raw).slice(0, 60)} / ${name}`).toBe(isUniqueViolation(raw, name));
      }
    }
  });
});

// --- Parcours sur un vrai PostgreSQL ------------------------------------------

describe.skipIf(!POSTGRES_BIN)("T205 QA : parcours sur un vrai PostgreSQL (pilote postgres.js)", () => {
  const BASE = "t205qa";
  const LINK_SECRET = "secret-de-test-invitations-t205qa-0123456789";
  let pg: PostgresReel;
  let handle: DatabaseHandle;
  let auth: Auth;
  let n = 0;
  const ids = { A: "qa-client-a", B: "qa-client-b", admin: "qa-admin", userA: "qa-user-a" };
  const admin = () => ({ userId: ids.admin, role: "admin" as const, clientId: null });
  const address = (prefix: string) => `${prefix}-t205qa-${(n += 1)}@example.com`;
  const services = () => ({
    invitations: createInvitationService({ db: handle.db, auth, secret: LINK_SECRET }),
    team: createTeamService({ db: handle.db, auth, secret: LINK_SECRET }),
    emailChange: createEmailChangeService({ db: handle.db, auth, secret: LINK_SECRET }),
    session: createAuthService({ db: handle.db, auth }),
  });

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-T205-QA");
    await pg.creerBase(BASE);
    handle = createDatabase(pg.url(BASE));
    await handle.migrate();
    const { db } = handle;
    await db.insert(clients).values([
      { id: ids.A, name: "Le Comptoir" },
      { id: ids.B, name: "Boulangerie Martin" },
    ]);
    await db.insert(users).values([
      { id: ids.admin, email: "admin-t205qa@example.com", name: "Admin Tevee", role: "admin" },
      { id: ids.userA, email: "gerant-a-t205qa@example.com", name: "Gérant A", role: "client", clientId: ids.A },
    ]);
    await db.insert(serviceState).values({ id: 1, emailEnabled: true });
    auth = createAuth(db, { baseURL: "http://localhost:3000" });
  }, 180_000);
  afterAll(async () => {
    await handle?.close();
    await pg?.arreter();
  }, 60_000);
  beforeEach(() => {
    seen.tokens.length = 0;
    seen.links.length = 0;
    seen.forced.length = 0;
  });

  async function snapshot() {
    const { db } = handle;
    return {
      users: await db.select().from(users).orderBy(asc(users.id)),
      accounts: await db.select().from(accounts).orderBy(asc(accounts.id)),
      invitations: await db.select().from(invitations).orderBy(asc(invitations.id)),
      emailChangeNotices: await db.select().from(emailChangeNotices).orderBy(asc(emailChangeNotices.id)),
      audit: await db.select().from(auditLog).orderBy(asc(auditLog.id)),
    };
  }

  /** Erreur neutre d'invitation : message, code, contrainte ; jamais « adresse déjà prise » ; aucun jeton, empreinte ni lien. */
  function expectInvitationNeutral(error: Error, code: string, constraint: string | undefined) {
    expect(error).not.toBeInstanceOf(ValidationError);
    expectNeutral(error, INVITATION_WRITE_FAILED, constraint === undefined ? { code } : { code, constraint });
    expect(isUniqueViolation(error, EMAIL_INDEX)).toBe(false);
    const secrets = [...seen.tokens, ...seen.tokens.map(hashInvitationToken), ...seen.links];
    const printed = [everything(error), String(error.stack), JSON.stringify(error)].join("\n");
    for (const s of secrets) expect(printed.includes(s), `${s.slice(0, 8)}…`).toBe(false);
  }

  async function expectEmailTaken(promise: Promise<unknown>) {
    const error = await failure(promise);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).messageRef?.key).toBe("admin.error.emailTaken");
  }

  /** Jeton d'une invitation existante (son empreinte est déjà en base). */
  async function existingToken(): Promise<string> {
    await services().invitations.createInvitation(admin(), { clientId: ids.A, email: address("existante"), name: "Invitation existante" });
    return seen.tokens.at(-1)!;
  }

  /** Déclencheur temporaire à l'insertion dans une table (retiré après `run`) : les mises à jour (ancienne invitation remplacée) passent. */
  async function withTrigger<T>(table: string, body: string, run: () => Promise<T>): Promise<T> {
    const name = `qa_t205_${(n += 1)}`;
    await handle.db.execute(sql.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} END $$`));
    await handle.db.execute(sql.raw(`CREATE TRIGGER ${name} BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`));
    try {
      return await run();
    } finally {
      await handle.db.execute(sql.raw(`DROP TRIGGER ${name} ON ${table}`));
      await handle.db.execute(sql.raw(`DROP FUNCTION ${name}()`));
    }
  }

  interface Caller {
    name: string;
    prepare: () => Promise<() => Promise<unknown>>;
  }
  const invitationCallers: Caller[] = [
    {
      name: "création d'un compte commerçant par invitation",
      prepare: async () => () => services().invitations.createInvitation(admin(), { clientId: ids.A, email: address("nouveau"), name: "Nouveau" }),
    },
    {
      name: "renvoi de l'invitation d'un commerçant",
      prepare: async () => {
        const { user } = await services().invitations.createInvitation(admin(), { clientId: ids.A, email: address("renvoi"), name: "À renvoyer" });
        return () => services().invitations.resendInvitation(admin(), { clientId: ids.A, userId: user.id });
      },
    },
    {
      name: "invitation d'un membre de l'équipe",
      prepare: async () => () => services().team.inviteMember(admin(), { email: address("equipe"), name: "Membre" }),
    },
    {
      name: "renvoi de l'invitation d'un membre de l'équipe",
      prepare: async () => {
        const { user } = await services().team.inviteMember(admin(), { email: address("equipe-renvoi"), name: "Membre à renvoyer" });
        return () => services().team.resendInvitation(admin(), { userId: user.id });
      },
    },
    {
      name: "changement d'adresse d'un compte invité",
      prepare: async () => {
        const { user } = await services().invitations.createInvitation(admin(), { clientId: ids.A, email: address("adresse"), name: "Adresse" });
        return () => services().emailChange.changeEmail(admin(), { userId: user.id, email: address("nouvelle") });
      },
    },
  ];

  it("témoin : le pilote de la production nomme bien la contrainte `constraint_name` (pas `constraint`)", async () => {
    const token = await existingToken();
    const raw = await failure(
      Promise.resolve(
        handle.db.insert(invitations).values({
          userId: ids.userA,
          clientId: ids.A,
          tokenHash: hashInvitationToken(token),
          linkCiphertext: `lien-${SECRET}`,
          expiresAt: sql`now()` as never,
        }),
      ),
    );
    const cause = raw.cause as unknown as Record<string, unknown>;
    expect((raw.cause as Error).name).toBe("PostgresError");
    expect(cause.constraint_name).toBe(TOKEN_INDEX);
    expect("constraint" in cause).toBe(false);
  });

  for (const caller of invitationCallers) {
    it(`${caller.name} : empreinte déjà prise → erreur neutre avec la contrainte, pas « adresse déjà prise », rien d'écrit`, async () => {
      const token = await existingToken();
      const run = await caller.prepare();
      const before = await snapshot();
      seen.tokens.length = 0;
      seen.links.length = 0;
      seen.forced.push(token);
      const error = await failure(run());
      expect(seen.forced).toEqual([]);
      expectInvitationNeutral(error, "23505", TOKEN_INDEX);
      expect(await snapshot()).toEqual(before);
    });

    it(`${caller.name} : contrainte check refusée (nom sous constraint_name) → neutre, code et contrainte gardés`, async () => {
      const run = await caller.prepare();
      const before = await snapshot();
      seen.tokens.length = 0;
      seen.links.length = 0;
      const error = await withTrigger(
        "invitations",
        `RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'qa_invitation_check',
           MESSAGE = 'refus ' || NEW.token_hash, DETAIL = 'Failing row contains (' || NEW.token_hash || ', ' || NEW.link_ciphertext || ').';`,
        () => failure(run()),
      );
      expectInvitationNeutral(error, "23514", "qa_invitation_check");
      expect(await snapshot()).toEqual(before);
    });

    it(`${caller.name} : erreur sans contrainte, code quelconque (P0001) → neutre, code seul`, async () => {
      const run = await caller.prepare();
      const before = await snapshot();
      seen.tokens.length = 0;
      seen.links.length = 0;
      const error = await withTrigger("invitations", `RAISE EXCEPTION 'panne %', NEW.token_hash;`, () => failure(run()));
      expectInvitationNeutral(error, "P0001", undefined);
      expect(await snapshot()).toEqual(before);
    });
  }

  it("clé étrangère réelle (client de l'invitation ≠ client du compte) → neutre, code 23503 et nom de la clé", async () => {
    const before = await snapshot();
    const error = await failure(
      handle.db.transaction((tx) =>
        insertInvitation(
          tx,
          admin(),
          { userId: ids.userA, clientId: ids.B, email: "gerant-a-t205qa@example.com" },
          { id: randomUUID(), tokenHash: hashInvitationToken(SECRET), linkCiphertext: `lien-${SECRET}` },
          "invitation.resend",
        ),
      ),
    );
    expectNeutral(error, INVITATION_WRITE_FAILED, { code: "23503", constraint: "invitations_user_client_fk" });
    expect(isUniqueViolation(error, EMAIL_INDEX)).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  it("clé étrangère réelle (rôle de l'invitation ≠ rôle du compte) → neutre, code 23503 et nom de la clé", async () => {
    const before = await snapshot();
    const error = await failure(
      handle.db.transaction((tx) =>
        insertInvitation(
          tx,
          admin(),
          { userId: ids.admin, clientId: ids.A, email: "admin-t205qa@example.com" },
          { id: randomUUID(), tokenHash: hashInvitationToken(`${SECRET}-2`), linkCiphertext: `lien-${SECRET}` },
          "invitation.create",
        ),
      ),
    );
    const own = ownProps(error);
    expect(own.code).toBe("23503");
    expect(own.constraint).toMatch(/^invitations_user_(role|client)_fk$/);
    expectNeutral(error, INVITATION_WRITE_FAILED, { code: "23503", constraint: own.constraint as string });
    expect(isUniqueViolation(error, EMAIL_INDEX)).toBe(false);
    expect(await snapshot()).toEqual(before);
  });

  /** Adresse insérée par une autre connexion, pas encore validée : la demande passe la vérification, puis l'index unique tranche. */
  async function realRace(email: string, attempt: () => Promise<unknown>): Promise<Error> {
    const other = postgres(pg.url(BASE), { max: 1, onnotice: () => {} });
    const watcher = postgres(pg.url(BASE), { max: 1, onnotice: () => {} });
    try {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let inserted!: () => void;
      const ready = new Promise<void>((resolve) => (inserted = resolve));
      const tx = other.begin(async (q) => {
        await q`insert into users (id, email, name, role, client_id) values (${randomUUID()}, ${email}, 'Course', 'client', ${ids.B})`;
        inserted();
        await held;
      });
      await ready;
      const result = failure(attempt());
      // Attendre que la demande soit bloquée sur l'index (verrou), puis valider l'autre transaction.
      let blocked = false;
      for (let i = 0; i < 150 && !blocked; i++) {
        const rows = await watcher`select count(*)::int as n from pg_stat_activity where datname = ${BASE} and wait_event_type = 'Lock'`;
        blocked = (rows[0] as { n: number }).n > 0;
        if (!blocked) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      release();
      // La demande a bien passé la vérification et attendu sur l'index : c'est l'index qui tranche.
      expect(blocked).toBe(true);
      await tx;
      return await result;
    } finally {
      await other.end({ timeout: 1 });
      await watcher.end({ timeout: 1 });
    }
  }

  const raceCallers: { name: string; run: (email: string) => Promise<() => Promise<unknown>> }[] = [
    { name: "création commerçant par invitation", run: async (email) => () => services().invitations.createInvitation(admin(), { clientId: ids.A, email: email.toUpperCase(), name: "Doublon" }) },
    { name: "invitation de l'équipe", run: async (email) => () => services().team.inviteMember(admin(), { email, name: "Doublon" }) },
    {
      name: "changement d'adresse d'un compte invité",
      run: async (email) => {
        const { user } = await services().invitations.createInvitation(admin(), { clientId: ids.A, email: address("change"), name: "Change" });
        return () => services().emailChange.changeEmail(admin(), { userId: user.id, email });
      },
    },
    { name: "changement d'adresse d'un compte avec mot de passe", run: async (email) => () => services().emailChange.changeEmail(admin(), { userId: ids.userA, email }) },
    { name: "commerçant avec mot de passe initial", run: async (email) => () => services().session.createClientUser(admin(), { clientId: ids.A, email, name: "Doublon" }) },
    { name: "membre de l'équipe avec mot de passe initial", run: async (email) => () => services().team.createMemberWithInitialPassword(admin(), { email, name: "Doublon" }) },
  ];

  for (const caller of raceCallers) {
    it(`${caller.name} : adresse prise pendant la demande (vrai index unique, constraint_name) → « adresse déjà prise », rien d'écrit par la demande`, async () => {
      const email = address("course");
      const attempt = await caller.run(email);
      const before = await snapshot();
      const error = await realRace(email, attempt);
      expect(error, everything(error).slice(0, 300)).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).messageRef?.key).toBe("admin.error.emailTaken");
      const after = await snapshot();
      // Seule la ligne de l'autre connexion a été ajoutée.
      expect(after.users.length).toBe(before.users.length + 1);
      expect({ ...after, users: undefined }).toEqual({ ...before, users: undefined });
    }, 30_000);
  }

  it("adresse déjà prise (vérification, casse différente) : tous les parcours → « adresse déjà prise »", async () => {
    const s = services();
    const taken = "GERANT-A-T205QA@example.com";
    const { user } = await s.invitations.createInvitation(admin(), { clientId: ids.A, email: address("invite"), name: "Invité" });
    const before = await snapshot();
    await expectEmailTaken(s.invitations.createInvitation(admin(), { clientId: ids.A, email: taken, name: "Doublon" }));
    await expectEmailTaken(s.team.inviteMember(admin(), { email: taken, name: "Doublon" }));
    await expectEmailTaken(s.emailChange.changeEmail(admin(), { userId: user.id, email: taken }));
    await expectEmailTaken(s.session.createClientUser(admin(), { clientId: ids.A, email: taken, name: "Doublon" }));
    await expectEmailTaken(s.team.createMemberWithInitialPassword(admin(), { email: taken, name: "Doublon" }));
    expect(await snapshot()).toEqual(before);
  });

  for (const who of ["commerçant", "membre de l'équipe"] as const) {
    it(`mot de passe initial (${who}) refusé par la base (check, empreinte dans le détail) → message du mot de passe, code seul, rien d'écrit`, async () => {
      const before = await snapshot();
      const error = await withTrigger(
        "accounts",
        `RAISE EXCEPTION USING ERRCODE = 'check_violation', CONSTRAINT = 'qa_accounts_check',
           MESSAGE = 'refus ' || coalesce(NEW.password, ''), DETAIL = 'Failing row contains (' || coalesce(NEW.password, '') || ').';`,
        () =>
          failure(
            who === "commerçant"
              ? services().session.createClientUser(admin(), { clientId: ids.A, email: address("mdp"), name: "Mot de passe" })
              : services().team.createMemberWithInitialPassword(admin(), { email: address("mdp-equipe"), name: "Mot de passe" }),
          ),
      );
      expect(error).not.toBeInstanceOf(ValidationError);
      expectNeutral(error, PASSWORD_MESSAGE, { code: "23514" });
      expect(everything(error)).not.toMatch(/\$argon2|scrypt|[0-9a-f]{32}:[0-9a-f]{64}/i);
      expect(await snapshot()).toEqual(before);
    });
  }
});
