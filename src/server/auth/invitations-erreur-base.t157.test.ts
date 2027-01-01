// T157 : une invitation qui ne peut pas être enregistrée (erreur de la base)
// donne une erreur neutre, sans l'empreinte du jeton ni le lien chiffré, qui
// garde le code de la base ; rien n'est enregistré. Pour chacun des appelants
// (création d'un compte commerçant, renvoi commerçant, invitation et renvoi de
// l'équipe Tevee, changement d'adresse d'un compte invité). Un doublon
// d'adresse reste « adresse déjà prise ». Un renvoi sans aucune invitation a
// son message traduit (français, anglais).
// Isolation des renvois (déjà couverte, non répétée ici) : commerçant,
// invitations.t107a.qa.test.ts « isolation du renvoi : compte d'un autre
// client, compte admin, compte inconnu → introuvable » ; équipe,
// equipe.t152a.test.ts « refus : … commerçant, inconnu, jamais invité ».
// Aucune date dans ces tests : l'heure de la base suit l'horloge du test.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, sql } from "drizzle-orm";
import { auditLog, emailChangeNotices, invitations, serviceState, users } from "@/server/db/schema";
import { createAuthFixture, EMAILS, everything, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService } from "./email-change";
import { localizedErrorMessage, NotFoundError, ValidationError } from "./errors";
import { hashInvitationToken } from "./invitation-token";
import { createInvitationService } from "./invitations";
import { INVITATION_WRITE_FAILED, isUniqueViolation } from "./repositories/users";
import { createTeamService } from "./team";

// Jetons tirés (et liens chiffrés) notés ; un test peut imposer le prochain jeton
// (celui d'une invitation existante : l'empreinte est alors déjà prise).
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

const SECRET = "secret-de-test-invitations-t157-0123456789";
const NBSP = "\u00a0";

let f: AuthFixture;
let n = 0;
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const services = () => ({
  invitations: createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET }),
  team: createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET }),
  emailChange: createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET }),
});
const address = (prefix: string) => `${prefix}-t157-${(n += 1)}@example.com`;

beforeEach(async () => {
  seen.tokens.length = 0;
  seen.links.length = 0;
  seen.forced.length = 0;
  f = await createAuthFixture();
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
});
afterEach(async () => {
  await f.close();
});

/** Tout ce qui est en base et qui pourrait changer : comptes, invitations, avis de changement d'adresse (T205), audit. */
async function snapshot() {
  const { db } = f.handle;
  return {
    users: await db.select().from(users).orderBy(asc(users.id)),
    invitations: await db.select().from(invitations).orderBy(asc(invitations.id)),
    emailChangeNotices: await db.select().from(emailChangeNotices).orderBy(asc(emailChangeNotices.id)),
    audit: await db.select().from(auditLog).orderBy(asc(auditLog.id)),
  };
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

/** Les messages de toute la chaîne `cause`. */
function causeMessages(error: unknown): string[] {
  const out: string[] = [];
  for (let e: unknown = error, depth = 0; e && depth < 10; e = (e as { cause?: unknown }).cause, depth++) {
    out.push(String((e as { message?: unknown }).message));
  }
  return out;
}

/** Erreur neutre : message, code (et contrainte) gardés, aucune empreinte, aucun lien chiffré, aucun jeton. */
function expectNeutral(error: Error, code: string, constraint: string) {
  expect(error).not.toBeInstanceOf(ValidationError);
  expect(error.message).toBe(INVITATION_WRITE_FAILED);
  expect(error.message).toBe(`Enregistrement de l'invitation impossible${NBSP}: erreur de la base de données.`);
  expect((error as { code?: unknown }).code).toBe(code);
  expect((error as { constraint?: unknown }).constraint).toBe(constraint);
  expect(error.cause).toBeUndefined();
  // Doublon d'invitation : jamais pris pour une adresse déjà prise.
  expect(isUniqueViolation(error, "users_email_lower_idx")).toBe(false);
  const secrets = [...seen.tokens, ...seen.tokens.map(hashInvitationToken), ...seen.links];
  expect(secrets.length).toBeGreaterThanOrEqual(3);
  const printed = [String(error), JSON.stringify(error), everything(error), String(error.stack), ...causeMessages(error)];
  for (const text of printed) {
    for (const secret of secrets) expect(text.includes(secret), `${secret.slice(0, 8)}… dans « ${text.slice(0, 80)} »`).toBe(false);
  }
}

/** Invitation existante dont on réutilise le jeton : son empreinte est déjà en base. */
async function existingToken(): Promise<string> {
  await services().invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("existante"), name: "Invitation existante" });
  return seen.tokens.at(-1)!;
}

/** Refus forcé de toute nouvelle invitation, avec la ligne refusée dans le détail (comme PostgreSQL). */
async function refuseInvitations() {
  await f.handle.db.execute(sql`
    CREATE FUNCTION t157_refuse_invitation() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        CONSTRAINT = 't157_invitation_check',
        MESSAGE = 'new row for relation "invitations" violates check constraint: ' || NEW.token_hash || ' ' || NEW.link_ciphertext,
        DETAIL = 'Failing row contains (' || NEW.id || ', ' || NEW.token_hash || ', ' || NEW.link_ciphertext || ').';
    END $$
  `);
  await f.handle.db.execute(
    sql`CREATE TRIGGER t157_refuse_invitation BEFORE INSERT ON invitations FOR EACH ROW EXECUTE FUNCTION t157_refuse_invitation()`,
  );
}

interface Caller {
  name: string;
  /** Prépare le cas (compte à renvoyer…) et renvoie l'appel qui doit échouer. */
  prepare: () => Promise<() => Promise<unknown>>;
}

const callers: Caller[] = [
  {
    name: "création d'un compte commerçant par invitation",
    prepare: async () => () =>
      services().invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("nouveau"), name: "Nouveau commerçant" }),
  },
  {
    name: "renvoi de l'invitation d'un commerçant",
    prepare: async () => {
      const { user } = await services().invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("renvoi"), name: "À renvoyer" });
      return () => services().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
    },
  },
  {
    name: "invitation d'un membre de l'équipe Tevee",
    prepare: async () => () => services().team.inviteMember(admin(), { email: address("equipe"), name: "Nouveau membre" }),
  },
  {
    name: "renvoi de l'invitation d'un membre de l'équipe Tevee",
    prepare: async () => {
      const { user } = await services().team.inviteMember(admin(), { email: address("equipe-renvoi"), name: "Membre à renvoyer" });
      return () => services().team.resendInvitation(admin(), { userId: user.id });
    },
  },
  {
    name: "changement d'adresse d'un compte invité (nouvelle invitation)",
    prepare: async () => {
      const { user } = await services().invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("adresse"), name: "Adresse à changer" });
      return () => services().emailChange.changeEmail(admin(), { userId: user.id, email: address("nouvelle-adresse") });
    },
  },
];

describe("T157 : invitation impossible à enregistrer → erreur neutre, code gardé, rien d'enregistré", () => {
  it("témoin : sans protection, l'erreur de la base contient bien l'empreinte et le lien chiffré", async () => {
    const token = await existingToken();
    const hash = hashInvitationToken(token);
    const raw = await failure(
      Promise.resolve(
        f.handle.db.insert(invitations).values({
          userId: f.ids.userA,
          clientId: f.ids.A,
          tokenHash: hash,
          linkCiphertext: "lien-chiffre-temoin-t157",
          expiresAt: sql`now()` as never,
        }),
      ),
    );
    expect(everything(raw)).toContain(hash);
    expect(everything(raw)).toContain("lien-chiffre-temoin-t157");
    expect(isUniqueViolation(raw, "invitations_token_hash_idx")).toBe(true);
  });

  for (const caller of callers) {
    it(`${caller.name} : empreinte déjà prise (index unique)`, async () => {
      const token = await existingToken();
      const run = await caller.prepare();
      const before = await snapshot();
      seen.tokens.length = 0;
      seen.links.length = 0;
      seen.forced.push(token);
      const error = await failure(run());
      expect(seen.forced).toEqual([]);
      expectNeutral(error, "23505", "invitations_token_hash_idx");
      expect(await snapshot()).toEqual(before);
    });

    it(`${caller.name} : ligne refusée par la base (détail avec la ligne)`, async () => {
      const run = await caller.prepare();
      await refuseInvitations();
      const before = await snapshot();
      seen.tokens.length = 0;
      seen.links.length = 0;
      const error = await failure(run());
      expectNeutral(error, "23514", "t157_invitation_check");
      expect(await snapshot()).toEqual(before);
    });
  }
});

describe("T157 : un doublon d'adresse reste « adresse déjà prise »", () => {
  /** Adresse prise entre la vérification et l'écriture (deux demandes simultanées) : l'index unique refuse. */
  async function emailIndexRefuses(email: string) {
    await f.handle.db.execute(sql.raw(`
      CREATE FUNCTION t157_course_adresse() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF lower(NEW.email) = '${email}' THEN
          RAISE EXCEPTION USING
            ERRCODE = 'unique_violation',
            CONSTRAINT = 'users_email_lower_idx',
            MESSAGE = 'duplicate key value violates unique constraint "users_email_lower_idx"';
        END IF;
        RETURN NEW;
      END $$
    `));
    await f.handle.db.execute(
      sql`CREATE TRIGGER t157_course_adresse BEFORE INSERT OR UPDATE ON users FOR EACH ROW EXECUTE FUNCTION t157_course_adresse()`,
    );
  }
  async function expectEmailTaken(promise: Promise<unknown>) {
    const error = await failure(promise);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).messageRef?.key).toBe("admin.error.emailTaken");
  }

  it("adresse d'un compte existant : création commerçant, invitation équipe, changement d'adresse", async () => {
    const s = services();
    const { user } = await s.invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("invite"), name: "Invité" });
    const before = await snapshot();
    await expectEmailTaken(s.invitations.createInvitation(admin(), { clientId: f.ids.A, email: EMAILS.b.toUpperCase(), name: "Doublon" }));
    await expectEmailTaken(s.team.inviteMember(admin(), { email: EMAILS.a, name: "Doublon" }));
    await expectEmailTaken(s.emailChange.changeEmail(admin(), { userId: user.id, email: EMAILS.b }));
    expect(await snapshot()).toEqual(before);
  });

  it("adresse prise entre-temps (index unique) : création commerçant, invitation équipe, changement d'adresse", async () => {
    const s = services();
    const { user } = await s.invitations.createInvitation(admin(), { clientId: f.ids.A, email: address("invite"), name: "Invité" });
    const taken = address("course");
    await emailIndexRefuses(taken);
    const before = await snapshot();
    await expectEmailTaken(s.invitations.createInvitation(admin(), { clientId: f.ids.A, email: taken, name: "Course" }));
    await expectEmailTaken(s.team.inviteMember(admin(), { email: taken, name: "Course" }));
    await expectEmailTaken(s.emailChange.changeEmail(admin(), { userId: user.id, email: taken }));
    expect(await snapshot()).toEqual(before);
  });
});

describe("T157 : renvoi sans aucune invitation → message traduit", () => {
  const FR = `Aucune invitation pour ce compte${NBSP}: rechargez la page.`;
  const EN = "There is no invitation for this account: reload the page.";

  async function expectNoInvitation(promise: Promise<unknown>) {
    const error = await failure(promise);
    expect(error).toBeInstanceOf(NotFoundError);
    expect((error as NotFoundError).what).toBe("invitation");
    expect((error as NotFoundError).messageRef).toEqual({ key: "admin.error.invitationNotFound" });
    expect(localizedErrorMessage("fr", error as NotFoundError)).toBe(FR);
    expect(localizedErrorMessage("en", error as NotFoundError)).toBe(EN);
  }

  it("commerçant créé avec un mot de passe initial (jamais invité)", async () => {
    const before = await snapshot();
    await expectNoInvitation(services().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: f.ids.userA }));
    expect(await snapshot()).toEqual(before);
  });

  it("membre de l'équipe créé avec un mot de passe initial (jamais invité)", async () => {
    const { user } = await services().team.createMemberWithInitialPassword(admin(), { email: address("membre"), name: "Membre" });
    const before = await snapshot();
    await expectNoInvitation(services().team.resendInvitation(admin(), { userId: user.id }));
    expect(await snapshot()).toEqual(before);
  });

  it("isolation : un compte d'un autre client, ou un commerçant visé comme membre de l'équipe, reste « introuvable » sans ce message", async () => {
    for (const promise of [
      services().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: f.ids.userB }),
      services().team.resendInvitation(admin(), { userId: f.ids.userA }),
    ]) {
      const error = await failure(promise);
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as NotFoundError).what).toBe("utilisateur");
      expect((error as NotFoundError).messageRef).toBeUndefined();
    }
  });
});
