// T111 — moteur des invitations : alerte « en attente depuis longtemps » après
// un essai raté (nouvel essai prévu en retard de plus de 15 minutes, limite
// exacte), et message dédié au renvoi d'une invitation annulée par un mot de
// passe initial. Heure de la base figée (règle T38).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { auditLog, invitations, serviceState } from "@/server/db/schema";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { NotFoundError, ValidationError } from "./errors";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { createInvitationService, INVITATION_STALE_MINUTES, type InvitationService } from "./invitations";

const SECRET = "secret-t111-invitations-0123456789abcdef-abcdef";
const MINUTE = 60_000;
const STALE = INVITATION_STALE_MINUTES * MINUTE;
/** Dimanche 25 octobre 2026, 01:00 à Paris (heure d'été, la nuit du passage à l'heure d'hiver). */
const START = Date.UTC(2026, 9, 24, 23, 0, 0);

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
  service.createInvitation(admin(), { clientId, email: `t111-${(n += 1)}@comptoir.example.com`, name: `Invitée ${n}` });
const setRow = (id: string, values: Partial<typeof invitations.$inferInsert>) =>
  f.handle.db.update(invitations).set(values).where(eq(invitations.id, id));
/** Liste lue avec `now()` = `at` exactement (nouvelle milliseconde : pas de microseconde ajoutée). */
async function summaryAt(at: number, id: string, clientId = f.ids.A) {
  baseNow = at;
  const [summary] = (await service.listInvitations(admin(), clientId)).filter((i) => i.id === id);
  return summary!;
}

describe("T111 — attente longue après un essai raté", () => {
  it("nouvel essai prévu en retard de 15 min pile : pas d'alerte ; de 15 min + 1 ms : alerte", async () => {
    const { invitationId } = await invite();
    const at = START + 3 * 60 * MINUTE;
    await setRow(invitationId, { emailAttempts: 1, emailLastError: "Error: 421 occupé", emailNextAttemptAt: new Date(at - STALE) });
    expect(await summaryAt(at, invitationId)).toMatchObject({ state: "en_attente", error: "Error: 421 occupé", stale: false });
    baseNow = START;
    await setRow(invitationId, { emailNextAttemptAt: new Date(at - STALE - 1) });
    expect(await summaryAt(at, invitationId)).toMatchObject({ state: "en_attente", error: "Error: 421 occupé", stale: true });
  });

  it("nouvel essai prévu dans le futur, ou en retard de moins de 15 min : pas d'alerte, même créée il y a des heures", async () => {
    const { invitationId } = await invite();
    const at = START + 5 * 60 * MINUTE;
    for (const next of [at + 30 * MINUTE, at, at - 14 * MINUTE]) {
      await setRow(invitationId, { emailAttempts: 2, emailLastError: "Error: 451", emailNextAttemptAt: new Date(next) });
      expect((await summaryAt(at, invitationId)).stale).toBe(false);
      baseNow = START;
    }
  });

  it("sans essai raté : inchangé (création il y a 15 min pile → alerte ; 1 ms de moins → pas d'alerte)", async () => {
    const { invitationId } = await invite();
    await setRow(invitationId, { createdAt: new Date(START), emailNextAttemptAt: new Date(START) });
    expect((await summaryAt(START + STALE - 1, invitationId)).stale).toBe(false);
    expect((await summaryAt(START + STALE, invitationId)).stale).toBe(true);
  });

  it("passage à l'heure d'hiver (25 octobre 2026, 03:00 → 02:00 à Paris) : le retard se compte en vraies minutes", async () => {
    const { invitationId } = await invite();
    // Prévu à 02:50 heure d'été (00:50 UTC) ; lu à 02:05 heure d'hiver (01:05 UTC) : 15 min de retard pile.
    const next = Date.UTC(2026, 9, 25, 0, 50, 0);
    const at = Date.UTC(2026, 9, 25, 1, 5, 0);
    await setRow(invitationId, { emailAttempts: 1, emailLastError: "Error: 421", emailNextAttemptAt: new Date(next) });
    expect((await summaryAt(at, invitationId)).stale).toBe(false);
    expect((await summaryAt(at + 1, invitationId)).stale).toBe(true);
  });

  it("seulement « en attente » : envoyée, en échec, remplacée, acceptée ou expirée avec un vieux nouvel essai → jamais d'alerte", async () => {
    const at = START + 10 * 60 * MINUTE;
    const old = new Date(at - 2 * STALE);
    const cases: Partial<typeof invitations.$inferInsert>[] = [
      { emailStatus: "sent", emailSentAt: new Date(START) },
      { emailStatus: "failed" },
      { replacedAt: new Date(START) },
      { usedAt: new Date(START) },
      { expiresAt: new Date(START + MINUTE) },
    ];
    for (const values of cases) {
      const { invitationId } = await invite();
      await setRow(invitationId, { emailAttempts: 1, emailLastError: "Error: 421", emailNextAttemptAt: old, ...values });
      expect((await summaryAt(at, invitationId)).stale, JSON.stringify(values)).toBe(false);
      baseNow = START;
    }
  });

  it("isolation : l'invitation en retard de A n'apparaît pas dans la liste de B, et la liste reste réservée à l'admin hors espace", async () => {
    const a = await invite(f.ids.A);
    const b = await invite(f.ids.B);
    const at = START + 2 * 60 * MINUTE;
    await setRow(a.invitationId, { emailAttempts: 1, emailLastError: "Error: 421 chez A", emailNextAttemptAt: new Date(at - 2 * STALE) });
    baseNow = at;
    const listB = await service.listInvitations(admin(), f.ids.B);
    expect(listB.map((i) => i.id)).toEqual([b.invitationId]);
    expect(listB[0]).toMatchObject({ error: null, stale: true });
    expect(JSON.stringify(listB)).not.toContain("chez A");
    for (const ctx of [
      { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A },
      { userId: f.ids.admin, role: "admin" as const, clientId: f.ids.A },
    ]) {
      await expect(service.listInvitations(ctx, f.ids.A)).rejects.toThrow();
    }
  });
});

describe("T111 — renvoi d'une invitation annulée par un mot de passe initial", () => {
  async function refusedKey(promise: Promise<unknown>) {
    const error = await promise.then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ValidationError);
    return (error as { messageRef?: { key: string } }).messageRef?.key;
  }

  it("mot de passe initial puis renvoi : message dédié, rien d'écrit (ni invitation ni audit)", async () => {
    const { user } = await invite();
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    const rows = await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id));
    const audit = await f.handle.db.select().from(auditLog);
    expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }))).toBe(
      "admin.error.invitationClosedByPassword",
    );
    expect(await f.handle.db.select().from(invitations).where(eq(invitations.userId, user.id))).toEqual(rows);
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(audit.length);
  });

  it("invitation acceptée, puis mot de passe initial : « déjà acceptée » reste le message (prioritaire)", async () => {
    const { user, invitationId } = await invite();
    await setRow(invitationId, { usedAt: new Date(START) });
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    expect(await refusedKey(service.resendInvitation(admin(), { clientId: f.ids.A, userId: user.id }))).toBe("admin.error.invitationAccepted");
  });

  it("isolation : renvoi demandé avec la fiche de B pour un invité de A annulé → introuvable, pas le message dédié", async () => {
    const { user } = await invite(f.ids.A);
    await f.service.resetClientUserPassword(admin(), { clientId: f.ids.A, userId: user.id });
    await expect(service.resendInvitation(admin(), { clientId: f.ids.B, userId: user.id })).rejects.toBeInstanceOf(NotFoundError);
  });
});
