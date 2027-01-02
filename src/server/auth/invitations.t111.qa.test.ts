// T111 (QA) — moteur des invitations : alerte « en attente depuis longtemps »
// après un essai raté (changement d'heure de mars, minuit, long délai entre
// deux essais, envoi coincé « en cours », invitation annulée ensuite), et
// message dédié au renvoi après un mot de passe initial (répété, rôles
// refusés). Heure de la base figée (règle T38).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { invitations, serviceState } from "@/server/db/schema";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { ValidationError } from "./errors";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { createInvitationService, INVITATION_STALE_MINUTES, type InvitationService } from "./invitations";

const SECRET = "secret-t111-qa-invitations-0123456789abcdef-abcdef";
const MINUTE = 60_000;
const STALE = INVITATION_STALE_MINUTES * MINUTE;
const START = Date.UTC(2026, 2, 28, 12, 0, 0);

let f: AuthFixture;
let service: InvitationService;
let baseNow: number;
let n = 0;
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  f = await createAuthFixture();
  baseNow = START;
  reglerHorlogeBase(f.handle.db, () => baseNow);
  service = createInvitationService({ db: f.handle.db, auth: f.auth, secret: SECRET });
  await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true });
});
afterEach(async () => {
  await f.close();
  vi.restoreAllMocks();
});

const invite = (clientId = f.ids.A) =>
  service.createInvitation(admin(), { clientId, email: `t111-qa-${(n += 1)}@comptoir.example.com`, name: `Invitée QA ${n}` });
const setRow = (id: string, values: Partial<typeof invitations.$inferInsert>) =>
  f.handle.db.update(invitations).set(values).where(eq(invitations.id, id));
async function summaryAt(at: number, id: string, clientId = f.ids.A) {
  baseNow = at;
  const found = (await service.listInvitations(admin(), clientId)).find((i) => i.id === id);
  baseNow = START;
  return found!;
}
const failedOnce = (next: number, created = START) => ({
  createdAt: new Date(created),
  emailAttempts: 1,
  emailLastError: "Error: 421 occupé",
  emailNextAttemptAt: new Date(next),
});

describe("T111 QA — alerte après un essai raté : limites et heures particulières", () => {
  it("passage à l'heure d'été (29 mars 2026, 02:00 → 03:00 à Paris) : prévu 01:50, lu 03:05 = 15 min pile → pas d'alerte ; +1 ms → alerte", async () => {
    const { invitationId } = await invite();
    const next = Date.UTC(2026, 2, 29, 0, 50, 0); // 01:50 heure d'hiver
    const at = Date.UTC(2026, 2, 29, 1, 5, 0); // 03:05 heure d'été
    await setRow(invitationId, failedOnce(next));
    expect(await summaryAt(at, invitationId)).toMatchObject({ state: "en_attente", error: "Error: 421 occupé", stale: false });
    expect(await summaryAt(at + 1, invitationId)).toMatchObject({ state: "en_attente", error: "Error: 421 occupé", stale: true });
  });

  it("minuit à Paris (31 décembre → 1er janvier) : prévu 23:50, lu 00:05 → pas d'alerte ; 00:05 + 1 ms → alerte", async () => {
    const { invitationId } = await invite();
    const next = Date.UTC(2026, 11, 31, 22, 50, 0);
    const at = Date.UTC(2026, 11, 31, 23, 5, 0);
    // Lien encore valable ce soir-là (sinon « expirée », jamais d'alerte).
    await setRow(invitationId, { ...failedOnce(next, next - 60 * MINUTE), expiresAt: new Date(at + 24 * 60 * MINUTE) });
    expect(await summaryAt(at, invitationId)).toMatchObject({ state: "en_attente", stale: false });
    expect(await summaryAt(at + 1, invitationId)).toMatchObject({ state: "en_attente", stale: true });
  });

  it("long délai avant le nouvel essai (2 h) : pas d'alerte pendant l'attente, même créée il y a 5 h ; alerte 15 min + 1 ms après l'heure prévue", async () => {
    const { invitationId } = await invite();
    const at = START + 5 * 60 * MINUTE;
    const next = at + 2 * 60 * MINUTE;
    await setRow(invitationId, failedOnce(next, START));
    for (const t of [at, next, next + STALE]) expect((await summaryAt(t, invitationId)).stale, String(t - at)).toBe(false);
    expect((await summaryAt(next + STALE + 1, invitationId)).stale).toBe(true);
  });

  it("la création récente ne compte plus après un essai raté : créée il y a 1 min mais nouvel essai en retard de 16 min → alerte", async () => {
    const { invitationId } = await invite();
    const at = START + 60 * MINUTE;
    await setRow(invitationId, failedOnce(at - 16 * MINUTE, at - MINUTE));
    expect((await summaryAt(at, invitationId)).stale).toBe(true);
  });

  it("envoi coincé « en cours » après un essai raté (programme de fond arrêté en plein envoi) : l'alerte est donnée", async () => {
    const { invitationId } = await invite();
    const at = START + 60 * MINUTE;
    await setRow(invitationId, { ...failedOnce(at - 40 * MINUTE), emailStatus: "sending", emailClaimedAt: new Date(at - 39 * MINUTE) });
    expect(await summaryAt(at, invitationId)).toMatchObject({ state: "en_attente", error: "Error: 421 occupé", stale: true });
  });

  it("essai raté en retard, puis envoi réussi : plus d'alerte ni de raison, « envoyée »", async () => {
    const { invitationId } = await invite();
    const at = START + 60 * MINUTE;
    await setRow(invitationId, failedOnce(at - 30 * MINUTE));
    expect((await summaryAt(at, invitationId)).stale).toBe(true);
    await setRow(invitationId, { emailStatus: "sent", emailSentAt: new Date(at), emailLastError: null, linkCiphertext: null });
    expect(await summaryAt(at + MINUTE, invitationId)).toMatchObject({ state: "envoyee", error: null, stale: false });
  });

  it("essai raté en retard, puis mot de passe initial : invitation « annulée », sans alerte ni raison", async () => {
    const { invitationId, user } = await invite();
    const at = START + 60 * MINUTE;
    await setRow(invitationId, failedOnce(at - 30 * MINUTE));
    expect((await summaryAt(at, invitationId)).stale).toBe(true);
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    const summary = await summaryAt(at, invitationId);
    expect(summary.state).not.toBe("en_attente");
    expect(summary).toMatchObject({ error: null, stale: false });
  });

  it("deux invités de A, un en retard et un à l'heure : seule la bonne ligne porte l'alerte", async () => {
    const late = await invite();
    const ok = await invite();
    const at = START + 60 * MINUTE;
    await setRow(late.invitationId, failedOnce(at - 20 * MINUTE));
    await setRow(ok.invitationId, failedOnce(at - 10 * MINUTE));
    baseNow = at;
    const list = await service.listInvitations(admin(), f.ids.A);
    expect(list.find((i) => i.id === late.invitationId)?.stale).toBe(true);
    expect(list.find((i) => i.id === ok.invitationId)?.stale).toBe(false);
  });
});

describe("T111 QA — renvoi après un mot de passe initial", () => {
  async function refusedKey(promise: Promise<unknown>) {
    const error = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ValidationError);
    return (error as { messageRef?: { key: string } }).messageRef?.key;
  }

  it("deux « Nouveau mot de passe » de suite puis deux renvois : toujours le message dédié", async () => {
    const { user } = await invite();
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    for (let i = 0; i < 2; i += 1) {
      expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }))).toBe(
        "admin.error.invitationClosedByPassword",
      );
    }
  });

  it("invitation renvoyée (nouveau lien), puis mot de passe initial : renvoi refusé avec le message dédié", async () => {
    const { user } = await invite();
    await service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id });
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }))).toBe(
      "admin.error.invitationClosedByPassword",
    );
  });

  it("le client A lui-même, l'admin entré dans l'espace de A ou un client B : renvoi refusé, jamais le message dédié", async () => {
    const { user } = await invite();
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    const before = await f.handle.db.select().from(invitations);
    for (const ctx of [
      { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A },
      { userId: f.ids.admin, role: "admin" as const, clientId: f.ids.A },
      { userId: f.ids.userB, role: "client" as const, clientId: f.ids.B },
    ]) {
      const error = await service.resendInvitation(ctx, { clientId: f.ids.A, userId: user.id }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(error, JSON.stringify(ctx)).not.toBeNull();
      expect((error as { messageRef?: { key: string } }).messageRef?.key).not.toBe("admin.error.invitationClosedByPassword");
    }
    expect(await f.handle.db.select().from(invitations)).toEqual(before);
  });
});
