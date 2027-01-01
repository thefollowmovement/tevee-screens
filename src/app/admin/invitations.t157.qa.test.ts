// T157 (QA) : cas limites des deux reprises de T107a.
// (1) Une invitation qui ne peut pas être enregistrée : autres pannes que la
// contrainte violée (connexion perdue, délai dépassé, erreur sans code, code
// caché loin dans la chaîne `cause`, cause en boucle, valeur levée qui n'est
// pas une Error…) → toujours l'erreur neutre, jamais l'empreinte du jeton, le
// lien chiffré ni le texte de la base ; la page d'erreur de l'action non plus.
// Doublon d'adresse « en course » (index unique) → « adresse déjà prise » en
// français et en anglais ; doublon d'un AUTRE index → jamais « adresse prise ».
// (2) Les autres « introuvable » (sans clé) gardent exactement leur message
// d'avant dans les actions admin, en français et en anglais.
// Isolation : un admin « dans l'espace » du client A ne renvoie ni ne lit les
// invitations du client B (refus neutre, le même qu'il y ait une invitation ou
// non) ; un commerçant est refusé ; rien n'est écrit.
// Aucune date dans ces tests : l'heure de la base suit l'horloge du test.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translateAdmin } from "@/i18n/admin";
import { breakQueries, createAuthFixture, EMAILS, everything, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createEmailChangeService } from "@/server/auth/email-change";
import { AccessDeniedError, NotFoundError, ValidationError } from "@/server/auth/errors";
import { hashInvitationToken } from "@/server/auth/invitation-token";
import { createInvitationService } from "@/server/auth/invitations";
import { hidingDbError } from "@/server/auth/db-error";
import { createTeamService } from "@/server/auth/team";
import { auditLog, invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { TeamMemberFormState, TeamResendState } from "./equipe/actions";
import type { EmailChangeFormState, InviteFormState, ResendFormState } from "./gestion-actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
// Jetons tirés et liens chiffrés : ce qui ne doit JAMAIS sortir dans une erreur.
const seen = vi.hoisted(() => ({ tokens: [] as string[], links: [] as string[] }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound("404");
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: () => undefined,
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
vi.mock("@/server/auth/invitation-token", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/auth/invitation-token")>();
  return {
    ...actual,
    generateInvitationToken: () => {
      const token = actual.generateInvitationToken();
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

const SECRET = "secret-de-test-invitations-t157-qa-0123456789";
const NBSP = "\u00a0";
const INVITATION_WRITE_FAILED = `Enregistrement de l'invitation impossible${NBSP}: erreur de la base de données.`;
const INVITATION_FR = `Aucune invitation pour ce compte${NBSP}: rechargez la page.`;
const INVITATION_EN = "There is no invitation for this account: reload the page.";
/** Texte glissé dans les pannes simulées : ne doit jamais ressortir. */
const MARKER = "MARQUEUR-SECRET-T157-QA";
const INVITATION_INSERT = (text: string) => /^\s*insert into "invitations"/i.test(text);
const USERS_INSERT = (text: string) => /^\s*insert into "users"/i.test(text);

let f: AuthFixture;
let storageDir: string;
let ip = 0;
let n = 0;

const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const adminInSpaceA = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.A });
const merchant = (who: "A" | "B") =>
  who === "A"
    ? { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A }
    : { userId: f.ids.userB, role: "client" as const, clientId: f.ids.B };
const services = () => ({
  invitations: createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET }),
  team: createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET }),
  emailChange: createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET }),
});
const address = (prefix: string) => `${prefix}-t157qa-${(n += 1)}@example.com`;

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t157qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  vi.stubEnv("BETTER_AUTH_SECRET", SECRET);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
beforeEach(async () => {
  const { db } = f.handle;
  state.headers = new Headers();
  seen.tokens.length = 0;
  seen.links.length = 0;
  await db.delete(sessions);
  await db.delete(invitations);
  await db.delete(auditLog);
  await db.delete(users).where(sql`${users.id} not in (${f.ids.admin}, ${f.ids.userA}, ${f.ids.userB})`);
  await db.update(users).set({ active: true, locale: "fr" });
  await db.delete(serviceState);
  await db.insert(serviceState).values({ id: 1, emailEnabled: true });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Tout ce qui pourrait changer en base : comptes, invitations, audit. */
async function snapshot() {
  const { db } = f.handle;
  return {
    users: await db.select().from(users).orderBy(asc(users.id)),
    invitations: await db.select().from(invitations).orderBy(asc(invitations.id)),
    audit: await db.select().from(auditLog).orderBy(asc(auditLog.id)),
  };
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

/** Aucun secret (jeton, empreinte, lien chiffré, marqueur) dans aucune forme imprimable de `value`. */
function expectNoSecret(value: unknown, extra: readonly string[] = []) {
  const secrets = [...seen.tokens, ...seen.tokens.map(hashInvitationToken), ...seen.links, MARKER, ...extra];
  const texts = [String(value), everything(value), JSON.stringify(value) ?? ""];
  if (value instanceof Error) texts.push(String(value.stack));
  for (const text of texts) {
    for (const secret of secrets) expect(text.includes(secret), `${secret.slice(0, 10)}… dans « ${text.slice(0, 120)} »`).toBe(false);
  }
}

/** Erreur neutre de l'invitation : message fixe, `code` (et contrainte) attendus, sans cause. */
function expectNeutral(error: Error, code: string | undefined, constraint?: string) {
  expect(error).not.toBeInstanceOf(ValidationError);
  expect(error).not.toBeInstanceOf(NotFoundError);
  expect(error.message).toBe(INVITATION_WRITE_FAILED);
  expect(error.cause).toBeUndefined();
  if (code === undefined) expect("code" in error).toBe(false);
  else expect((error as { code?: unknown }).code).toBe(code);
  if (constraint === undefined) expect("constraint" in error).toBe(false);
  else expect((error as { constraint?: unknown }).constraint).toBe(constraint);
  expectNoSecret(error);
}

// --- hidingDbError seul : formes d'erreur inhabituelles -------------------------

describe("T157 QA : hidingDbError face à des erreurs inhabituelles", () => {
  const OPTIONS = { message: INVITATION_WRITE_FAILED, keepConstraint: true };
  const thrown = (value: unknown) => failure(hidingDbError(() => Promise.reject(value), OPTIONS));

  it("écriture réussie : la valeur est rendue telle quelle", async () => {
    expect(await hidingDbError(() => Promise.resolve({ ok: 1 }), OPTIONS)).toEqual({ ok: 1 });
  });

  it("erreur sans aucun code (message et détail avec un secret) : neutre, ni code, ni contrainte, ni cause", async () => {
    const error = await thrown(Object.assign(new Error(`échec ${MARKER}`), { detail: MARKER, constraint: "invitations_token_hash_idx" }));
    expectNeutral(error, undefined);
  });

  it("code qui n'est pas un texte (nombre, objet) : pas recopié, et la contrainte non plus", async () => {
    expectNeutral(await thrown(Object.assign(new Error(MARKER), { code: 23505, constraint: "invitations_token_hash_idx" })), undefined);
    expectNeutral(await thrown(Object.assign(new Error(MARKER), { code: { value: MARKER }, constraint: "x" })), undefined);
  });

  it("contrainte qui n'est pas un texte : seul le code est gardé", async () => {
    const error = await thrown(Object.assign(new Error(MARKER), { code: "23514", constraint: { name: MARKER } }));
    expectNeutral(error, "23514");
  });

  // T205 : la contrainte de la forme postgres.js est maintenant gardée, sous le nom `constraint` (avant : perdue).
  it("forme du pilote de la production (postgres.js : `constraint_name`) : code et contrainte gardés (sous `constraint`), aucune valeur recopiée", async () => {
    const pgError = Object.assign(new Error(`duplicate key ${MARKER}`), {
      code: "23514",
      constraint_name: "invitations_role_client_check",
      detail: `Failing row contains (${MARKER}).`,
      table_name: "invitations",
    });
    const error = await thrown(new Error(`Failed query: insert into "invitations" params: ${MARKER}`, { cause: pgError }));
    expectNeutral(error, "23514", "invitations_role_client_check");
    expect("constraint_name" in error).toBe(false);
  });

  it("code caché au 4e niveau de `cause`, un secret à chaque niveau : code et contrainte de CE niveau gardés, rien d'autre", async () => {
    const deepest = Object.assign(new Error(`niveau 4 ${MARKER}`), { code: "23514", constraint: "t157_qa_contrainte", detail: MARKER });
    const level3 = Object.assign(new Error(`niveau 3 ${MARKER}`), { cause: deepest, constraint: "pas_celle_ci" });
    const level2 = new Error(`niveau 2 ${MARKER}`, { cause: level3 });
    const top = new Error(`niveau 1 ${MARKER}`, { cause: level2 });
    expectNeutral(await thrown(top), "23514", "t157_qa_contrainte");
  });

  it("code trop profond (7e niveau) : neutre, sans code (rien n'est lu au-delà)", async () => {
    let e: Error = Object.assign(new Error(MARKER), { code: "23505", constraint: "invitations_token_hash_idx" });
    for (let i = 0; i < 6; i++) e = new Error(`${MARKER} ${i}`, { cause: e });
    expectNeutral(await thrown(e), undefined);
  });

  it("cause en boucle (l'erreur est sa propre cause) : pas de boucle infinie, neutre", async () => {
    const loop = new Error(MARKER) as Error & { cause?: unknown };
    loop.cause = loop;
    expectNeutral(await thrown(loop), undefined);
  });

  it("valeur levée qui n'est pas une Error (texte avec un secret, null, objet nu) : neutre", async () => {
    expectNeutral(await thrown(`texte ${MARKER}`), undefined);
    expectNeutral(await thrown(null), undefined);
    expectNeutral(await thrown(undefined), undefined);
    expectNeutral(await thrown({ code: "57014", message: MARKER, constraint: "c" }), "57014", "c");
  });

  it("AggregateError : les erreurs regroupées ne sont pas recopiées", async () => {
    expectNeutral(await thrown(new AggregateError([new Error(MARKER), Object.assign(new Error(MARKER), { code: "23505" })], MARKER)), undefined);
  });

  it("erreur levée tout de suite (sans promesse) par l'écriture : neutre aussi", async () => {
    const error = await failure(
      hidingDbError(() => {
        throw Object.assign(new Error(MARKER), { code: "08006" });
      }, OPTIONS),
    );
    expectNeutral(error, "08006");
  });

  it("non-régression mot de passe (sans options) : message du mot de passe, code gardé, contrainte JAMAIS gardée", async () => {
    const error = await failure(
      hidingDbError(() => Promise.reject(Object.assign(new Error(MARKER), { code: "23505", constraint: "accounts_pkey" }))),
    );
    expect(error.message).toBe(`Enregistrement du mot de passe impossible${NBSP}: erreur de la base de données.`);
    expect((error as { code?: unknown }).code).toBe("23505");
    expect("constraint" in error).toBe(false);
    expect(error.cause).toBeUndefined();
    expectNoSecret(error);
  });
});

// --- Les appelants, avec d'autres pannes que la contrainte violée ------------

interface Caller {
  name: string;
  prepare: () => Promise<() => Promise<unknown>>;
}
const callers: Caller[] = [
  {
    name: "création d'un compte commerçant par invitation",
    prepare: async () => () => services().invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("nouveau"), name: "Nouveau" }),
  },
  {
    name: "renvoi commerçant",
    prepare: async () => {
      const { user } = await services().invitations.createInvitation(admin(), { clientId: f.ids.B, email: address("renvoi"), name: "Renvoi" });
      return () => services().invitations.resendInvitation(admin(), { clientId: f.ids.B, userId: user.id });
    },
  },
  {
    name: "invitation équipe Tevee",
    prepare: async () => () => services().team.inviteMember(admin(), { email: address("equipe"), name: "Membre" }),
  },
  {
    name: "renvoi équipe Tevee",
    prepare: async () => {
      const { user } = await services().team.inviteMember(admin(), { email: address("equipe-renvoi"), name: "Membre" });
      return () => services().team.resendInvitation(admin(), { userId: user.id });
    },
  },
  {
    name: "changement d'adresse d'un compte invité",
    prepare: async () => {
      const { user } = await services().invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("adresse"), name: "Adresse" });
      return () => services().emailChange.changeEmail(admin(), { userId: user.id, email: address("nouvelle") });
    },
  },
];

/** Pannes de la base à l'insertion de l'invitation : `failure` est recopié sur l'erreur du pilote, sous celle de Drizzle. */
const PANNES: { name: string; failure: object; code: string | undefined; constraint?: string }[] = [
  { name: "connexion perdue", failure: { code: "ECONNREFUSED", detail: MARKER }, code: "ECONNREFUSED" },
  { name: "délai dépassé (statement_timeout)", failure: { code: "57014", message: `canceling statement ${MARKER}` }, code: "57014" },
  { name: "erreur sans code", failure: { message: `panne ${MARKER}`, detail: MARKER }, code: undefined },
  {
    name: "code au fond d'une chaîne `cause`",
    failure: { message: MARKER, cause: { message: MARKER, cause: { code: "40001", constraint: "t157_qa_serialisation", detail: MARKER } } },
    code: "40001",
    constraint: "t157_qa_serialisation",
  },
];

describe("T157 QA : autres pannes à l'insertion de l'invitation, pour chaque appelant", () => {
  for (const caller of callers) {
    for (const panne of PANNES) {
      it(`${caller.name} : ${panne.name} → erreur neutre, rien d'enregistré`, async () => {
        const run = await caller.prepare();
        const before = await snapshot();
        seen.tokens.length = 0;
        seen.links.length = 0;
        const down = breakQueries(f.handle, INVITATION_INSERT, panne.failure);
        let error: Error;
        try {
          error = await failure(run());
        } finally {
          down.repair();
        }
        expect(down.hits).toBe(1);
        // Témoin : la requête refusée portait bien l'empreinte (sinon le test ne prouverait rien).
        expect(down.values).toContain(hashInvitationToken(seen.tokens.at(-1)!));
        expectNeutral(error, panne.code, panne.constraint);
        expect(await snapshot()).toEqual(before);
      });
    }
  }
});

// --- Doublons d'adresse en course ---------------------------------------------

describe("T157 QA : doublon d'adresse en course (index unique), et doublon d'un autre index", () => {
  const EMAIL_RACE = {
    code: "23505",
    constraint: "users_email_lower_idx",
    detail: `Key (lower(email))=(${MARKER}) already exists.`,
  };

  it("création commerçant et invitation équipe : l'index users_email_lower_idx → « adresse déjà prise », rien d'écrit", async () => {
    const before = await snapshot();
    for (const run of [
      () => services().invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("course"), name: "Course" }),
      () => services().team.inviteMember(admin(), { email: address("course-equipe"), name: "Course" }),
    ]) {
      const down = breakQueries(f.handle, USERS_INSERT, EMAIL_RACE);
      try {
        const error = await failure(run());
        expect(error).toBeInstanceOf(ValidationError);
        expect((error as ValidationError).messageRef?.key).toBe("admin.error.emailTaken");
        expectNoSecret(error);
      } finally {
        down.repair();
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it("un doublon d'un AUTRE index sur le compte (clé primaire) n'est jamais « adresse déjà prise »", async () => {
    for (const run of [
      () => services().invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("pkey"), name: "Pkey" }),
      () => services().team.inviteMember(admin(), { email: address("pkey-equipe"), name: "Pkey" }),
    ]) {
      const down = breakQueries(f.handle, USERS_INSERT, { code: "23505", constraint: "users_pkey" });
      try {
        const error = await failure(run());
        expect(error).not.toBeInstanceOf(ValidationError);
      } finally {
        down.repair();
      }
    }
  });

  it("doublon de l'empreinte du jeton (index des invitations) : jamais « adresse déjà prise », pour la création commerçant et l'invitation équipe", async () => {
    const DUP = { code: "23505", constraint: "invitations_token_hash_idx", detail: `Key (token_hash)=(${MARKER}) already exists.` };
    for (const run of [
      () => services().invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("empreinte"), name: "Empreinte" }),
      () => services().team.inviteMember(admin(), { email: address("empreinte-equipe"), name: "Empreinte" }),
    ]) {
      const down = breakQueries(f.handle, INVITATION_INSERT, DUP);
      try {
        expectNeutral(await failure(run()), "23505", "invitations_token_hash_idx");
      } finally {
        down.repair();
      }
    }
  });
});

// --- Actions admin (session, langue, page d'erreur) ---------------------------

async function as(who: "admin" | "a" | "b") {
  state.headers = await f.login(who, `198.51.100.${((ip += 1) % 250) + 1}`);
}
async function act<T>(run: () => Promise<T>): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return error.url;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const form = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [k, v] of Object.entries(values)) data.set(k, v);
  return data;
};
const adminLocale = (locale: "fr" | "en") => f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
const openSpaceA = () => f.handle.db.update(sessions).set({ actingAsClientId: f.ids.A }).where(eq(sessions.userId, f.ids.admin));
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000157";

const resendClientUser = async (clientId: string, userId: string) => {
  const { renvoyerInvitation } = await import("./gestion-actions");
  return act<ResendFormState>(() => renvoyerInvitation({ status: "idle" }, form({ clientId, userId })));
};
const inviteClientUser = async (clientId: string, email: string) => {
  const { inviterUtilisateur } = await import("./gestion-actions");
  return act<InviteFormState>(() => inviterUtilisateur({ status: "idle" }, form({ clientId, email, nom: "Invité QA" })));
};
const changeAddress = async (userId: string, email: string) => {
  const { modifierAdresseEmail } = await import("./gestion-actions");
  return act<EmailChangeFormState>(() => modifierAdresseEmail({ status: "idle" }, form({ userId, email })));
};
const resendMember = async (userId: string) => {
  const { renvoyerInvitationMembre } = await import("./equipe/actions");
  return act<TeamResendState>(() => renvoyerInvitationMembre({ status: "idle" }, form({ userId })));
};
const inviteMember = async (email: string) => {
  const { inviterMembre } = await import("./equipe/actions");
  return act<TeamMemberFormState>(() => inviterMembre({ status: "idle" }, form({ nom: "Membre QA", email })));
};

describe("T157 QA : les autres « introuvable » (sans clé) gardent exactement leur message, FR et EN", () => {
  for (const locale of ["fr", "en"] as const) {
    it(`admin en ${locale} : compte, client et membre introuvables → messages habituels, jamais « Aucune invitation »`, async () => {
      await adminLocale(locale);
      await as("admin");
      const userNotFound = translateAdmin(locale, "admin.action.userNotFound");
      const clientNotFound = translateAdmin(locale, "admin.action.clientNotFound");
      const teamNotFound = translateAdmin(locale, "admin.team.notFound");
      // Textes figés : le dictionnaire n'a pas changé non plus.
      expect([userNotFound, clientNotFound, teamNotFound]).toEqual(
        locale === "fr"
          ? [
              "Ce compte est introuvable. Rechargez la page.",
              "Ce client est introuvable ou désactivé. Rechargez la page.",
              `Ce compte de l'équipe Tevee n'existe plus${NBSP}: rechargez la page.`,
            ]
          : [
              "This account can't be found. Reload the page.",
              "This client can't be found or is deactivated. Reload the page.",
              "This Tevee team account no longer exists: reload the page.",
            ],
      );
      const before = await snapshot();
      expect(await resendClientUser(f.ids.A, UNKNOWN_ID)).toEqual({ status: "error", message: userNotFound });
      expect(await resendClientUser(f.ids.B, f.ids.userA)).toEqual({ status: "error", message: userNotFound });
      expect(await resendClientUser(UNKNOWN_ID, f.ids.userA)).toEqual({ status: "error", message: userNotFound });
      expect(await inviteClientUser(UNKNOWN_ID, address("sans-client"))).toEqual({ status: "error", message: clientNotFound });
      expect(await changeAddress(UNKNOWN_ID, address("sans-compte"))).toMatchObject({ status: "error", message: userNotFound });
      expect(await resendMember(UNKNOWN_ID)).toEqual({ status: "error", message: teamNotFound });
      expect(await resendMember(f.ids.userA)).toEqual({ status: "error", message: teamNotFound });
      // Et la clé dédiée, elle, n'est utilisée que pour « aucune invitation » (commerçant et équipe).
      const noInvitation = { status: "error", message: locale === "fr" ? INVITATION_FR : INVITATION_EN };
      expect(await resendClientUser(f.ids.B, f.ids.userB)).toEqual(noInvitation);
      expect(await resendMember(f.ids.admin)).toEqual(noInvitation);
      expect(await snapshot()).toEqual(before);
    });
  }

  it("doublon d'adresse en course via les actions : « adresse déjà prise » dans la langue de l'admin (EN)", async () => {
    await adminLocale("en");
    await as("admin");
    const taken = translateAdmin("en", "admin.error.emailTaken");
    for (const run of [() => inviteClientUser(f.ids.A, address("course-en")), () => inviteMember(address("course-en-equipe"))]) {
      const down = breakQueries(f.handle, USERS_INSERT, { code: "23505", constraint: "users_email_lower_idx", detail: MARKER });
      try {
        expect(await run()).toEqual({ status: "error", message: taken });
      } finally {
        down.repair();
      }
    }
  });
});

describe("T157 QA : panne à l'enregistrement de l'invitation vue depuis les actions", () => {
  it("création, renvoi (commerçant et équipe) : page d'erreur sans empreinte, lien chiffré ni texte de la base, jamais « adresse déjà prise »", async () => {
    const invited = await services().invitations.createInvitation(admin(), { clientId: f.ids.B, email: address("action-renvoi"), name: "R" });
    const member = await services().team.inviteMember(admin(), { email: address("action-membre"), name: "M" });
    await as("admin");
    const logged: unknown[] = [];
    for (const method of ["error", "warn", "log", "info"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args));
    }
    const runs: [string, () => Promise<unknown>][] = [
      ["Invitation d'un compte", () => inviteClientUser(f.ids.A, address("action-creation"))],
      ["Renvoi d'une invitation", () => resendClientUser(f.ids.B, invited.user.id)],
      ["Invitation d'un membre de l'équipe", () => inviteMember(address("action-equipe"))],
      ["Renvoi de l'invitation d'un membre de l'équipe", () => resendMember(member.user.id)],
    ];
    for (const [label, run] of runs) {
      for (const panne of [
        { code: "23505", constraint: "invitations_token_hash_idx", detail: MARKER },
        { message: MARKER, detail: MARKER },
      ]) {
        const before = await snapshot();
        const down = breakQueries(f.handle, INVITATION_INSERT, panne);
        try {
          const error = await failure(run());
          expect(error.message.startsWith(`${label} impossible${NBSP}: `)).toBe(true);
          expect(error.message).not.toContain(translateAdmin("fr", "admin.error.emailTaken"));
          expectNoSecret(error);
        } finally {
          down.repair();
        }
        expect(await snapshot()).toEqual(before);
      }
    }
    expectNoSecret(logged);
  });
});

describe("T157 QA : isolation des invitations entre clients", () => {
  async function invitedOfB() {
    const { user } = await services().invitations.createInvitation(admin(), { clientId: f.ids.B, email: address("compte-b"), name: "Compte B" });
    return user.id;
  }

  it("service : admin dans l'espace du client A → renvoi et lecture des invitations de B refusés, même refus avec ou sans invitation, rien d'écrit", async () => {
    const userB = await invitedOfB();
    const before = await snapshot();
    const messages: string[] = [];
    for (const run of [
      () => services().invitations.resendInvitation(adminInSpaceA(), { clientId: f.ids.B, userId: userB }),
      () => services().invitations.resendInvitation(adminInSpaceA(), { clientId: f.ids.B, userId: f.ids.userB }),
      () => services().invitations.resendInvitation(adminInSpaceA(), { clientId: f.ids.A, userId: userB }),
      () => services().invitations.listInvitations(adminInSpaceA(), f.ids.B),
      () => services().team.resendInvitation(adminInSpaceA(), { userId: userB }),
    ]) {
      const error = await failure(run());
      expect(error).toBeInstanceOf(AccessDeniedError);
      messages.push(error.message);
    }
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).not.toContain("invitation");
    expect(await snapshot()).toEqual(before);
  });

  it("service : admin hors espace qui vise le compte invité de B avec le client A → « introuvable » neutre, identique à un compte inconnu", async () => {
    const userB = await invitedOfB();
    const before = await snapshot();
    for (const userId of [userB, f.ids.userB, UNKNOWN_ID]) {
      const error = await failure(services().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId }));
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as NotFoundError).what).toBe("utilisateur");
      expect((error as NotFoundError).messageRef).toBeUndefined();
    }
    // La liste du client A ne montre jamais l'invitation de B.
    expect(await services().invitations.listInvitations(admin(), f.ids.A)).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it("service : un commerçant (A ou B) ne renvoie ni ne lit aucune invitation, même celles de son propre client", async () => {
    const userB = await invitedOfB();
    const before = await snapshot();
    for (const who of ["A", "B"] as const) {
      for (const run of [
        () => services().invitations.resendInvitation(merchant(who), { clientId: f.ids.B, userId: userB }),
        () => services().invitations.listInvitations(merchant(who), f.ids.B),
        () => services().invitations.createInvitation(merchant(who), { clientId: f.ids.B, email: address("par-commercant"), name: "X" }),
        () => services().team.resendInvitation(merchant(who), { userId: f.ids.admin }),
        () => services().team.inviteMember(merchant(who), { email: address("par-commercant-equipe"), name: "X" }),
      ]) {
        expect(await failure(run())).toBeInstanceOf(AccessDeniedError);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it("actions : admin dans l'espace du client A → renvoi d'une invitation de B, invitation, membre : 404, l'invitation de B reste intacte", async () => {
    const userB = await invitedOfB();
    await as("admin");
    await openSpaceA();
    const before = await snapshot();
    expect(await resendClientUser(f.ids.B, userB)).toBe("404");
    expect(await resendClientUser(f.ids.B, f.ids.userB)).toBe("404");
    expect(await inviteClientUser(f.ids.B, address("espace"))).toBe("404");
    expect(await resendMember(userB)).toBe("404");
    expect(await inviteMember(address("espace-equipe"))).toBe("404");
    expect(await snapshot()).toEqual(before);
  });

  it("actions : un commerçant (de B) qui renvoie l'invitation d'un compte de B → 404, rien d'écrit", async () => {
    const userB = await invitedOfB();
    await as("b");
    const before = await snapshot();
    for (const result of [
      await resendClientUser(f.ids.B, userB),
      await inviteClientUser(f.ids.B, address("commercant-b")),
      await resendMember(userB),
      await inviteMember(address("commercant-b-equipe")),
    ]) {
      expect(result).toBe("404");
    }
    expect(await snapshot()).toEqual(before);
  });

  it("témoin : l'adresse du compte B n'apparaît dans aucun refus fait depuis l'espace de A", async () => {
    await as("admin");
    await openSpaceA();
    const results = [await resendClientUser(f.ids.B, f.ids.userB), await resendMember(f.ids.userB)];
    expect(JSON.stringify(results)).not.toContain(EMAILS.b);
  });
});
