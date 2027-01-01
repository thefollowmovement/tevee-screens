// QA T205 (tour 2) — l'erreur sans donnée de l'app web (`hideQueryData`) garde
// le nom de la contrainte violée. Cas limites : noms piégés (Unicode, `$`,
// 63/64 caractères, `=`, parenthèses, guillemets, saut de ligne, non-textes,
// propriétés qui lèvent, Proxy), contrainte sur un maillon profond, code
// invalide, erreurs de transaction (échec au `commit`), violations réelles
// check et clé étrangère sur PGlite et sur un vrai PostgreSQL (postgres.js).
// Aucune date fixe : rien ne dépend de la vraie date (règle T38).
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { everything } from "@/server/auth/auth-test-helpers";
import { isUniqueViolation } from "@/server/auth/repositories/users";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createDatabase, type DatabaseHandle } from "./client";
import { hideQueryData } from "./errors-without-data";
import { errorCode } from "./migration-state";
import { users } from "./schema";

const MARKER = "marqueur-qa-t205-5e4d3c2b";
const NAME = /^[a-z_][a-z0-9_$]{0,62}$/i;
const START = "Requête à la base (select users) impossible\u00a0: ";

async function failure(promise: PromiseLike<unknown>): Promise<Error> {
  const error = await Promise.resolve(promise).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

/** Tout ce qui est gardé : seulement `code`, `severity`, `constraint` (identifiant, avec un code) et `cause`. */
function expectOnlyCodes(codes: unknown): void {
  for (let link = codes, depth = 0; link !== undefined; depth++) {
    expect(depth).toBeLessThan(6);
    expect(typeof link).toBe("object");
    const record = link as Record<string, unknown>;
    for (const key of Reflect.ownKeys(record)) expect(["code", "severity", "constraint", "cause"]).toContain(key);
    if (record.constraint !== undefined) {
      expect(record.constraint).toMatch(NAME);
      expect(record.code).toMatch(/^[A-Z0-9_]{1,40}$/);
    }
    link = record.cause;
  }
}

function expectNoData(error: Error, extra: string[] = []): void {
  const printed = [everything(error), JSON.stringify(error), String(error)].join("\n");
  for (const secret of [MARKER, ...extra]) expect(printed.includes(secret), secret.slice(0, 20)).toBe(false);
  expect(printed).not.toMatch(/Key \(|Failed query|Failing row|insert into|constraint_name|detail|\$\d/);
  const { cause, ...own } = error as unknown as Record<string, unknown>;
  expect(Object.keys(own).every((key) => ["code", "severity", "constraint"].includes(key))).toBe(true);
  expectOnlyCodes(cause);
}

describe("QA T205 pièges — erreurs injectées sous Drizzle, remplacées par hideQueryData", () => {
  let handle: DatabaseHandle;
  let next: () => unknown = () => undefined;

  let restore: () => void = () => undefined;

  beforeAll(async () => {
    handle = hideQueryData(createDatabase("pglite:memory"));
    await handle.db.execute(sql`select 1`);
    const client = (handle.db as unknown as { $client: { query: unknown; transaction: unknown } }).$client;
    const { query, transaction } = client;
    const fail = () => Promise.reject(next());
    Object.assign(client, { query: fail, transaction: fail });
    restore = () => Object.assign(client, { query, transaction });
  });
  afterAll(async () => {
    restore();
    await handle?.close();
  });

  /** Le client lève `error` (recréée à chaque appel), Drizzle l'enveloppe, l'erreur sans donnée la remplace. */
  async function replaced(error: () => unknown): Promise<Error> {
    next = error;
    const result = await failure(handle.db.select().from(users));
    expect(result.message.startsWith(START), result.message).toBe(true);
    return result;
  }
  const withConstraint = (constraint: unknown, extra: Record<string, unknown> = {}) => () =>
    Object.assign(new Error(MARKER), { code: "23505", severity: "ERROR", constraint, ...extra });

  it.each([
    ["minuscules", "users_pkey"],
    ["majuscules (insensible à la casse)", "USERS_Email_Lower_IDX"],
    ["souligné en tête", "_qa"],
    ["dollar au milieu et à la fin", "qa$t205$"],
    ["une seule lettre", "q"],
    ["63 caractères (limite de PostgreSQL)", `q${"a".repeat(62)}`],
    ["chiffres après la première lettre", "idx_2027_01_01"],
  ])("nom gardé (%s), sous `constraint`, au maillon du code", async (_label, name) => {
    const error = await replaced(withConstraint(name));
    expect(error.message).toBe(`${START}23505.`);
    expect(error.cause).toEqual({ code: "23505", severity: "ERROR", constraint: name });
    expectNoData(error);
  });

  it.each([
    ["vide", ""],
    ["64 caractères", `q${"a".repeat(63)}`],
    ["très long", "q".repeat(10_000)],
    ["accent", "idx_é"],
    ["accent en tête", "éidx"],
    ["s long (ſ, se replie en s avec le drapeau u)", "\u017fqa"],
    ["signe kelvin (se replie en k avec le drapeau u)", "\u212aqa"],
    ["i sans point turc", "\u0131dx"],
    ["I pointé turc", "\u0130dx"],
    ["lettre pleine chasse", "\uff51a"],
    ["cyrillique qui ressemble à du latin", "\u0430_idx"],
    ["saut de ligne à la fin", "users_pkey\n"],
    ["saut de ligne au début", "\nusers_pkey"],
    ["retour chariot", "users_pkey\r"],
    ["caractère nul", "users_pkey\u0000"],
    ["espace insécable", "users\u00a0pkey"],
    ["espace de largeur nulle", "users\u200bpkey"],
    ["tabulation", "users\tpkey"],
    ["avec =", "email=zoe"],
    ["avec parenthèses", `Key (email)=(${MARKER})`],
    ["guillemets doubles", '"users_pkey"'],
    ["apostrophe", "users_pkey'"],
    ["point (schéma.nom)", "public.users_pkey"],
    ["tiret", "users-pkey"],
    ["commence par un chiffre", "2_idx"],
    ["commence par un dollar", "$1"],
    ["arobase", `zoe@example.com`],
    ["barre oblique", "a/b"],
  ])("nom piégé (%s) : pas gardé, le code reste", async (_label, name) => {
    const error = await replaced(withConstraint(name));
    expect(error.message).toBe(`${START}23505.`);
    expect(error.cause).toEqual({ code: "23505", severity: "ERROR" });
    expectNoData(error, name.length > 0 ? [name] : []);
    // Règle T151a : un 23505 sans nom est pris pour l'index demandé (inchangée par T205).
    expect(isUniqueViolation(error, "users_email_lower_idx")).toBe(true);
  });

  it.each([
    ["nombre", 23505],
    ["bigint", BigInt(1)],
    ["booléen", true],
    ["null", null],
    ["tableau d'un nom", ["users_pkey"]],
    ["objet texte", new String("users_pkey")],
    ["objet avec toString", { toString: () => "users_pkey" }],
    ["symbole", Symbol("users_pkey")],
    ["fonction", () => "users_pkey"],
  ])("contrainte qui n'est pas un texte (%s) : pas gardée, rien ne lève", async (_label, value) => {
    const error = await replaced(withConstraint(value));
    expect(error.cause).toEqual({ code: "23505", severity: "ERROR" });
    expectNoData(error, ["users_pkey"]);
  });

  it("`constraint` non textuel et `constraint_name` valide : le nom du pilote est rendu sous `constraint`", async () => {
    const error = await replaced(withConstraint(42, { constraint_name: "invitations_token_hash_idx" }));
    expect(error.cause).toEqual({ code: "23505", severity: "ERROR", constraint: "invitations_token_hash_idx" });
    expect(isUniqueViolation(error, "users_email_lower_idx")).toBe(false);
    expectNoData(error);
  });

  it("`constraint` valide et `constraint_name` piégé : seul `constraint` est lu", async () => {
    const error = await replaced(withConstraint("invitations_token_hash_idx", { constraint_name: `Key (x)=(${MARKER})` }));
    expect(error.cause).toEqual({ code: "23505", severity: "ERROR", constraint: "invitations_token_hash_idx" });
    expectNoData(error);
  });

  it("`constraint` piégé (pas un identifiant) et `constraint_name` valide : aucun nom, pas de repli", async () => {
    const error = await replaced(withConstraint(`x=${MARKER}`, { constraint_name: "invitations_token_hash_idx" }));
    expect(error.cause).toEqual({ code: "23505", severity: "ERROR" });
    expectNoData(error, ["invitations_token_hash_idx"]);
  });

  it.each([
    ["code absent", {}],
    ["code minuscule", { code: "abc" }],
    ["code avec une valeur", { code: `23505 ${MARKER}` }],
    ["code trop long (41)", { code: "A".repeat(41) }],
    ["code nombre", { code: 23505 }],
    ["code vide", { code: "" }],
  ])("contrainte valide mais %s : pas de nom gardé à ce maillon", async (_label, fields) => {
    const error = await replaced(() => Object.assign(new Error(MARKER), { constraint: "users_pkey", constraint_name: "users_email_lower_idx", ...fields }));
    expect(error.message).not.toContain(MARKER);
    expect(everything(error)).not.toContain("users_pkey");
    expect(everything(error)).not.toContain("users_email_lower_idx");
    expectNoData(error);
  });

  it("getter de `code` qui lève : pas de code, pas de nom, rien ne lève", async () => {
    const error = await replaced(() =>
      Object.defineProperty(Object.assign(new Error(MARKER), { constraint: "users_pkey" }), "code", {
        get() {
          throw new Error(MARKER);
        },
      }),
    );
    expect(everything(error)).not.toContain("users_pkey");
    expectNoData(error);
  });

  it("getter de `constraint` qui lève : comme absent, `constraint_name` lu ; rien ne lève", async () => {
    const trapped = () =>
      Object.defineProperty(Object.assign(new Error(MARKER), { code: "23505", constraint_name: "users_pkey" }), "constraint", {
        get() {
          throw new Error(MARKER);
        },
      });
    const error = await replaced(trapped);
    expect(error.cause).toEqual({ code: "23505", constraint: "users_pkey" });
    expectNoData(error);
  });

  it("getters de `constraint` et `constraint_name` qui lèvent : code seul", async () => {
    const trap = {
      get() {
        throw new Error(MARKER);
      },
    };
    const error = await replaced(() => Object.defineProperties(Object.assign(new Error(MARKER), { code: "23505" }), { constraint: trap, constraint_name: trap }));
    expect(error.cause).toEqual({ code: "23505" });
    expectNoData(error);
  });

  it("nom qui change à chaque lecture : lu une seule fois, la valeur gardée est celle vérifiée", async () => {
    let reads = 0;
    const error = await replaced(() =>
      Object.defineProperty(Object.assign(new Error(MARKER), { code: "23505" }), "constraint", {
        get() {
          reads += 1;
          return reads === 1 ? "users_pkey" : `Key (email)=(${MARKER})`;
        },
      }),
    );
    expect(error.cause).toEqual({ code: "23505", constraint: "users_pkey" });
    expect(reads).toBe(1);
    expectNoData(error);
  });

  it("Proxy dont toute lecture lève : erreur sans donnée, rien ne lève", async () => {
    const error = await replaced(
      () =>
        new Proxy(new Error(MARKER), {
          get() {
            throw new Error(MARKER);
          },
          getPrototypeOf() {
            throw new Error(MARKER);
          },
          ownKeys() {
            throw new Error(MARKER);
          },
          getOwnPropertyDescriptor() {
            throw new Error(MARKER);
          },
          has() {
            throw new Error(MARKER);
          },
        }),
    );
    expectNoData(error);
  });

  it("Proxy révoqué : erreur sans donnée, rien ne lève", async () => {
    const error = await replaced(() => {
      const { proxy, revoke } = Proxy.revocable(Object.assign(new Error(MARKER), { code: "23505", constraint: "users_pkey" }), {});
      revoke();
      return proxy;
    });
    expectNoData(error);
  });

  it("Proxy qui rend un code et des noms : seuls les champs lus et valides sont gardés", async () => {
    const values: Record<string, unknown> = { code: "23514", severity: "ERROR", constraint_name: "users_locale_check", detail: MARKER, table_name: MARKER, schema_name: MARKER };
    const error = await replaced(() => new Proxy({}, { get: (_target, key) => (typeof key === "string" ? values[key] : undefined) }));
    expect(error.message).toBe(`${START}23514.`);
    expect(error.cause).toEqual({ code: "23514", severity: "ERROR", constraint: "users_locale_check" });
    expectNoData(error);
  });

  it("valeurs non-objet levées (texte, nombre, undefined) : erreur sans donnée, sans nom", async () => {
    for (const value of [`constraint users_pkey ${MARKER}`, 23505, undefined, null]) {
      const error = await replaced(() => value);
      expect(everything(error)).not.toContain("users_pkey");
      expectNoData(error);
    }
  });

  it("chaque maillon garde son propre nom, jusqu'à la limite de profondeur (5 maillons avec celui de Drizzle)", async () => {
    const chain = (length: number) => () => {
      let error: unknown;
      for (let i = length; i >= 1; i--) error = Object.assign(new Error(`${MARKER}-${i}`), { code: "23505", constraint: `qa_link_${i}`, cause: error });
      return error;
    };
    const error = await replaced(chain(6));
    // Drizzle (profondeur 0), puis les maillons 1 à 4 ; le 5e et le 6e sont au-delà de la limite.
    let expected: Record<string, unknown> | undefined;
    for (let i = 4; i >= 1; i--) expected = { code: "23505", constraint: `qa_link_${i}`, ...(expected ? { cause: expected } : {}) };
    expect(error.cause).toEqual(expected);
    expect(everything(error)).not.toContain("qa_link_5");
    expect(everything(error)).not.toContain("qa_link_6");
    expectNoData(error);
  });

  it("nom seulement au maillon profond qui a le code ; maillons intermédiaires sans code ni nom gardés", async () => {
    const error = await replaced(() => {
      const deep = Object.assign(new Error(MARKER), { code: "23503", constraint_name: "users_client_id_clients_id_fk" });
      const middle = Object.assign(new Error(MARKER), { constraint: "pas_celle_ci", cause: deep });
      return Object.assign(new Error(MARKER), { cause: middle });
    });
    expect(error.message).toBe(`${START}23503.`);
    expect(error.cause).toEqual({ cause: { cause: { code: "23503", constraint: "users_client_id_clients_id_fk" } } });
    expect(everything(error)).not.toContain("pas_celle_ci");
    expectNoData(error);
  });

  it("contrainte au-delà de la limite de profondeur : ignorée même si le code y est", async () => {
    const error = await replaced(() => {
      let error: unknown = Object.assign(new Error(MARKER), { code: "23505", constraint: "trop_profond" });
      for (let i = 0; i < 4; i++) error = Object.assign(new Error(MARKER), { cause: error });
      return error;
    });
    expect(everything(error)).not.toContain("trop_profond");
    expect(errorCode(error)).toBeNull();
    expectNoData(error);
  });

  it("cause cyclique avec code et nom : fini, nom gardé, rien ne lève", async () => {
    const error = await replaced(() => {
      const looping = Object.assign(new Error(MARKER), { code: "23505", constraint: "users_pkey" });
      return Object.assign(looping, { cause: looping });
    });
    expect((error.cause as { constraint?: unknown }).constraint).toBe("users_pkey");
    expectNoData(error);
  });
});

/** Maillon qui porte le code lu par l'app (celui de `errorCode`). */
function linkWithCode(error: unknown): Record<string, unknown> {
  for (let link = error, depth = 0; typeof link === "object" && link !== null && depth < 5; depth++) {
    if (typeof (link as { code?: unknown }).code === "string") return link as Record<string, unknown>;
    link = (link as { cause?: unknown }).cause;
  }
  throw new Error("aucun code");
}

const LONG_63 = `qa_t205_${"x".repeat(55)}`;

function realDatabase(open: () => Promise<DatabaseHandle>) {
  let handle: DatabaseHandle;
  beforeAll(async () => {
    handle = hideQueryData(await open());
    await handle.db.execute(sql.raw(`CREATE TABLE qa_t205_parent (id text PRIMARY KEY)`));
    await handle.db.execute(
      sql.raw(`CREATE TABLE qa_t205_lines (
        id serial PRIMARY KEY,
        v text,
        parent text CONSTRAINT qa_t205_lines_parent_fk REFERENCES qa_t205_parent (id) DEFERRABLE INITIALLY DEFERRED,
        CONSTRAINT ${LONG_63} CHECK (v NOT LIKE 'long63%'),
        CONSTRAINT qa$t205_dollar CHECK (v NOT LIKE 'dollar%'),
        CONSTRAINT "QA_T205_Upper" CHECK (v NOT LIKE 'upper%'),
        CONSTRAINT "qa t205 é" CHECK (v NOT LIKE 'accent%'),
        CONSTRAINT "qa=(t205)" CHECK (v NOT LIKE 'egal%'),
        CONSTRAINT "qa""t205" CHECK (v NOT LIKE 'guillemet%')
      )`),
    );
  }, 180_000);
  afterAll(() => handle?.close());

  const insertLine = (db: Pick<DatabaseHandle["db"], "execute">, v: string, parent: string | null = null) =>
    db.execute(sql`insert into qa_t205_lines (v, parent) values (${v}, ${parent})`);

  it("violation check réelle (users_locale_check) : code 23514 et nom gardés, aucune valeur", async () => {
    const email = `${MARKER}@example.com`;
    const error = await failure(handle.db.insert(users).values({ email, name: MARKER, role: "admin", locale: "xx" as never }));
    expect(error.message).toBe("Requête à la base (insert users) impossible\u00a0: 23514.");
    expect(error.cause).toEqual({ code: "23514", severity: "ERROR", constraint: "users_locale_check" });
    expectNoData(error, [email, "xx"]);
  });

  it("violation de clé étrangère réelle (users → clients) : code 23503 et nom gardés, aucune valeur", async () => {
    const clientId = `client-${MARKER}`;
    const error = await failure(handle.db.insert(users).values({ email: `fk-${MARKER}@example.com`, name: "Fk", role: "client", clientId }));
    expect(error.message).toBe("Requête à la base (insert users) impossible\u00a0: 23503.");
    expect(error.cause).toEqual({ code: "23503", severity: "ERROR", constraint: "users_client_id_clients_id_fk" });
    expectNoData(error, [clientId]);
  });

  it.each([
    ["63 caractères", "long63", LONG_63],
    ["dollar", "dollar", "qa$t205_dollar"],
    ["majuscules (nom entre guillemets)", "upper", "QA_T205_Upper"],
  ])("nom réel gardé (%s)", async (_label, prefix, name) => {
    const v = `${prefix}-${MARKER}`;
    const error = await failure(insertLine(handle.db, v));
    expect(error.message).toBe("Requête à la base (sans détail) impossible\u00a0: 23514.");
    expect(error.cause).toEqual({ code: "23514", severity: "ERROR", constraint: name });
    expectNoData(error, [v]);
  });

  it.each([
    ["espace et accent", "accent", "qa t205 é"],
    ["= et parenthèses", "egal", "qa=(t205)"],
    ["guillemet", "guillemet", 'qa"t205'],
  ])("nom réel piégé (%s) : pas gardé, le code reste", async (_label, prefix, name) => {
    const v = `${prefix}-${MARKER}`;
    const error = await failure(insertLine(handle.db, v));
    expect(error.cause).toEqual({ code: "23514", severity: "ERROR" });
    expectNoData(error, [v, name]);
  });

  it("clé étrangère différée qui échoue au `commit` : erreur de transaction sans donnée, avec code et nom", async () => {
    const parent = `parent-${MARKER}`;
    const error = await failure(handle.db.transaction(async (tx) => void (await insertLine(tx, "ok", parent))));
    expect(error.message).toBe("Requête à la base (transaction) impossible\u00a0: 23503.");
    const { code, severity, constraint } = linkWithCode(error);
    expect({ code, severity, constraint }).toEqual({ code: "23503", severity: "ERROR", constraint: "qa_t205_lines_parent_fk" });
    expectNoData(error, [parent]);
    // Rien n'a été écrit.
    const [row] = await handle.db.execute<{ n: number }>(sql`select count(*)::int as n from qa_t205_lines where parent = ${parent}`).then((r) =>
      Array.isArray(r) ? r : (r as { rows: { n: number }[] }).rows,
    );
    expect(row!.n).toBe(0);
  });

  it("clé étrangère différée dans une transaction imbriquée : l'échec arrive au `commit` de la transaction extérieure", async () => {
    const parent = `imbrique-${MARKER}`;
    const error = await failure(handle.db.transaction(async (tx) => tx.transaction(async (inner) => void (await insertLine(inner, "ok", parent)))));
    expect(error.message).toBe("Requête à la base (transaction) impossible\u00a0: 23503.");
    expect(linkWithCode(error).constraint).toBe("qa_t205_lines_parent_fk");
    expectNoData(error, [parent]);
  });

  it("violation dans une transaction, relevée par le travail : la même erreur sans donnée, avec son nom", async () => {
    const v = `long63-tx-${MARKER}`;
    let inside: unknown;
    const error = await failure(
      handle.db.transaction(async (tx) => {
        try {
          await insertLine(tx, v);
        } catch (e) {
          inside = e;
          throw e;
        }
      }),
    );
    expect(error).toBe(inside);
    expect(error.cause).toEqual({ code: "23514", severity: "ERROR", constraint: LONG_63 });
    expectNoData(error, [v]);
  });

  it("violation dans un point de sauvegarde rattrapée : la transaction extérieure continue et réussit", async () => {
    const v = `dollar-sp-${MARKER}`;
    const kept = await handle.db.transaction(async (tx) => {
      const inner = await failure(tx.transaction(async (sp) => void (await insertLine(sp, v))));
      expect(inner.cause).toEqual({ code: "23514", severity: "ERROR", constraint: "qa$t205_dollar" });
      expectNoData(inner, [v]);
      await tx.execute(sql`insert into qa_t205_parent (id) values ('sp-ok')`);
      return "ok";
    });
    expect(kept).toBe("ok");
  });
}

describe("QA T205 base réelle — PGlite", () => {
  realDatabase(async () => {
    const handle = createDatabase("pglite:memory");
    await handle.migrate();
    return handle;
  });
});

describe.skipIf(!POSTGRES_BIN)("QA T205 base réelle — vrai PostgreSQL (postgres.js, `constraint_name`)", () => {
  let pg: PostgresReel;
  afterAll(async () => {
    await pg?.arreter();
  }, 60_000);
  realDatabase(async () => {
    pg = await demarrerPostgres("Mdp-Factice-T205-QA2");
    await pg.creerBase("erreurs_t205_qa");
    const handle = createDatabase(pg.url("erreurs_t205_qa"));
    await handle.migrate();
    return handle;
  });
});
