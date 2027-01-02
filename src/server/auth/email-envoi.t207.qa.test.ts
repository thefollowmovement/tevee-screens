// T207 (QA) — module `email-availability` sorti de `invitations.ts` : le refus
// « envoi d'e-mails non réglé » part toujours AVANT toute écriture, pour la
// création d'une invitation (commerçant et équipe Tevee), le renvoi par l'admin
// (commerçant) et le renvoi d'un membre de l'équipe Tevee. Vérifié deux fois :
// aucune requête INSERT / UPDATE / DELETE envoyée à la base (espion sur les
// requêtes), et aucune ligne créée, changée ou fermée (invitations, comptes,
// mots de passe, sessions, audit, avis de changement d'adresse).
// Le changement d'adresse, lui, n'a jamais été refusé sans envoi réglé (T151a) :
// il garde sa règle (adresse changée, invitation en attente en file, aucun avis).
// Isolation entre clients inchangée. Et le module : plus aucun ancien chemin.
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accounts, auditLog, emailChangeNotices, invitations, serviceState, sessions, userRestaurants, users } from "@/server/db/schema";
import { breakQueries, createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService, type EmailChangeService } from "./email-change";
import {
  INVITATION_EMAIL_OFF,
  INVITATION_EMAIL_UNKNOWN,
  readEmailAvailability,
  requireEmailSending,
} from "./email-availability";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { openInvitationToken } from "./invitation-token";
import { createInvitationService, type InvitationService } from "./invitations";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-t207-qa-envoi-0123456789abcdef-abcdef-0123";

let f: AuthFixture;
let service: InvitationService;
let team: TeamService;
let emailChange: EmailChangeService;
let n = 0;
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const adminInSpace = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.A });
const clientA = () => ({ userId: f.ids.userA, role: "client" as const, clientId: f.ids.A });

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  f = await createAuthFixture();
  service = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  team = createTeamService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  emailChange = createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await smtp(true);
});
afterEach(async () => {
  await f.close();
  vi.restoreAllMocks();
});

async function smtp(enabled: boolean | null | "aucune ligne") {
  if (enabled === "aucune ligne") {
    await f.handle.db.delete(serviceState);
    return;
  }
  await f.handle.db
    .insert(serviceState)
    .values({ id: 1, emailEnabled: enabled })
    .onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: enabled } });
}

/** Tout ce qu'une invitation, un renvoi ou un changement d'adresse pourrait écrire. */
async function snapshot() {
  const db = f.handle.db;
  return {
    users: await db.select().from(users).orderBy(users.id),
    accounts: await db.select().from(accounts).orderBy(accounts.id),
    sessions: await db.select().from(sessions).orderBy(sessions.id),
    invitations: await db.select().from(invitations).orderBy(invitations.id),
    audit: await db.select().from(auditLog).orderBy(auditLog.id),
    notices: await db.select().from(emailChangeNotices).orderBy(emailChangeNotices.id),
    restaurants: await db.select().from(userRestaurants),
    serviceState: await db.select().from(serviceState),
  };
}

/** Lance `work` en notant chaque requête envoyée à la base (transactions comprises). */
async function recording<T>(work: () => Promise<T>): Promise<{ outcome: T | Error; writes: string[]; all: string[] }> {
  const all: string[] = [];
  const spy = breakQueries(f.handle, (text) => {
    all.push(text);
    return false;
  });
  let outcome: T | Error;
  try {
    outcome = await work();
  } catch (error) {
    outcome = error as Error;
  } finally {
    spy.repair();
  }
  return { outcome, writes: all.filter((t) => /^\s*(insert|update|delete)\b/i.test(t)), all };
}

function keyOf(error: unknown): string | undefined {
  return (error as { messageRef?: { key: string } }).messageRef?.key;
}

const inviteClient = (locale: "fr" | "en" = "fr") =>
  service.createInvitation(admin(), { clientId: f.ids.A, email: `t207-qa-${(n += 1)}@comptoir.example.com`, name: `Invitée ${n}`, locale });
const inviteMember = () => team.inviteMember(admin(), { email: `t207-qa-membre-${(n += 1)}@tevee.example.com`, name: `Membre ${n}` });

async function tokenOf(userId: string): Promise<string> {
  const rows = await f.handle.db.select().from(invitations).where(eq(invitations.userId, userId));
  const open = rows.find((r) => r.linkCiphertext !== null)!;
  return openInvitationToken(SECRET, open.id, open.linkCiphertext!)!;
}

const OFF = [
  ["réglé « non »", false, "admin.error.invitationEmailOff"],
  ["valeur vide (null) notée", null, "admin.error.invitationEmailUnknown"],
  ["aucune ligne (pas encore vu par le programme de fond)", "aucune ligne", "admin.error.invitationEmailUnknown"],
] as const;

describe("T207 QA — « e-mail non réglé » : refus avant toute écriture", () => {
  it.each(OFF)("%s : création d'une invitation de commerçant, rien d'écrit", async (_label, enabled, key) => {
    await smtp(enabled);
    const before = await snapshot();
    const { outcome, writes } = await recording(() =>
      service.createInvitation(admin(), { clientId: f.ids.A, email: "t207-refus@comptoir.example.com", name: "Refusée", locale: "en" }),
    );
    expect(outcome).toBeInstanceOf(ValidationError);
    expect(keyOf(outcome)).toBe(key);
    expect(writes).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it.each(OFF)("%s : invitation d'un membre de l'équipe Tevee, rien d'écrit", async (_label, enabled, key) => {
    await smtp(enabled);
    const before = await snapshot();
    const { outcome, writes } = await recording(() => team.inviteMember(admin(), { email: "t207-refus@tevee.example.com", name: "Refusé" }));
    expect(outcome).toBeInstanceOf(ValidationError);
    expect(keyOf(outcome)).toBe(key);
    expect(writes).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  it.each(OFF)("%s : renvoi par l'admin d'une invitation de commerçant en attente, rien fermé ni créé, l'ancien lien marche", async (_l, enabled, key) => {
    const { user } = await inviteClient("en");
    const token = await tokenOf(user.id);
    await smtp(enabled);
    const before = await snapshot();
    const { outcome, writes } = await recording(() => service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }));
    expect(outcome).toBeInstanceOf(ValidationError);
    expect(keyOf(outcome)).toBe(key);
    expect(writes).toEqual([]);
    expect(await snapshot()).toEqual(before);
    expect(await service.readLink(token)).toMatchObject({ state: "valide", locale: "en" });
  });

  it.each(OFF)("%s : renvoi d'un membre de l'équipe Tevee en attente, rien fermé ni créé, l'ancien lien marche", async (_l, enabled, key) => {
    const { user } = await inviteMember();
    const token = await tokenOf(user.id);
    await smtp(enabled);
    const before = await snapshot();
    const { outcome, writes } = await recording(() => team.resendInvitation(admin(), { userId: user.id }));
    expect(outcome).toBeInstanceOf(ValidationError);
    expect(keyOf(outcome)).toBe(key);
    expect(writes).toEqual([]);
    expect(await snapshot()).toEqual(before);
    expect(await service.readLink(token)).toMatchObject({ state: "valide" });
  });

  it("envoi réglé : les quatre actions écrivent bien (l'espion voit les écritures)", async () => {
    const created = await recording(() => inviteClient());
    expect(created.writes.length).toBeGreaterThan(0);
    const member = await recording(() => inviteMember());
    expect(member.writes.length).toBeGreaterThan(0);
    const { user } = created.outcome as Awaited<ReturnType<typeof inviteClient>>;
    const resent = await recording(() => service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }));
    expect(resent.writes.length).toBeGreaterThan(0);
    const memberUser = (member.outcome as Awaited<ReturnType<typeof inviteMember>>).user;
    const teamResent = await recording(() => team.resendInvitation(admin(), { userId: memberUser.id }));
    expect(teamResent.writes.length).toBeGreaterThan(0);
  });

  it("le réglage est relu à chaque fois (non, oui, aucune ligne, vide), jamais gardé", async () => {
    await smtp(false);
    expect(await readEmailAvailability(f.handle.db)).toEqual({ canSend: false, reason: "off", message: INVITATION_EMAIL_OFF });
    await smtp(true);
    expect(await service.emailAvailability(admin())).toEqual({ canSend: true });
    expect(await team.emailAvailability(admin())).toEqual({ canSend: true });
    await smtp("aucune ligne");
    expect(await service.emailAvailability(admin())).toEqual({ canSend: false, reason: "unknown", message: INVITATION_EMAIL_UNKNOWN });
    expect(await team.emailAvailability(admin())).toEqual({ canSend: false, reason: "unknown", message: INVITATION_EMAIL_UNKNOWN });
    await smtp(null);
    expect(await readEmailAvailability(f.handle.db)).toMatchObject({ canSend: false, reason: "unknown" });
    await expect(requireEmailSending(f.handle.db)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("T207 QA — changement d'adresse sans envoi réglé : règle T151a inchangée (jamais refusé)", () => {
  it.each(OFF)("%s, invitée en attente : adresse changée, ancien lien fermé, nouveau en file, aucun avis", async (_l, enabled) => {
    const { user } = await inviteClient();
    const oldToken = await tokenOf(user.id);
    await smtp(enabled);
    const result = await emailChange.changeEmail(admin(), { userId: user.id, email: "t207-nouvelle@comptoir.example.com" });
    expect(result.notices).toBe("emailOff");
    expect(result.invitation).toMatchObject({ emailSending: false });
    expect(await f.handle.db.select().from(emailChangeNotices)).toEqual([]);
    expect(await service.readLink(oldToken)).toMatchObject({ state: "remplacee" });
    const [row] = await f.handle.db.select().from(users).where(eq(users.id, user.id));
    expect(row!.email).toBe("t207-nouvelle@comptoir.example.com");
  });

  it.each(OFF)("%s, compte avec mot de passe : adresse changée, aucun avis, aucune invitation", async (_l, enabled) => {
    await smtp(enabled);
    const before = await f.handle.db.select().from(invitations);
    const result = await emailChange.changeEmail(admin(), { userId: f.ids.userA, email: "t207-gerant@comptoir.example.com" });
    expect(result).toMatchObject({ notices: "emailOff", invitation: null, needsInvitation: false });
    expect(await f.handle.db.select().from(emailChangeNotices)).toEqual([]);
    expect(await f.handle.db.select().from(invitations)).toEqual(before);
  });

  it("envoi réglé : les deux avis partent en file (le contrôle lit bien le réglage)", async () => {
    const result = await emailChange.changeEmail(admin(), { userId: f.ids.userA, email: "t207-gerant-2@comptoir.example.com" });
    expect(result.notices).toBe("queued");
    expect((await f.handle.db.select().from(emailChangeNotices)).map((r) => r.kind).sort()).toEqual(["new", "old"]);
  });
});

describe("T207 QA — isolation entre clients et rôles : inchangée, avec ou sans envoi réglé", () => {
  it.each([true, false, "aucune ligne"] as const)("envoi %s : commerçant et admin entré dans un espace refusés partout, rien d'écrit", async (enabled) => {
    const { user } = await inviteClient();
    const { user: member } = await inviteMember();
    await smtp(enabled);
    const before = await snapshot();
    for (const ctx of [clientA(), adminInSpace()]) {
      const attempts: (() => Promise<unknown>)[] = [
        () => service.emailAvailability(ctx),
        () => team.emailAvailability(ctx),
        () => service.createInvitation(ctx, { clientId: f.ids.A, email: "t207-intrus@comptoir.example.com", name: "Intrus" }),
        () => team.inviteMember(ctx, { email: "t207-intrus@tevee.example.com", name: "Intrus" }),
        () => service.resendInvitation(ctx, { clientId: f.ids.A, userId: user.id }),
        () => team.resendInvitation(ctx, { userId: member.id }),
        () => emailChange.changeEmail(ctx, { userId: user.id, email: "t207-intrus-2@comptoir.example.com" }),
      ];
      for (const attempt of attempts) {
        const { outcome, writes } = await recording(attempt);
        expect(outcome).toBeInstanceOf(AccessDeniedError);
        expect(writes).toEqual([]);
      }
    }
    expect(await snapshot()).toEqual(before);
  });

  it.each([true, false, "aucune ligne"] as const)(
    "envoi %s : renvoi d'un compte du client B par la fiche du client A = même refus qu'un compte inexistant, jamais « e-mail non réglé »",
    async (enabled) => {
      const b = await service.createInvitation(admin(), { clientId: f.ids.B, email: "t207-b@boulangerie.example.com", name: "Invitée B" });
      const tokenB = await tokenOf(b.user.id);
      await smtp(enabled);
      const before = await snapshot();
      const other = await recording(() => service.resendInvitation(admin(), { clientId: f.ids.A, userId: b.user.id }));
      const unknown = await recording(() => service.resendInvitation(admin(), { clientId: f.ids.A, userId: "compte-inexistant-t207" }));
      expect(other.outcome).toBeInstanceOf(NotFoundError);
      expect(unknown.outcome).toBeInstanceOf(NotFoundError);
      expect((other.outcome as Error).message).toBe((unknown.outcome as Error).message);
      expect(keyOf(other.outcome)).toBe(keyOf(unknown.outcome));
      expect(other.writes).toEqual([]);
      // Un membre de l'équipe ne se renvoie pas par la fiche d'un client, ni un commerçant par l'équipe.
      const { user: member } = await (async () => {
        await smtp(true);
        const m = await inviteMember();
        await smtp(enabled);
        return m;
      })();
      const snap = await snapshot();
      expect(await recording(() => service.resendInvitation(admin(), { clientId: f.ids.A, userId: member.id })).then((r) => r.outcome)).toBeInstanceOf(
        NotFoundError,
      );
      expect(await recording(() => team.resendInvitation(admin(), { userId: b.user.id })).then((r) => r.outcome)).toBeInstanceOf(NotFoundError);
      expect(await snapshot()).toEqual(snap);
      expect(before.invitations.every((r) => snap.invitations.some((s) => s.id === r.id && s.replacedAt === r.replacedAt))).toBe(true);
      expect(await service.readLink(tokenB)).toMatchObject({ state: "valide" });
    },
  );
});

describe("T207 QA — le module : plus d'ancien chemin, un dépôt ne dépend plus du service", () => {
  const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

  it("invitations.ts ne donne plus readEmailAvailability, requireEmailSending ni leurs textes", async () => {
    const mod: Record<string, unknown> = await import("./invitations");
    for (const name of ["readEmailAvailability", "requireEmailSending", "INVITATION_EMAIL_OFF", "INVITATION_EMAIL_UNKNOWN"]) {
      expect(name in mod, name).toBe(false);
    }
    const availability: Record<string, unknown> = await import("./email-availability");
    expect(Object.keys(availability).sort()).toEqual(["INVITATION_EMAIL_OFF", "INVITATION_EMAIL_UNKNOWN", "readEmailAvailability", "requireEmailSending"]);
  });

  it("textes pour l'équipe Tevee inchangés (mot pour mot, espace insécable avant « : »)", () => {
    expect(INVITATION_EMAIL_OFF).toBe(
      "L'envoi d'e-mails n'est pas réglé sur le serveur\u00a0: l'invitation ne peut pas partir. Créez le compte avec un mot de passe initial.",
    );
    expect(INVITATION_EMAIL_UNKNOWN).toBe(
      "Le programme de fond n'a pas encore indiqué si l'envoi d'e-mails est réglé\u00a0: l'invitation ne peut pas partir pour l'instant. Créez le compte avec un mot de passe initial.",
    );
  });

  it("imports : le module ne lit ni le service ni un dépôt ; dépôt et services le lisent directement", () => {
    const source = read("./email-availability.ts");
    expect(source).toMatch(/^(\/\/.*\n)*import "server-only";/);
    const imports = [...source.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["./context", "./errors", "@/server/db/schema", "drizzle-orm"]);
    const repo = read("./repositories/team.ts");
    expect(repo).not.toMatch(/from "\.\.\/invitations"/);
    expect(repo).toMatch(/import \{ requireEmailSending \} from "\.\.\/email-availability";/);
    for (const file of ["./invitations.ts", "./team.ts", "./email-change.ts"]) {
      expect(read(file), file).toMatch(/from "\.\/email-availability";/);
    }
    // Personne ne lit plus ces fonctions par l'ancien chemin.
    for (const file of ["./team.ts", "./email-change.ts", "./repositories/team.ts"]) {
      const fromInvitations = [...read(file).matchAll(/import \{([^}]*)\} from "\.\.?\/invitations";/g)].map((m) => m[1]).join(",");
      expect(fromInvitations, file).not.toMatch(/readEmailAvailability|requireEmailSending|InvitationEmailAvailability|INVITATION_EMAIL/);
    }
  });
});
