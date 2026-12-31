// T198 — tests QA (cas limites) des deux files d'envoi du worker passées sur la
// mécanique commune (`src/worker/email-queue.ts`), avec la vraie base PGlite :
// - invitations : lien, jeton, texte chiffré ET empreinte à cheval sur la coupe
//   à 500 caractères (masqués avant la coupe) ; compte ou commerce désactivé
//   (rien ne part, puis part une fois réactivé) ; lien illisible ; lien expiré
//   sans SMTP ; 8e essai raté ; lien qui expire pendant un envoi RÉUSSI ;
//   arrêt pendant un envoi puis reprise avec le même lien ; issue impossible à
//   écrire ; deux workers ensemble ; e-mail envoyé tel que construit ;
// - informations « adresse changée » : envoyée à un compte désactivé, e-mail
//   identique à `buildEmailChangeEmail`, mot de passe SMTP masqué et coupe à
//   500 caractères, trop ancienne sans SMTP, 8e essai raté, arrêt pendant un
//   envoi ;
// - parcours avec la boucle du worker (`createWorkerLoop`) : invitation et
//   informations envoyées, puis arrêt du worker pendant un envoi (abandonné,
//   essai rendu, « Arrêt propre du worker. »), repris au démarrage suivant.
// Les attentes sont celles du code d'avant T198 : ce fichier passe aussi avec
// `git show 3f007732:src/worker/invitations.ts` et `…/email-change-notices.ts`.
// Heure de la base figée (règle T38) : nuit du passage à l'heure d'hiver.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { clients, emailChangeNotices, invitations, serviceState, users } from "@/server/db/schema";
import { buildEmailChangeEmail } from "@/worker/email-change-email";
import {
  createEmailChangeNoticeSender,
  NOTICE_MAX_AGE_MS,
  NOTICE_MAX_ATTEMPTS,
  NOTICE_TOO_OLD,
} from "@/worker/email-change-notices";
import { buildInvitationEmail } from "@/worker/invitation-email";
import {
  createInvitationSender,
  INVITATION_CLAIM_STALE_MS,
  INVITATION_EXPIRED_UNSENT,
  INVITATION_MAX_ATTEMPTS,
  INVITATION_UNREADABLE,
} from "@/worker/invitations";
import { DEFAULT_WORKER_CONFIG } from "@/worker/config";
import type { WorkerDeps } from "@/worker/deps";
import { createWorkerLoop, type WorkerSteps } from "@/worker/loop";
import type { AlertMail, AlertMailer } from "@/worker/notify";
import { createAuthFixture, type AuthFixture } from "./auth-test-helpers";
import { createEmailChangeService } from "./email-change";
import { reglerHorlogeBase } from "./horloge-test-helpers";
import { hashInvitationToken, openInvitationToken } from "./invitation-token";
import { createInvitationService, type InvitationService } from "./invitations";

const SECRET = "secret-qa-t198-files-emails-0123456789abcdef";
const APP = "http://localhost:3000";
const NBSP = "\u00a0";
const INV = "E-mail d'invitation";
const NOTICE = `E-mail «${NBSP}adresse changée${NBSP}»`;
/** Dimanche 25 octobre 2026, 02:30 à Paris, heure d'été (une heure plus tard : 02:30 heure d'hiver). */
const START = Date.UTC(2026, 9, 25, 0, 30, 0);
const TOKEN_IN_TEXT = /\/invitation[#/]([A-Za-z0-9_-]{43})/;
const SMTP_PASSWORD = "motdepasse-factice-qa-t198";

let f: AuthFixture;
let service: InvitationService;
let baseNow: number;
const logs: string[] = [];
const logger = {
  info: (m: string) => void logs.push(`info ${m}`),
  warn: (m: string) => void logs.push(`warn ${m}`),
  error: (m: string) => void logs.push(`error ${m}`),
};
const admin = () => ({ userId: f.ids.admin, role: "admin" as const, clientId: null });
const smtpConfig = readAlertEmailConfig({
  ALERT_SMTP_URL: `smtp://utilisateur:${SMTP_PASSWORD}@smtp.example.com:587`,
  ALERT_EMAIL_TO: "equipe@example.com",
  ALERT_EMAIL_FROM: "tevee-screens@example.com",
});

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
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

const workerDeps = (db = f.handle.db) => ({ db, logger, now: () => new Date(baseNow) });
const invSender = (mailer: AlertMailer | null, secret = SECRET) =>
  createInvitationSender({ config: smtpConfig, mailer, appUrl: APP, secret });
const noticeSender = (mailer: AlertMailer | null) => createEmailChangeNoticeSender({ config: smtpConfig, mailer });
const invRow = async (id: string) => (await f.handle.db.select().from(invitations).where(eq(invitations.id, id)))[0]!;
const noticeRow = async (id: string) => (await f.handle.db.select().from(emailChangeNotices).where(eq(emailChangeNotices.id, id)))[0]!;
const invite = (email: string, name = "Invitée QA", clientId: string | null = null) =>
  service.createInvitation(admin(), { clientId: clientId ?? f.ids.A, email, name });
const never = () => new Promise<never>(() => {});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 600 && !(await check()); i++) await wait(5);
  expect(await check()).toBe(true);
}

function box(send: (mail: AlertMail, signal: AbortSignal | undefined) => Promise<unknown> = async () => {}) {
  const sent: AlertMail[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const mailer: AlertMailer = {
    send(mail, signal) {
      sent.push(mail);
      signals.push(signal);
      return send(mail, signal) as Promise<void>;
    },
  };
  return { mailer, sent, signals };
}

async function addNotice(values: { kind?: "old" | "new"; toEmail?: string; hasPassword?: boolean; userId?: string } = {}) {
  const [row] = await f.handle.db
    .insert(emailChangeNotices)
    .values({ userId: values.userId ?? f.ids.userA, kind: values.kind ?? "new", toEmail: values.toEmail ?? "nouvelle@comptoir.example.com", hasPassword: values.hasPassword ?? true })
    .returning();
  return row!;
}

describe("T198 QA — invitations, vraie base", () => {
  it("lien, jeton, texte chiffré et empreinte à cheval sur la coupe à 500 caractères : masqués avant la coupe (base, journal, /admin)", async () => {
    const kinds = ["lien", "jeton", "chiffré", "empreinte"] as const;
    const ids: string[] = [];
    for (const k of kinds) ids.push((await invite(`t198-${k === "chiffré" ? "chiffre" : k}@comptoir.example.com`)).invitationId);
    const secretsSeen: string[][] = [];
    const m = box(async (mail) => {
      const index = ids.findIndex((_id, i) => mail.to[0] === `t198-${kinds[i] === "chiffré" ? "chiffre" : kinds[i]}@comptoir.example.com`);
      const token = TOKEN_IN_TEXT.exec(mail.text)![1]!;
      const link = `${APP}${TOKEN_IN_TEXT.exec(mail.text)![0]}`;
      const sealed = (await invRow(ids[index]!)).linkCiphertext!;
      const all = [link, token, sealed, hashInvitationToken(token)];
      secretsSeen.push(all);
      // Le secret commence au 490e caractère : coupé à 500, il en resterait le début.
      throw new Error(`${"a".repeat(490 - "Error: ".length)}${all[index]} suite`);
    });
    const result = await invSender(m.mailer).run(workerDeps());
    expect(result).toEqual({ sent: 0, failed: 0 });
    expect(m.sent).toHaveLength(4);
    const state = (await f.handle.db.select().from(serviceState))[0]!;
    const stored = await Promise.all(ids.map(async (id) => (await invRow(id)).emailLastError ?? ""));
    const everywhere = [...stored, ...logs, state.emailLastError ?? ""].join("\n");
    for (const all of secretsSeen) {
      for (const secret of all) expect(everywhere).not.toContain(secret.slice(0, 8));
    }
    for (const error of stored) {
      expect(error.startsWith(`Error: ${"a".repeat(483)}`)).toBe(true);
      expect(error.length).toBeLessThanOrEqual(500);
    }
    expect(logs).toHaveLength(4);
    expect([...logs].sort()).toEqual(ids.map((id, i) => `error ${INV} ${id} non envoyé (${stored[i]})${NBSP}; nouvel essai dans 1 min.`).sort());
  });

  it("compte désactivé, puis commerce désactivé : rien ne part (ni essai compté) ; réactivés, l'invitation part", async () => {
    const { invitationId } = await invite("t198-off@comptoir.example.com");
    const userId = (await invRow(invitationId)).userId;
    const m = box();
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, userId));
    expect(await invSender(m.mailer).run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, userId));
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await invSender(m.mailer).run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    expect(m.sent).toEqual([]);
    expect(await invRow(invitationId)).toMatchObject({ emailStatus: "pending", emailAttempts: 0 });
    expect((await invRow(invitationId)).linkCiphertext).not.toBeNull();
    await f.handle.db.update(clients).set({ active: true }).where(eq(clients.id, f.ids.A));
    expect(await invSender(m.mailer).run(workerDeps())).toEqual({ sent: 1, failed: 0 });
    expect(await invRow(invitationId)).toMatchObject({ emailStatus: "sent", linkCiphertext: null, emailAttempts: 1 });
    expect(logs).toEqual([`info ${INV} ${invitationId} envoyé.`]);
  });

  it("e-mail envoyé tel que construit (expéditeur du réglage, destinataire, texte, HTML)", async () => {
    const { invitationId } = await invite("t198-forme@comptoir.example.com", "Zoé <b>");
    const m = box();
    await invSender(m.mailer).run(workerDeps());
    const mail = m.sent[0]!;
    const token = TOKEN_IN_TEXT.exec(mail.text)![1]!;
    const expected = buildInvitationEmail({ locale: "fr", name: "Zoé <b>", clientName: "Le Comptoir", link: `${APP}${TOKEN_IN_TEXT.exec(mail.text)![0]}` });
    expect(mail).toEqual({ from: "tevee-screens@example.com", to: ["t198-forme@comptoir.example.com"], ...expected });
    expect(Object.keys(mail)).toEqual(["from", "to", "subject", "text", "html"]);
    expect((await invRow(invitationId)).tokenHash).toBe(hashInvitationToken(token));
  });

  it("lien illisible avec le secret du worker (deux invitations) : échec tout de suite, sans envoi, compté deux fois", async () => {
    const a = await invite("t198-illisible-a@comptoir.example.com");
    const b = await invite("t198-illisible-b@comptoir.example.com");
    const m = box();
    expect(await invSender(m.mailer, "un-autre-secret-de-worker-0123456789abcdef").run(workerDeps())).toEqual({ sent: 0, failed: 2 });
    expect(m.sent).toEqual([]);
    for (const { invitationId } of [a, b]) {
      expect(await invRow(invitationId)).toMatchObject({ emailStatus: "failed", linkCiphertext: null, emailLastError: INVITATION_UNREADABLE, emailClaimedAt: null, emailAttempts: 1 });
    }
    expect(logs.sort()).toEqual(
      [a, b].map(({ invitationId }) => `error ${INV} ${invitationId} non envoyé${NBSP}: ${INVITATION_UNREADABLE}.`).sort(),
    );
    const state = (await f.handle.db.select().from(serviceState))[0]!;
    expect([state.emailLastError, state.emailFailingSince]).toEqual([null, null]);
  });

  it("file vide de SMTP (aucun transport) : un lien expiré passe quand même en échec, lien chiffré effacé, une ligne de journal", async () => {
    const { invitationId } = await invite("t198-expire@comptoir.example.com");
    // + 1 ms : la base garde la microseconde, `expiresAt` relu ici ne l'a plus.
    baseNow = (await invRow(invitationId)).expiresAt.getTime() + 1;
    expect(await invSender(null).run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    expect(await invRow(invitationId)).toMatchObject({ emailStatus: "failed", linkCiphertext: null, emailLastError: INVITATION_EXPIRED_UNSENT, emailAttempts: 0 });
    expect(logs).toEqual([`warn ${INV}${NBSP}: 1 lien(s) expiré(s) avant l'envoi, passé(s) en échec.`]);
    // Second passage : rien de plus.
    logs.length = 0;
    await invSender(null).run(workerDeps());
    expect(logs).toEqual([]);
  });

  it("8e essai raté : abandon, lien chiffré effacé, compté dans failed", async () => {
    const { invitationId } = await invite("t198-huit@comptoir.example.com");
    await f.handle.db
      .update(invitations)
      .set({ emailAttempts: INVITATION_MAX_ATTEMPTS - 1, emailNextAttemptAt: new Date(baseNow - 1) })
      .where(eq(invitations.id, invitationId));
    const m = box(() => Promise.reject(new Error("boîte pleine")));
    expect(await invSender(m.mailer).run(workerDeps())).toEqual({ sent: 0, failed: 1 });
    expect(await invRow(invitationId)).toMatchObject({ emailStatus: "failed", linkCiphertext: null, emailAttempts: 8, emailLastError: "Error: boîte pleine", emailClaimedAt: null });
    expect(logs).toEqual([`error ${INV} ${invitationId} non envoyé (Error: boîte pleine)${NBSP}; abandon après 8 essai(s).`]);
  });

  it("le lien expire pendant un envoi RÉUSSI : « envoyé » (pas d'échec), lien chiffré effacé", async () => {
    const { invitationId } = await invite("t198-reussi@comptoir.example.com");
    const expiresAt = (await invRow(invitationId)).expiresAt.getTime();
    const m = box(async () => {
      baseNow = expiresAt + 1;
    });
    expect(await invSender(m.mailer).run(workerDeps())).toEqual({ sent: 1, failed: 0 });
    expect(await invRow(invitationId)).toMatchObject({ emailStatus: "sent", linkCiphertext: null, emailSentAt: new Date(expiresAt + 1) });
  });

  it("transport qui lève de façon synchrone : nouvel essai dans 1 min, lien gardé", async () => {
    const { invitationId } = await invite("t198-sync@comptoir.example.com");
    const mailer: AlertMailer = {
      send: () => {
        throw new Error("transport cassé");
      },
    };
    expect(await invSender(mailer).run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    const row = await invRow(invitationId);
    expect(row).toMatchObject({ emailStatus: "pending", emailAttempts: 1, emailLastError: "Error: transport cassé", emailNextAttemptAt: new Date(baseNow + 60_000) });
    expect(row.linkCiphertext).not.toBeNull();
  });

  it("arrêt du worker pendant un envoi : abandonné, essai rendu, lien gardé ; repris au démarrage suivant avec le même lien", async () => {
    const { invitationId } = await invite("t198-arret@comptoir.example.com");
    const first = box(() => never());
    const s = invSender(first.mailer);
    const running = s.run(workerDeps());
    await until(() => first.sent.length === 1);
    await s.drain(workerDeps(), 20);
    expect(await running).toEqual({ sent: 0, failed: 0 });
    expect(first.signals[0]!.aborted).toBe(true);
    const row = await invRow(invitationId);
    expect(row).toMatchObject({ emailStatus: "pending", emailAttempts: 0, emailClaimedAt: null, emailLastError: null });
    expect(row.linkCiphertext).not.toBeNull();
    expect(logs).toEqual([`warn ${INV} ${invitationId} non envoyé${NBSP}: arrêt du worker${NBSP}; il repartira au prochain démarrage.`]);
    expect(await s.run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    const next = box();
    expect(await invSender(next.mailer).run(workerDeps())).toEqual({ sent: 1, failed: 0 });
    expect(TOKEN_IN_TEXT.exec(next.sent[0]!.text)![1]).toBe(TOKEN_IN_TEXT.exec(first.sent[0]!.text)![1]);
    expect(openInvitationToken(SECRET, invitationId, row.linkCiphertext!)).toBe(TOKEN_IN_TEXT.exec(next.sent[0]!.text)![1]);
  });

  it("issue impossible à écrire après un envoi réussi : notée au journal, comptée envoyée ; reprise seulement après le délai de reprise", async () => {
    const { invitationId } = await invite("t198-issue@comptoir.example.com");
    let broken = false;
    const db = new Proxy(f.handle.db, {
      get(target, prop) {
        if (prop === "update" && broken) {
          return () => {
            throw new Error("base coupée");
          };
        }
        return Reflect.get(target, prop, target) as unknown;
      },
    });
    const m = box(async () => {
      broken = true;
    });
    expect(await invSender(m.mailer).run(workerDeps(db))).toEqual({ sent: 1, failed: 0 });
    expect(logs).toEqual([`info ${INV} ${invitationId} envoyé.`, `error ${INV} ${invitationId}${NBSP}: résultat non enregistré (Error: base coupée).`]);
    broken = false;
    expect((await invRow(invitationId)).emailStatus).toBe("sending");
    const again = box();
    baseNow += INVITATION_CLAIM_STALE_MS - 1;
    expect(await invSender(again.mailer).run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    baseNow += 1;
    expect(await invSender(again.mailer).run(workerDeps())).toEqual({ sent: 1, failed: 0 });
    expect(await invRow(invitationId)).toMatchObject({ emailStatus: "sent", emailAttempts: 2 });
  });

  it("deux workers en même temps sur trois invitations : chacune part une seule fois", async () => {
    const ids = [];
    for (const n of [1, 2, 3]) ids.push((await invite(`t198-deux-${n}@comptoir.example.com`)).invitationId);
    const one = box(() => wait(10));
    const two = box(() => wait(10));
    const results = await Promise.all([invSender(one.mailer).run(workerDeps()), invSender(two.mailer).run(workerDeps())]);
    expect(results[0]!.sent + results[1]!.sent).toBe(3);
    const to = [...one.sent, ...two.sent].map((mail) => mail.to[0]).sort();
    expect(to).toEqual(["t198-deux-1@comptoir.example.com", "t198-deux-2@comptoir.example.com", "t198-deux-3@comptoir.example.com"]);
    for (const id of ids) expect(await invRow(id)).toMatchObject({ emailStatus: "sent", emailAttempts: 1 });
  });
});

describe("T198 QA — informations « adresse changée », vraie base", () => {
  it("compte désactivé : l'information part quand même ; e-mail identique à `buildEmailChangeEmail` ; journal mot pour mot", async () => {
    await f.handle.db.update(users).set({ active: false, locale: "en" }).where(eq(users.id, f.ids.userA));
    const notice = await addNotice({ kind: "old", toEmail: "ancienne@comptoir.example.com", hasPassword: false });
    const m = box();
    expect(await noticeSender(m.mailer).run(workerDeps())).toEqual({ sent: 1, failed: 0 });
    expect(m.sent).toEqual([
      {
        from: "tevee-screens@example.com",
        to: ["ancienne@comptoir.example.com"],
        ...buildEmailChangeEmail({ locale: "en", kind: "old", name: "Gérant A", email: "ancienne@comptoir.example.com", hasPassword: false }),
      },
    ]);
    expect(Object.keys(m.sent[0]!)).toEqual(["from", "to", "subject", "text", "html"]);
    expect(await noticeRow(notice.id)).toMatchObject({ emailStatus: "sent", emailSentAt: new Date(baseNow), emailClaimedAt: null, emailLastError: null, emailAttempts: 1 });
    expect(logs).toEqual([`info ${NOTICE} ${notice.id} envoyé.`]);
  });

  it("échec : mot de passe SMTP masqué, erreur coupée à 500 caractères, aucun autre masquage ; nouvel essai dans 1 min", async () => {
    const notice = await addNotice();
    const m = box(() => Promise.reject(new Error(`auth ${SMTP_PASSWORD} pour nouvelle@comptoir.example.com ${"z".repeat(600)}`)));
    expect(await noticeSender(m.mailer).run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    const row = await noticeRow(notice.id);
    expect(row.emailLastError).not.toContain(SMTP_PASSWORD);
    expect(row.emailLastError).toContain("pour nouvelle@comptoir.example.com zzz");
    expect(row.emailLastError!.length).toBeLessThanOrEqual(500);
    expect(row).toMatchObject({ emailStatus: "pending", emailAttempts: 1, emailNextAttemptAt: new Date(baseNow + 60_000) });
    expect(logs).toEqual([`error ${NOTICE} ${notice.id} non envoyé (${row.emailLastError})${NBSP}; nouvel essai dans 1 min.`]);
  });

  it("trop ancienne, sans SMTP : « échec » sans partir, sans ligne de journal ; un peu moins ancienne : reste en attente", async () => {
    const old = await addNotice({ toEmail: "vieille@comptoir.example.com" });
    baseNow += 1_000;
    const young = await addNotice({ toEmail: "jeune@comptoir.example.com" });
    // + 1 ms : la base garde la microseconde, `createdAt` relu ici ne l'a plus.
    baseNow = old.createdAt.getTime() + NOTICE_MAX_AGE_MS + 1;
    expect(await noticeSender(null).run(workerDeps())).toEqual({ sent: 0, failed: 0 });
    expect(await noticeRow(old.id)).toMatchObject({ emailStatus: "failed", emailLastError: NOTICE_TOO_OLD, emailAttempts: 0 });
    expect((await noticeRow(young.id)).emailStatus).toBe("pending");
    expect(logs).toEqual([]);
  });

  it("8e essai raté : abandon, compté dans failed", async () => {
    const notice = await addNotice();
    await f.handle.db
      .update(emailChangeNotices)
      .set({ emailAttempts: NOTICE_MAX_ATTEMPTS - 1, emailNextAttemptAt: new Date(baseNow - 1) })
      .where(eq(emailChangeNotices.id, notice.id));
    const m = box(() => Promise.reject(new Error("refus")));
    expect(await noticeSender(m.mailer).run(workerDeps())).toEqual({ sent: 0, failed: 1 });
    expect(await noticeRow(notice.id)).toMatchObject({ emailStatus: "failed", emailAttempts: 8, emailLastError: "Error: refus" });
    expect(logs).toEqual([`error ${NOTICE} ${notice.id} non envoyé (Error: refus)${NBSP}; abandon après 8 essai(s).`]);
  });

  it("arrêt du worker pendant un envoi : abandonné, essai rendu ; repart au démarrage suivant", async () => {
    const notice = await addNotice();
    const first = box(() => never());
    const s = noticeSender(first.mailer);
    const running = s.run(workerDeps());
    await until(() => first.sent.length === 1);
    await s.drain(workerDeps(), 20);
    expect(await running).toEqual({ sent: 0, failed: 0 });
    expect(await noticeRow(notice.id)).toMatchObject({ emailStatus: "pending", emailAttempts: 0, emailClaimedAt: null });
    expect(logs).toEqual([`warn ${NOTICE} ${notice.id} non envoyé${NBSP}: arrêt du worker${NBSP}; il repartira au prochain démarrage.`]);
    const next = box();
    expect(await noticeSender(next.mailer).run(workerDeps())).toEqual({ sent: 1, failed: 0 });
  });

  it("délai de création trop long : message propre à chaque file", () => {
    expect(() => createEmailChangeNoticeSender({ config: smtpConfig, mailer: null, sendTimeoutMs: 150_001 })).toThrow(
      /^Délai d'envoi des informations trop long par rapport au délai de reprise\.$/,
    );
    expect(() => createInvitationSender({ config: smtpConfig, mailer: null, appUrl: APP, secret: SECRET, sendTimeoutMs: 150_001 })).toThrow(
      /^Délai d'envoi des invitations trop long par rapport au délai de reprise\.$/,
    );
    expect(() => createEmailChangeNoticeSender({ config: smtpConfig, mailer: null, sendTimeoutMs: 150_000 })).not.toThrow();
    expect(() => createInvitationSender({ config: smtpConfig, mailer: null, appUrl: APP, secret: SECRET, sendTimeoutMs: 150_000 })).not.toThrow();
  });
});

describe("T198 QA — parcours avec la boucle du worker et la vraie base", () => {
  const steps = { sync: async () => ({ ok: true }), runJob: async () => false } as unknown as WorkerSteps;
  const loopDeps = (): WorkerDeps => ({
    db: f.handle.db,
    xibo: {} as WorkerDeps["xibo"],
    config: { ...DEFAULT_WORKER_CONFIG, storageDir: "/inutilise-t198", syncIntervalMs: 600_000, jobPollMs: 5 },
    logger,
    now: () => new Date(baseNow),
    sleep: async (ms) => void (await wait(ms)),
  });

  it("invitation et changement d'adresse envoyés par le worker ; arrêt pendant un envoi : abandonné puis repris au démarrage suivant", async () => {
    const emailChange = createEmailChangeService({ db: f.handle.db, auth: f.auth, secret: SECRET });
    const { invitationId } = await invite("t198-boucle@comptoir.example.com", "Invitée Boucle");
    await emailChange.changeEmail(admin(), { userId: f.ids.userA, email: "gerant.nouveau@comptoir.example.com" });
    const notices = await f.handle.db.select().from(emailChangeNotices);
    expect(notices.map((n) => n.kind).sort()).toEqual(["new", "old"]);

    const ok = box();
    const loop = createWorkerLoop(loopDeps(), {}, steps, undefined, {
      invitationSender: invSender(ok.mailer),
      emailChangeNoticeSender: noticeSender(ok.mailer),
      shutdownEmailWaitMs: 50,
    });
    const running = loop.run();
    await until(() => ok.sent.length === 3);
    loop.stop();
    await running;
    expect(ok.sent.map((mail) => mail.to[0]).sort()).toEqual(["gerant.nouveau@comptoir.example.com", "gerant@comptoir.example.com", "t198-boucle@comptoir.example.com"]);
    expect((await invRow(invitationId)).emailStatus).toBe("sent");
    for (const n of notices) expect((await noticeRow(n.id)).emailStatus).toBe("sent");
    expect(logs).toContain(`info ${INV} ${invitationId} envoyé.`);
    for (const n of notices) expect(logs).toContain(`info ${NOTICE} ${n.id} envoyé.`);
    expect(logs.at(-1)).toBe("info Arrêt propre du worker.");

    // Nouveau changement d'adresse, puis worker arrêté pendant l'envoi.
    logs.length = 0;
    await emailChange.changeEmail(admin(), { userId: f.ids.userB, email: "gerant.b2@martin.example.com" });
    const pending = (await f.handle.db.select().from(emailChangeNotices).where(eq(emailChangeNotices.userId, f.ids.userB))).map((n) => n.id);
    expect(pending).toHaveLength(2);
    const hung = box(() => never());
    const loop2 = createWorkerLoop(loopDeps(), {}, steps, undefined, {
      invitationSender: invSender(hung.mailer),
      emailChangeNoticeSender: noticeSender(hung.mailer),
      shutdownEmailWaitMs: 50,
    });
    const running2 = loop2.run();
    await until(() => hung.sent.length === 1);
    loop2.stop();
    await running2;
    expect(hung.sent).toHaveLength(1);
    expect(hung.signals[0]!.aborted).toBe(true);
    for (const id of pending) expect(await noticeRow(id)).toMatchObject({ emailStatus: "pending", emailAttempts: 0, emailClaimedAt: null });
    expect(logs.filter((l) => l.includes("arrêt du worker"))).toHaveLength(1);
    expect(logs.at(-1)).toBe("info Arrêt propre du worker.");

    // Démarrage suivant : les deux partent.
    const after = box();
    const loop3 = createWorkerLoop(loopDeps(), {}, steps, undefined, {
      invitationSender: invSender(after.mailer),
      emailChangeNoticeSender: noticeSender(after.mailer),
      shutdownEmailWaitMs: 50,
    });
    const running3 = loop3.run();
    await until(() => after.sent.length === 2);
    loop3.stop();
    await running3;
    for (const id of pending) expect(await noticeRow(id)).toMatchObject({ emailStatus: "sent", emailAttempts: 1 });
  });
});
