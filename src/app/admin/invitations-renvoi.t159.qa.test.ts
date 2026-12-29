// T159 (QA) — renvoi d'une invitation sans envoi d'e-mails réglé, cas limites.
// - Isolation : le compte d'un AUTRE client (en attente, accepté, mot de passe
//   posé, désactivé, client désactivé) passé avec le clientId de A → toujours le
//   même « introuvable » qu'un identifiant inconnu, quel que soit l'état de
//   l'envoi d'e-mails (aucune fuite d'existence ni d'état), rien n'est écrit.
//   Pareil entre commerçants et équipe Tevee (dans les deux sens).
// - Ordre des refus vu par l'admin (actions, FR et EN) : la vraie raison
//   (« déjà acceptée », « mot de passe », « désactivé ») avant « e-mail non
//   réglé », qui reste le refus d'une invitation en attente ; aucun audit.
// - Commerçant, admin entré dans un espace : refusés avant tout, même sans e-mail.
// - Identifiants mal formés : « introuvable », pas « e-mail non réglé ».
// - Courses : deux renvois en même temps (e-mail réglé) → un seul lien ouvert ;
//   renvoi (e-mail non réglé) en même temps qu'une acceptation → l'acceptation
//   passe, le renvoi n'écrit rien.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { translateAdmin } from "@/i18n/admin";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { AccessDeniedError, NotFoundError, ValidationError } from "@/server/auth/errors";
import { openInvitationToken } from "@/server/auth/invitation-token";
import { createInvitationService } from "@/server/auth/invitations";
import { createTeamService } from "@/server/auth/team";
import { accounts, auditLog, clients, invitations, serviceState, sessions, users } from "@/server/db/schema";
import type { TeamResendState } from "./equipe/actions";
import type { ResendFormState } from "./gestion-actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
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
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const SECRET = "secret-de-test-renvoi-t159-qa-0123456789abcdef";
const PASSWORD = "Choisi-par-la-personne-T159-QA";
const UNKNOWN_ID = "00000000-0000-4000-8000-000000000159";

let f: AuthFixture;
let storageDir: string;
let ip = 0;
let n = 0;

const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const adminInSpace = (clientId: string) => ({ userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: clientId });
const merchantA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });
const svc = () => ({
  invitations: createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET }),
  team: createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET }),
});

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t159qa-"));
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
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await db.delete(sessions);
  await db.delete(invitations);
  await db.delete(auditLog);
  await db.delete(accounts).where(sql`${accounts.userId} not in (${f.ids.admin}, ${f.ids.userA}, ${f.ids.userB})`);
  await db.delete(users).where(sql`${users.id} not in (${f.ids.admin}, ${f.ids.userA}, ${f.ids.userB})`);
  await db.update(users).set({ active: true, locale: "fr" });
  await db.update(clients).set({ active: true });
  await smtp(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function smtp(enabled: boolean | null) {
  await f.handle.db.delete(serviceState);
  if (enabled !== null) await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: enabled });
}

async function snapshot() {
  const { db } = f.handle;
  return {
    users: await db.select().from(users).orderBy(asc(users.id)),
    clients: await db.select().from(clients).orderBy(asc(clients.id)),
    invitations: await db.select().from(invitations).orderBy(asc(invitations.id)),
    audit: await db.select().from(auditLog).orderBy(asc(auditLog.id)),
  };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}
/** Forme comparable d'un refus : type, message, clé (ce que l'admin pourrait voir). */
async function shapeOf(promise: Promise<unknown>) {
  const error = await rejection(promise);
  return { type: error.constructor.name, message: error.message, key: (error as { messageRef?: { key: string } }).messageRef?.key };
}

async function tokenOf(userId: string): Promise<string> {
  const rows = await f.handle.db.select().from(invitations).where(eq(invitations.userId, userId));
  const open = rows.find((r) => r.linkCiphertext !== null)!;
  return openInvitationToken(SECRET, open.id, open.linkCiphertext!)!;
}
const inviteClient = (clientId: string) =>
  svc().invitations.createInvitation(admin(), { clientId, email: `t159qa-${(n += 1)}@example.com`, name: `Invitée ${n}` });
const inviteMember = () => svc().team.inviteMember(admin(), { email: `t159qa-membre-${(n += 1)}@example.com`, name: `Membre ${n}` });
const accept = async (userId: string) =>
  svc().invitations.acceptInvitation({ token: await tokenOf(userId), password: PASSWORD, confirm: PASSWORD });

/** Comptes de B dans différents états (l'envoi d'e-mails est réglé pendant la préparation). */
async function accountsOfB() {
  const pending = await inviteClient(f.ids.B);
  const accepted = await inviteClient(f.ids.B);
  expect(await accept(accepted.user.id)).toMatchObject({ ok: true });
  const withPassword = await inviteClient(f.ids.B);
  await f.service.resetClientUserPassword(admin(), { clientId: f.ids.B, userId: withPassword.user.id });
  const inactive = await inviteClient(f.ids.B);
  await f.handle.db.update(users).set({ active: false }).where(eq(users.id, inactive.user.id));
  return {
    "en attente": pending.user.id,
    acceptée: accepted.user.id,
    "mot de passe posé": withPassword.user.id,
    désactivé: inactive.user.id,
    "jamais invité (userB)": f.ids.userB,
  };
}

const SMTP_STATES = [
  ["e-mail réglé", true],
  ["e-mail réglé « non »", false],
  ["e-mail jamais vu par le worker", null],
] as const;

describe("T159 QA — isolation : compte d'un autre client, aucune fuite d'existence ni d'état", () => {
  it.each(SMTP_STATES)("%s : tout compte de B passé avec clientId = A → le même refus qu'un identifiant inconnu, rien d'écrit", async (_l, enabled) => {
    const bAccounts = await accountsOfB();
    await smtp(enabled);
    const before = await snapshot();
    const reference = await shapeOf(svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: UNKNOWN_ID }));
    expect(reference).toMatchObject({ type: NotFoundError.name, key: undefined });
    for (const [label, userId] of Object.entries(bAccounts)) {
      expect(await shapeOf(svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId })), label).toEqual(reference);
    }
    // Client inconnu : même refus.
    expect(await shapeOf(svc().invitations.resendInvitation(admin(), { clientId: UNKNOWN_ID, userId: bAccounts["en attente"] }))).toEqual(reference);
    expect(await snapshot()).toEqual(before);
  });

  it.each(SMTP_STATES)("%s : client A désactivé ou client B désactivé → toujours « introuvable » pour un compte de B passé avec A", async (_l, enabled) => {
    const b = await inviteClient(f.ids.B);
    await smtp(enabled);
    const reference = await shapeOf(svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: UNKNOWN_ID }));
    for (const off of [f.ids.A, f.ids.B]) {
      await f.handle.db.update(clients).set({ active: true });
      await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, off));
      const before = await snapshot();
      expect(await shapeOf(svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: b.user.id }))).toEqual(reference);
      expect(await snapshot()).toEqual(before);
    }
  });

  it.each(SMTP_STATES)("%s : membre de l'équipe passé au renvoi commerçant, commerçant passé au renvoi équipe → introuvable, rien d'écrit", async (_l, enabled) => {
    const member = await inviteMember();
    const pendingA = await inviteClient(f.ids.A);
    const acceptedA = await inviteClient(f.ids.A);
    expect(await accept(acceptedA.user.id)).toMatchObject({ ok: true });
    await smtp(enabled);
    const before = await snapshot();
    const clientRef = await shapeOf(svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: UNKNOWN_ID }));
    expect(await shapeOf(svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: member.user.id }))).toEqual(clientRef);
    expect(await shapeOf(svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: f.ids.admin }))).toEqual(clientRef);
    const teamRef = await shapeOf(svc().team.resendInvitation(admin(), { userId: UNKNOWN_ID }));
    expect(teamRef).toMatchObject({ type: NotFoundError.name, key: undefined });
    for (const userId of [pendingA.user.id, acceptedA.user.id, f.ids.userA]) {
      expect(await shapeOf(svc().team.resendInvitation(admin(), { userId }))).toEqual(teamRef);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("le même compte, bien passé avec son propre client (B), reçoit bien sa vraie raison (contrôle du test)", async () => {
    const bAccounts = await accountsOfB();
    await smtp(false);
    const keyFor = async (userId: string) => (await shapeOf(svc().invitations.resendInvitation(admin(), { clientId: f.ids.B, userId }))).key;
    expect(await keyFor(bAccounts["en attente"])).toBe("admin.error.invitationEmailOff");
    expect(await keyFor(bAccounts.acceptée)).toBe("admin.error.invitationAccepted");
    expect(await keyFor(bAccounts["mot de passe posé"])).toBe("admin.error.invitationClosedByPassword");
    expect(await keyFor(bAccounts.désactivé)).toBe("admin.error.invitationUserInactive");
    expect(await keyFor(bAccounts["jamais invité (userB)"])).toBe("admin.error.invitationNotFound");
  });
});

describe("T159 QA — qui peut renvoyer : refus avant tout, même sans e-mail réglé", () => {
  it.each(SMTP_STATES)("%s : commerçant (même pour son propre compte ou celui de son client) et admin dans un espace → accès refusé, rien d'écrit", async (_l, enabled) => {
    const pendingA = await inviteClient(f.ids.A);
    const member = await inviteMember();
    await smtp(enabled);
    const before = await snapshot();
    for (const ctx of [merchantA(), adminInSpace(f.ids.A), adminInSpace(f.ids.B)]) {
      const e1 = await rejection(svc().invitations.resendInvitation(ctx, { clientId: f.ids.A, userId: pendingA.user.id }));
      expect(e1).toBeInstanceOf(AccessDeniedError);
      const e2 = await rejection(svc().team.resendInvitation(ctx, { userId: member.user.id }));
      expect(e2).toBeInstanceOf(AccessDeniedError);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("identifiants mal formés (e-mail non réglé) : « introuvable », jamais « e-mail non réglé », rien d'écrit", async () => {
    await smtp(false);
    const before = await snapshot();
    for (const input of [
      { clientId: "", userId: UNKNOWN_ID },
      { clientId: f.ids.A, userId: "" },
      { clientId: "pas-un-uuid", userId: UNKNOWN_ID },
      { clientId: f.ids.A, userId: 42 },
      { clientId: null, userId: undefined },
    ]) {
      // Identifiant mal formé = « introuvable » (assertIdentifier), jamais « e-mail non réglé ».
      const error = await rejection(svc().invitations.resendInvitation(admin(), input));
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as NotFoundError).messageRef?.key).toBeUndefined();
    }
    for (const userId of ["", "x", 7, null]) {
      const error = await rejection(svc().team.resendInvitation(admin(), { userId }));
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as NotFoundError).messageRef?.key).toBeUndefined();
    }
    expect(await snapshot()).toEqual(before);
  });
});

// --- Actions admin : ce que lit l'admin --------------------------------------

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
const resendClientUser = async (clientId: string, userId: string) => {
  const { renvoyerInvitation } = await import("./gestion-actions");
  return act<ResendFormState>(() => renvoyerInvitation({ status: "idle" }, form({ clientId, userId })));
};
const resendMember = async (userId: string) => {
  const { renvoyerInvitationMembre } = await import("./equipe/actions");
  return act<TeamResendState>(() => renvoyerInvitationMembre({ status: "idle" }, form({ userId })));
};

describe("T159 QA — actions : la vraie raison avant « e-mail non réglé », dans la langue de l'admin", () => {
  for (const locale of ["fr", "en"] as const) {
    it(`admin en ${locale}, e-mail réglé « non » : messages exacts, aucun audit, rien d'écrit`, async () => {
      const pending = await inviteClient(f.ids.A);
      const accepted = await inviteClient(f.ids.A);
      expect(await accept(accepted.user.id)).toMatchObject({ ok: true });
      const withPassword = await inviteClient(f.ids.A);
      await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: withPassword.user.id });
      const inactive = await inviteClient(f.ids.A);
      await f.handle.db.update(users).set({ active: false }).where(eq(users.id, inactive.user.id));
      const memberPending = await inviteMember();
      const memberAccepted = await inviteMember();
      expect(await accept(memberAccepted.user.id)).toMatchObject({ ok: true });
      const b = await inviteClient(f.ids.B);
      await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
      await as("admin");
      await smtp(false);
      await f.handle.db.delete(auditLog);
      const before = await snapshot();
      const t = (key: Parameters<typeof translateAdmin>[1]) => ({ status: "error", message: (translateAdmin as (...args: unknown[]) => string)(locale, key) });

      expect(await resendClientUser(f.ids.A, pending.user.id)).toEqual(t("admin.error.invitationEmailOff"));
      expect(await resendClientUser(f.ids.A, accepted.user.id)).toEqual(t("admin.error.invitationAccepted"));
      expect(await resendClientUser(f.ids.A, withPassword.user.id)).toEqual(t("admin.error.invitationClosedByPassword"));
      expect(await resendClientUser(f.ids.A, inactive.user.id)).toEqual(t("admin.error.invitationUserInactive"));
      expect(await resendClientUser(f.ids.A, b.user.id)).toEqual(t("admin.action.userNotFound"));
      expect(await resendMember(memberPending.user.id)).toEqual(t("admin.error.invitationEmailOff"));
      expect(await resendMember(memberAccepted.user.id)).toEqual(t("admin.error.invitationAccepted"));
      expect(await resendMember(f.ids.userA)).toEqual(t("admin.team.notFound"));
      await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
      expect(await resendClientUser(f.ids.A, pending.user.id)).toEqual(t("admin.error.clientInactiveUser"));
      await f.handle.db.update(clients).set({ active: true }).where(eq(clients.id, f.ids.A));

      // Les clients sont exclus : le test les a désactivés puis réactivés (date de mise à jour).
      const after = await snapshot();
      expect({ ...after, clients: [] }).toEqual({ ...before, clients: [] });
      expect(await f.handle.db.select().from(auditLog)).toEqual([]);
      // L'ancien lien de l'invitation en attente marche toujours.
      expect(await svc().invitations.readLink(await tokenOf(pending.user.id))).toMatchObject({ state: "valide" });
    });
  }

  it("commerçant connecté qui appelle les actions de renvoi (e-mail non réglé) : refusé (page introuvable), rien d'écrit", async () => {
    const pending = await inviteClient(f.ids.A);
    const member = await inviteMember();
    await smtp(false);
    await as("a");
    const before = await snapshot();
    expect(await resendClientUser(f.ids.A, pending.user.id)).toBe("404");
    expect(await resendMember(member.user.id)).toBe("404");
    expect(await snapshot()).toEqual(before);
  });
});

// --- Courses -------------------------------------------------------------------

const openInvitations = (userId: string) =>
  f.handle.db
    .select()
    .from(invitations)
    .where(and(eq(invitations.userId, userId), isNull(invitations.replacedAt), isNull(invitations.usedAt)));

describe("T159 QA — courses", () => {
  it("deux renvois en même temps (commerçant, e-mail réglé) : tous deux passent, un seul lien reste ouvert, l'ancien est fermé", async () => {
    const { user } = await inviteClient(f.ids.A);
    const oldToken = await tokenOf(user.id);
    const results = await Promise.allSettled([
      svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }),
      svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await openInvitations(user.id)).toHaveLength(1);
    expect((await svc().invitations.readLink(oldToken)).state).not.toBe("valide");
  });

  it("deux renvois en même temps (équipe, e-mail réglé) : un seul lien reste ouvert", async () => {
    const { user } = await inviteMember();
    await Promise.all([svc().team.resendInvitation(admin(), { userId: user.id }), svc().team.resendInvitation(admin(), { userId: user.id })]);
    expect(await openInvitations(user.id)).toHaveLength(1);
  });

  it("renvoi (e-mail non réglé) en même temps que l'acceptation : l'acceptation passe, le renvoi est refusé et n'écrit rien", async () => {
    for (const make of [() => inviteClient(f.ids.A), () => inviteMember()]) {
      await smtp(true);
      const { user } = await make();
      const token = await tokenOf(user.id);
      await smtp(false);
      const isMember = user.role === "admin";
      const resend = isMember
        ? svc().team.resendInvitation(admin(), { userId: user.id })
        : svc().invitations.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
      const [r, a] = await Promise.allSettled([resend, svc().invitations.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })]);
      expect(a).toMatchObject({ status: "fulfilled", value: { ok: true } });
      expect(r.status).toBe("rejected");
      const key = ((r as PromiseRejectedResult).reason as ValidationError).messageRef?.key;
      expect(["admin.error.invitationEmailOff", "admin.error.invitationAccepted"]).toContain(key);
      const rows = await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.usedAt).not.toBeNull();
      const audit = await f.handle.db.select().from(auditLog);
      expect(audit.filter((l) => l.action === "invitation.resend" || l.action === "team.invite_resend")).toEqual([]);
    }
  });
});
