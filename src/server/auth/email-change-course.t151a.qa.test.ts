// QA T151a — courses sur un VRAI PostgreSQL (PGlite met les transactions en
// file : la course n'y existe pas). Plusieurs connexions réelles :
//   (1) une autre transaction a pris l'adresse sans être encore validée : le
//       changement attend sur l'index unique, puis « déjà utilisée » si elle
//       est validée, ou passe si elle est annulée ;
//   (2) deux changements vers la même adresse lancés ensemble (deux
//       connexions) : un seul passe, une seule ligne d'audit, deux e-mails ;
//   (3) deux workers sur deux connexions : chaque e-mail d'information part
//       une seule fois (`FOR UPDATE SKIP LOCKED`).
// On attend des états de la base (verrou posé), jamais une durée. Aucune date fixe.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { auditLog, clients, emailChangeNotices, serviceState, sessions, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createEmailChangeNoticeSender } from "@/worker/email-change-notices";
import type { AlertMail } from "@/worker/notify";
import { createAuth } from "./better-auth";
import { createEmailChangeService, type EmailChangeService } from "./email-change";
import { ValidationError } from "./errors";
import { LoginRateLimiter } from "./login-rate-limit";

const SECRET = "secret-de-test-qa-course-t151a-0123456789abcdef";
const EMAIL_A = "gerant@comptoir.example.com";
const EMAIL_B = "gerant@martin.example.com";

describe.skipIf(!POSTGRES_BIN)("QA T151a — changement d'adresse : courses sur un vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let direct: DatabaseHandle;
  let web1: DatabaseHandle;
  let web2: DatabaseHandle;
  let observer: DatabaseHandle;
  let service1: EmailChangeService;
  let service2: EmailChangeService;
  const ids = { admin: "", userA: "", userB: "" };
  const admin = () => ({ userId: ids.admin, role: "admin" as const, clientId: null });

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-151a");
    await pg.creerBase("course_t151a");
    direct = createDatabase(pg.url("course_t151a"));
    web1 = createDatabase(pg.url("course_t151a"));
    web2 = createDatabase(pg.url("course_t151a"));
    observer = createDatabase(pg.url("course_t151a"));
    await direct.migrate();
    const { db } = direct;
    const [a] = await db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [b] = await db.insert(clients).values({ name: "Boulangerie Martin" }).returning();
    ids.admin = (await db.insert(users).values({ email: "admin@tevee.example.com", name: "Admin", role: "admin" }).returning())[0]!.id;
    ids.userA = (await db.insert(users).values({ email: EMAIL_A, name: "Gérant A", role: "client", clientId: a!.id }).returning())[0]!.id;
    ids.userB = (await db.insert(users).values({ email: EMAIL_B, name: "Gérant B", role: "client", clientId: b!.id }).returning())[0]!.id;
    await db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
    const make = (h: DatabaseHandle) =>
      createEmailChangeService({ db: h.db, auth: createAuth(h.db, { baseURL: "http://localhost:3000" }), secret: SECRET, passwordLimiter: new LoginRateLimiter() });
    service1 = make(web1);
    service2 = make(web2);
  }, 180_000);
  afterAll(async () => {
    await observer?.close();
    await web2?.close();
    await web1?.close();
    await direct?.close();
    await pg?.arreter();
  }, 60_000);

  beforeEach(async () => {
    const { db } = direct;
    await db.delete(emailChangeNotices);
    await db.delete(auditLog);
    await db.delete(sessions);
    await db.update(users).set({ email: EMAIL_A }).where(eq(users.id, ids.userA));
    await db.update(users).set({ email: EMAIL_B }).where(eq(users.id, ids.userB));
  });

  async function untilWaitingForLock(): Promise<void> {
    for (let i = 0; i < 400; i++) {
      const rows = await observer.db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (Number((rows as unknown as { n: number }[])[0]?.n ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("aucune transaction n'attend de verrou");
  }
  const emailOf = async (id: string) => (await direct.db.select({ email: users.email }).from(users).where(eq(users.id, id)))[0]!.email;
  const audits = () => direct.db.select().from(auditLog).where(eq(auditLog.action, "user.email_change"));
  const noticesOf = (id: string) => direct.db.select().from(emailChangeNotices).where(eq(emailChangeNotices.userId, id));

  /** B prend `email` dans une transaction tenue ouverte jusqu'à `finish`. */
  function holdEmailOnB(email: string) {
    let finish!: (how: "commit" | "rollback") => void;
    const decision = new Promise<"commit" | "rollback">((resolve) => (finish = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = direct.db
      .transaction(async (tx) => {
        await tx.update(users).set({ email }).where(eq(users.id, ids.userB));
        ready();
        if ((await decision) === "rollback") throw new Error("abandon");
      })
      .catch((error: Error) => expect(error.message).toBe("abandon"));
    return { started, finish, done };
  }

  it.each([
    ["validée", "commit" as const],
    ["annulée", "rollback" as const],
  ])("(1) adresse prise par une transaction pas encore %s : le changement attend, puis suit son issue", async (_label, how) => {
    const wanted = `prise-${how}@example.com`;
    const held = holdEmailOnB(wanted);
    await held.started;
    const change = service1.changeEmail(admin(), { userId: ids.userA, email: wanted.toUpperCase() }).then(
      (r) => r,
      (e: unknown) => e,
    );
    await untilWaitingForLock();
    held.finish(how);
    await held.done;
    const outcome = await change;
    if (how === "commit") {
      expect(outcome).toBeInstanceOf(ValidationError);
      expect((outcome as ValidationError).messageRef).toEqual({ key: "admin.error.emailTaken" });
      expect(await emailOf(ids.userA)).toBe(EMAIL_A);
      expect(await emailOf(ids.userB)).toBe(wanted);
      expect(await audits()).toEqual([]);
      expect(await noticesOf(ids.userA)).toEqual([]);
    } else {
      expect(outcome).not.toBeInstanceOf(Error);
      expect(await emailOf(ids.userA)).toBe(wanted);
      expect(await emailOf(ids.userB)).toBe(EMAIL_B);
      expect(await audits()).toHaveLength(1);
      expect(await noticesOf(ids.userA)).toHaveLength(2);
    }
  });

  it("(2) deux changements vers la même adresse, sur deux connexions, plusieurs fois : un seul passe à chaque fois", async () => {
    for (let round = 0; round < 6; round++) {
      const wanted = `meme-adresse-${round}@example.com`;
      const results = await Promise.allSettled([
        service1.changeEmail(admin(), { userId: ids.userA, email: wanted }),
        service2.changeEmail(admin(), { userId: ids.userB, email: ` ${wanted.toUpperCase()} ` }),
      ]);
      const ok = results.filter((r) => r.status === "fulfilled");
      const ko = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(ok).toHaveLength(1);
      expect(ko).toHaveLength(1);
      expect(ko[0]!.reason).toBeInstanceOf(ValidationError);
      expect((ko[0]!.reason as ValidationError).messageRef).toEqual({ key: "admin.error.emailTaken" });
      const owners = await direct.db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${wanted}`);
      expect(owners).toHaveLength(1);
    }
    expect(await audits()).toHaveLength(6);
    expect(await direct.db.select().from(emailChangeNotices)).toHaveLength(12);
  });

  it("(2 bis) deux changements du MÊME compte en même temps vers deux adresses : les deux passent l'un après l'autre, audit cohérent", async () => {
    const results = await Promise.allSettled([
      service1.changeEmail(admin(), { userId: ids.userA, email: "premiere@example.com" }),
      service2.changeEmail(admin(), { userId: ids.userA, email: "seconde@example.com" }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    const rows = await audits();
    expect(rows).toHaveLength(2);
    const chain = rows.map((r) => r.details as { oldEmail: string; newEmail: string });
    // L'ancienne adresse du second est la nouvelle du premier : rien de perdu.
    const first = chain.find((c) => c.oldEmail === EMAIL_A)!;
    const second = chain.find((c) => c !== first)!;
    expect(second.oldEmail).toBe(first.newEmail);
    expect(await emailOf(ids.userA)).toBe(second.newEmail);
  });

  it("(3) deux workers sur deux connexions, envoi lent : chaque information part une seule fois", async () => {
    await service1.changeEmail(admin(), { userId: ids.userA, email: "w1@example.com" });
    await service1.changeEmail(admin(), { userId: ids.userB, email: "w2@example.com" });
    await service1.changeEmail(admin(), { userId: ids.userA, email: "w3@example.com" });
    const sent: AlertMail[] = [];
    const mailer = {
      async send(mail: AlertMail) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        sent.push(mail);
        return { rejected: [] };
      },
    };
    const config = readAlertEmailConfig({
      ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
      ALERT_EMAIL_TO: "equipe@example.com",
      ALERT_EMAIL_FROM: "tevee-screens@example.com",
    });
    const logger = { info: () => {}, warn: () => {}, error: () => {} };
    const w1 = createEmailChangeNoticeSender({ config, mailer });
    const w2 = createEmailChangeNoticeSender({ config, mailer });
    // Heure de la base (le vrai PostgreSQL ne suit pas l'horloge avancée des tests).
    const clock = await direct.db.execute<{ t: string }>(sql`select now()::text as t`);
    const dbNow = new Date((clock as unknown as { t: string }[])[0]!.t);
    const now = () => new Date(dbNow.getTime() + 1000);
    for (let i = 0; i < 3; i++) {
      await Promise.all([w1.run({ db: web1.db, logger, now }), w2.run({ db: web2.db, logger, now })]);
    }
    expect(sent).toHaveLength(6);
    const rows = await direct.db.select().from(emailChangeNotices);
    expect(rows.every((r) => r.emailStatus === "sent" && r.emailAttempts === 1)).toBe(true);
    const keys = sent.map((m) => `${m.to[0]}|${m.text}`);
    expect(new Set(keys).size).toBe(6);
  });
});
