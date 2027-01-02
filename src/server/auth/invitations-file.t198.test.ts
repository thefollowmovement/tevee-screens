// T198 : la file d'envoi des invitations passe par la mécanique commune
// (`src/worker/email-queue.ts`). Ce qui lui reste propre, vérifié avec la vraie
// base : un échec d'envoi quand le lien vient d'expirer est un abandon tout de
// suite (pas de nouvel essai), le lien chiffré est alors effacé ; avant
// l'expiration, nouvel essai et lien gardé. Heure de la base figée (règle T38).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { invitations, serviceState } from "@/server/db/schema";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createInvitationSender } from "@/worker/invitations";
import type { AlertMailer } from "@/worker/notify";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { createInvitationService, type InvitationService } from "./invitations";

const SECRET = "secret-t198-file-invitations-0123456789abcdef";
const APP = "http://localhost:3000";
/** Dimanche 25 octobre 2026, 01:30 à Paris (nuit du passage à l'heure d'hiver). */
const START = Date.UTC(2026, 9, 24, 23, 30, 0);

let f: AuthFixture;
let service: InvitationService;
let baseNow: number;
const logs: string[] = [];
const logger = {
  info: (m: string) => void logs.push(m),
  warn: (m: string) => void logs.push(m),
  error: (m: string) => void logs.push(m),
};
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  logs.length = 0;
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

const workerDeps = () => ({ db: f.handle.db, logger, now: () => new Date(baseNow) });
const sender = (mailer: AlertMailer) => createInvitationSender({ config: smtpConfig, mailer, appUrl: APP, secret: SECRET });
const rowOf = async (id: string) => (await f.handle.db.select().from(invitations).where(eq(invitations.id, id)))[0]!;

describe("T198 — file des invitations sur la mécanique commune", () => {
  it("échec d'envoi avant l'expiration du lien : nouvel essai dans 1 min, lien chiffré gardé", async () => {
    const { invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "t198-a@comptoir.example.com", name: "Invitée A" });
    const result = await sender({ send: () => Promise.reject(new Error("serveur occupé")) }).run(workerDeps());
    expect(result).toEqual({ sent: 0, failed: 0 });
    const row = await rowOf(invitationId);
    expect(row.emailStatus).toBe("pending");
    expect(row.linkCiphertext).not.toBeNull();
    expect(row.emailLastError).toBe("Error: serveur occupé");
    expect(row.emailNextAttemptAt).toEqual(new Date(START + 60_000));
    expect(logs).toEqual([`E-mail d'invitation ${invitationId} non envoyé (Error: serveur occupé)\u00a0; nouvel essai dans 1 min.`]);
  });

  it("le lien expire pendant l'envoi qui échoue : abandon dès le premier essai, lien chiffré effacé", async () => {
    const { invitationId } = await service.createInvitation(admin(), { clientId: f.ids.A, email: "t198-b@comptoir.example.com", name: "Invitée B" });
    const expiresAt = (await rowOf(invitationId)).expiresAt;
    const result = await sender({
      send: () => {
        baseNow = expiresAt.getTime();
        return Promise.reject(new Error("serveur occupé"));
      },
    }).run(workerDeps());
    expect(result).toEqual({ sent: 0, failed: 1 });
    const row = await rowOf(invitationId);
    expect(row.emailStatus).toBe("failed");
    expect(row.linkCiphertext).toBeNull();
    expect(row.emailAttempts).toBe(1);
    expect(row.emailLastError).toBe("Error: serveur occupé");
    expect(logs).toEqual([`E-mail d'invitation ${invitationId} non envoyé (Error: serveur occupé)\u00a0; abandon après 1 essai(s).`]);
  });
});
