// T159 — renvoi d'une invitation sans envoi d'e-mails réglé : les contrôles
// d'état (compte, client, invitation, déjà acceptée, mot de passe posé) passent
// AVANT le contrôle d'envoi, pour que l'admin lise la vraie raison du refus ;
// le contrôle d'envoi reste AVANT toute écriture (rien n'est fermé ni créé,
// l'ancien lien reste valable : règle T107b1). Commerçant ET équipe Tevee.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { accounts, auditLog, clients, invitations, serviceState, users } from "@/server/db/schema";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { NotFoundError, ValidationError } from "./errors";
import { openInvitationToken } from "./invitation-token";
import { createInvitationService, type InvitationService } from "./invitations";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-t159-invitations-0123456789abcdef-abcdef";
const PASSWORD = "Choisi-par-la-personne-42";

let f: AuthFixture;
let service: InvitationService;
let team: TeamService;
let n = 0;
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  f = await createAuthFixture();
  service = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  team = createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await smtp(true);
});
afterEach(async () => {
  await f.close();
  vi.restoreAllMocks();
});

async function smtp(enabled: boolean | null) {
  if (enabled === null) {
    await f.handle.db.delete(serviceState);
    return;
  }
  await f.handle.db
    .insert(serviceState)
    .values({ id: 1, emailEnabled: enabled })
    .onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: enabled } });
}

async function refusedKey(promise: Promise<unknown>, type: abstract new (...args: never[]) => Error = ValidationError): Promise<string | undefined> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(type);
  return (error as { messageRef?: { key: string } }).messageRef?.key;
}

/** Erreur levée (le refus est attendu). */
async function refusal(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error;
}

/** Tout ce qu'un renvoi pourrait écrire : invitations et audit. */
async function snapshot() {
  return {
    invitations: await f.handle.db.select().from(invitations),
    audit: await f.handle.db.select().from(auditLog),
  };
}

/** Jeton de la dernière invitation du compte (lu depuis le lien chiffré, comme le worker). */
async function tokenOf(userId: string): Promise<string> {
  const rows = await f.handle.db.select().from(invitations).where(eq(invitations.userId, userId));
  const open = rows.find((r) => r.linkCiphertext !== null)!;
  return openInvitationToken(SECRET, open.id, open.linkCiphertext!)!;
}

const inviteClient = () =>
  service.createInvitation(admin(), { clientId: f.ids.A, email: `t159-${(n += 1)}@comptoir.example.com`, name: `Invitée ${n}` });
const inviteMember = () => team.inviteMember(admin(), { email: `t159-membre-${(n += 1)}@tevee.example.com`, name: `Membre ${n}` });

const OFF = [
  ["réglé « non »", false, "admin.error.invitationEmailOff"],
  ["pas encore vu par le programme de fond", null, "admin.error.invitationEmailUnknown"],
] as const;

describe("T159 — renvoi d'un commerçant, envoi d'e-mails non réglé", () => {
  it.each(OFF)("%s, invitation déjà acceptée : « déjà acceptée », rien d'écrit", async (_label, enabled) => {
    const { user } = await inviteClient();
    const token = await tokenOf(user.id);
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true });
    await smtp(enabled);
    const before = await snapshot();
    expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }))).toBe("admin.error.invitationAccepted");
    expect(await snapshot()).toEqual(before);
  });

  it.each(OFF)("%s, mot de passe initial donné : « annulée par un mot de passe initial », rien d'écrit", async (_label, enabled) => {
    const { user } = await inviteClient();
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    await smtp(enabled);
    const before = await snapshot();
    expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }))).toBe(
      "admin.error.invitationClosedByPassword",
    );
    expect(await snapshot()).toEqual(before);
  });

  it.each(OFF)("%s, invitation en attente : « e-mail non réglé », aucune écriture, l'ancien lien reste valable", async (_label, enabled, key) => {
    const { user } = await inviteClient();
    const token = await tokenOf(user.id);
    await smtp(enabled);
    const before = await snapshot();
    expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }))).toBe(key);
    expect(await snapshot()).toEqual(before);
    expect(await service.readLink(token)).toMatchObject({ state: "valide" });
  });

  it("compte désactivé, commerce désactivé, compte d'un autre client, jamais invité : leur propre refus, même sans e-mail réglé", async () => {
    const { user } = await inviteClient();
    const b = await service.createInvitation(admin(), { clientId: f.ids.B, email: "t159-b@boulangerie.example.com", name: "Invitée B" });
    await smtp(false);
    const before = await snapshot();
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }))).toBe("admin.error.invitationUserInactive");
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, user.id));
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }))).toBe("admin.error.clientInactiveUser");
    await f.handle.db.update(clients).set({ active: true }).where(eq(clients.id, f.ids.A));
    // Compte d'un autre client : même refus (classe, clé, message) qu'un identifiant inexistant.
    const otherClient = await refusal(service.resendInvitation(admin(), { clientId: f.ids.A, userId: b.user.id }));
    const unknown = await refusal(service.resendInvitation(admin(), { clientId: f.ids.A, userId: "compte-inexistant-t159" }));
    expect(otherClient).toBeInstanceOf(NotFoundError);
    expect(unknown).toBeInstanceOf(NotFoundError);
    expect(otherClient.constructor).toBe(unknown.constructor);
    expect(otherClient.message).toBe(unknown.message);
    expect((otherClient as { messageRef?: unknown }).messageRef).toEqual((unknown as { messageRef?: unknown }).messageRef);
    expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: f.ids.userA }), NotFoundError)).toBe(
      "admin.error.invitationNotFound",
    );
    expect(await snapshot()).toEqual(before);
  });

  it("envoi de nouveau réglé : le renvoi d'une invitation en attente marche (rien de cassé)", async () => {
    const { user, invitationId } = await inviteClient();
    await smtp(false);
    await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }));
    await smtp(true);
    expect((await service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id })).invitationId).not.toBe(invitationId);
  });
});

describe("T159 — renvoi d'un membre de l'équipe Tevee, envoi d'e-mails non réglé", () => {
  it.each(OFF)("%s, invitation déjà acceptée : « déjà acceptée », rien d'écrit", async (_label, enabled) => {
    const { user } = await inviteMember();
    const token = await tokenOf(user.id);
    expect(await service.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD })).toMatchObject({ ok: true });
    await smtp(enabled);
    const before = await snapshot();
    expect(await refusedKey(team.resendInvitation(admin(), { userId: user.id }))).toBe("admin.error.invitationAccepted");
    expect(await snapshot()).toEqual(before);
  });

  it.each(OFF)("%s, mot de passe posé autrement : « annulée par un mot de passe », rien d'écrit", async (_label, enabled) => {
    const { user } = await inviteMember();
    await f.handle.db.insert(accounts).values({ userId: user.id, accountId: user.id, providerId: "credential", password: "empreinte-factice" });
    await smtp(enabled);
    const before = await snapshot();
    expect(await refusedKey(team.resendInvitation(admin(), { userId: user.id }))).toBe("admin.error.teamInvitationClosedByPassword");
    expect(await snapshot()).toEqual(before);
  });

  it.each(OFF)("%s, invitation en attente : « e-mail non réglé », aucune écriture, l'ancien lien reste valable", async (_label, enabled, key) => {
    const { user } = await inviteMember();
    const token = await tokenOf(user.id);
    await smtp(enabled);
    const before = await snapshot();
    expect(await refusedKey(team.resendInvitation(admin(), { userId: user.id }))).toBe(key);
    expect(await snapshot()).toEqual(before);
    expect(await service.readLink(token)).toMatchObject({ state: "valide" });
  });

  it("compte désactivé ou commerçant : leur propre refus, même sans e-mail réglé", async () => {
    const { user } = await inviteMember();
    await smtp(false);
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, user.id));
    const before = await snapshot();
    expect(await refusedKey(team.resendInvitation(admin(), { userId: user.id }))).toBe("admin.error.invitationUserInactive");
    await refusedKey(team.resendInvitation(admin(), { userId: f.ids.userA }), NotFoundError);
    expect(await snapshot()).toEqual(before);
  });
});
