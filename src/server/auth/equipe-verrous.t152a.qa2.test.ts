// QA T152a (tour 2) — `FOR NO KEY UPDATE` sur un VRAI PostgreSQL (PGlite met
// les transactions en file : ni course ni interblocage n'y existent).
// - Le membre X lui-même est désactivé PENDANT son renvoi d'invitation / son
//   changement d'adresse, dans les deux ordres : jamais d'interblocage ; à la
//   fin X est désactivé ; désactivation d'abord → le renvoi est refusé, rien
//   d'écrit ; renvoi d'abord → la nouvelle invitation ne part pas (compte désactivé).
// - Sessions : toujours toutes fermées par la désactivation sous le nouveau
//   verrou, même quand elle passe en même temps qu'une autre action.
// - L'auteur du renvoi (A) est lui-même désactivé pendant que son renvoi écrit
//   l'audit (clé étrangère vers A) : pas d'interblocage.
// On attend des états de la base (verrou en attente), jamais une durée. Aucune date fixe.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { accounts, auditLog, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import type { AlertMail } from "@/worker/notify";
import { createInvitationSender } from "@/worker/invitations";
import { createAuth } from "./better-auth";
import { createEmailChangeService } from "./email-change";
import { generateInvitationToken, hashInvitationToken } from "./invitation-token";
import { LoginRateLimiter } from "./login-rate-limit";
import { createTeamService } from "./team";

const SECRET = "secret-de-test-qa2-verrous-t152a-0123456789abcdef";
const IDS = { a: "t152a-qa2-1-a", b: "t152a-qa2-2-b", x: "t152a-qa2-3-x", y: "t152a-qa2-4-y" } as const;

describe.skipIf(!POSTGRES_BIN)("QA2 T152a — désactivation sous `NO KEY UPDATE` en même temps qu'une autre action (vrai PostgreSQL)", () => {
  let pg: PostgresReel;
  let direct: DatabaseHandle;
  let holder: DatabaseHandle;
  let web1: DatabaseHandle;
  let web2: DatabaseHandle;
  let observer: DatabaseHandle;
  const as = (userId: string) => ({ userId, role: "admin" as const, clientId: null });
  const make = (h: DatabaseHandle) => ({
    team: createTeamService({ db: h.db, auth: createAuth(h.db, { baseURL: "http://localhost:3000" }), secret: SECRET }),
    email: createEmailChangeService({
      db: h.db,
      auth: createAuth(h.db, { baseURL: "http://localhost:3000" }),
      secret: SECRET,
      passwordLimiter: new LoginRateLimiter(),
    }),
  });

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-152a-qa2");
    await pg.creerBase("verrous_t152a_qa2");
    direct = createDatabase(pg.url("verrous_t152a_qa2"));
    holder = createDatabase(pg.url("verrous_t152a_qa2"));
    web1 = createDatabase(pg.url("verrous_t152a_qa2"));
    web2 = createDatabase(pg.url("verrous_t152a_qa2"));
    observer = createDatabase(pg.url("verrous_t152a_qa2"));
    await direct.migrate();
    await direct.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
  }, 180_000);
  afterAll(async () => {
    for (const h of [observer, web2, web1, holder, direct]) await h?.close();
    await pg?.arreter();
  }, 60_000);

  beforeEach(async () => {
    const { db } = direct;
    await db.delete(auditLog);
    await db.delete(emailChangeNotices);
    await db.delete(sessions);
    await db.delete(invitations);
    await db.delete(accounts);
    await db.delete(users);
    for (const [key, id] of Object.entries(IDS)) {
      await db.insert(users).values({ id, email: `${key}@tevee.example.com`, name: key.toUpperCase(), role: "admin" });
      if (key !== "x") await db.insert(accounts).values({ userId: id, accountId: id, providerId: "credential", password: `empreinte-factice-${key}` });
    }
    await db.insert(invitations).values({
      userId: IDS.x,
      clientId: null,
      userRole: "admin",
      tokenHash: hashInvitationToken(generateInvitationToken()),
      emailStatus: "sent",
      expiresAt: sql`now() + interval '72 hours'` as never,
    });
    // Sessions de X et de A (deux chacun) : la désactivation doit fermer toutes celles du compte visé.
    for (const userId of [IDS.x, IDS.x, IDS.a, IDS.a]) {
      await db.insert(sessions).values({ token: `jeton-factice-${generateInvitationToken()}`, userId, expiresAt: sql`now() + interval '7 days'` as never });
    }
  });

  async function untilWaitingForLock(count: number): Promise<void> {
    for (let i = 0; i < 400; i++) {
      const rows = await observer.db.execute<{ n: number }>(
        sql`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
      );
      if (Number((rows as unknown as { n: number }[])[0]?.n ?? 0) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`moins de ${count} transaction(s) en attente d'un verrou`);
  }
  const settle = <T>(p: Promise<T>) =>
    p.then(
      (value) => ({ ok: true as const, value, error: null as unknown }),
      (error: unknown) => ({ ok: false as const, value: null, error }),
    );
  /** Code PostgreSQL d'une erreur de la base (interblocage : 40P01) ; nul pour une erreur métier ou un succès. */
  const pgCode = (r: { ok: boolean; error: unknown }) => {
    if (r.ok) return null;
    const e = r.error as { code?: string; cause?: { code?: string } };
    return e.cause?.code ?? e.code ?? null;
  };
  const messageKey = (r: { error: unknown }) => (r.error as { messageRef?: { key: string } } | null)?.messageRef?.key;

  /** Tient une ligne (par une autre connexion) jusqu'à `release`. */
  function hold(lock: (tx: Parameters<Parameters<DatabaseHandle["db"]["transaction"]>[0]>[0]) => Promise<unknown>) {
    let release!: () => void;
    const go = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = holder.db.transaction(async (tx) => {
      await lock(tx);
      ready();
      await go;
    });
    return { started, release, done };
  }
  const holdInvitationOf = (userId: string) => hold((tx) => tx.select({ id: invitations.id }).from(invitations).where(eq(invitations.userId, userId)).for("update"));
  const holdOneSessionOf = (userId: string) =>
    hold((tx) => tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId)).limit(1).for("update"));

  const sessionsOf = async (userId: string) => (await direct.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId))).length;
  const isActive = async (userId: string) => (await direct.db.select({ active: users.active }).from(users).where(eq(users.id, userId)))[0]!.active;
  async function workerSends(): Promise<AlertMail[]> {
    const sent: AlertMail[] = [];
    // Heure du worker = heure de la base (les délais des invitations y sont posés par `now()`), pas l'horloge du test.
    const rows = await direct.db.execute<{ t: string }>(sql`select now()::text as t`);
    const dbNow = new Date((rows as unknown as { t: string }[])[0]!.t);
    await createInvitationSender({
      config: readAlertEmailConfig({
        ALERT_SMTP_URL: "smtp://utilisateur:motdepasse-factice@smtp.example.com:587",
        ALERT_EMAIL_TO: "equipe@example.com",
        ALERT_EMAIL_FROM: "tevee-screens@example.com",
      }),
      mailer: {
        async send(mail: AlertMail) {
          sent.push(mail);
          return { rejected: [] };
        },
      },
      appUrl: "http://localhost:3000",
      secret: SECRET,
    }).run({ db: direct.db, logger: { info: () => {}, warn: () => {}, error: () => {} }, now: () => dbNow });
    return sent;
  }

  type Action = (s: ReturnType<typeof make>) => Promise<unknown>;
  const ACTIONS: [string, Action][] = [
    ["renvoi de l'invitation de X par A", (s) => s.team.resendInvitation(as(IDS.a), { userId: IDS.x })],
    ["changement d'adresse de X par A", (s) => s.email.changeEmail(as(IDS.a), { userId: IDS.x, email: "x.nouvelle@tevee.example.com" })],
  ];

  it.each(ACTIONS)("%s d'abord, B désactive X pendant ce temps : pas d'interblocage, X désactivé, sessions fermées, rien ne part", async (label, action) => {
    const h = holdInvitationOf(IDS.x);
    await h.started;
    const ofA = settle(action(make(web1)));
    await untilWaitingForLock(1);
    const ofB = settle(make(web2).team.deactivateMember(as(IDS.b), { userId: IDS.x }));
    await untilWaitingForLock(2);
    h.release();
    await h.done;
    const [a, b] = [await ofA, await ofB];
    expect(pgCode(a)).toBeNull();
    expect(pgCode(b)).toBeNull();
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    // Le changement d'adresse (T151a) ferme déjà lui-même les sessions de X : la désactivation n'en trouve plus.
    expect(b.value).toMatchObject({ changed: true, sessionsClosed: label.startsWith("renvoi") ? 2 : 0 });
    expect(await isActive(IDS.x)).toBe(false);
    expect(await sessionsOf(IDS.x)).toBe(0);
    expect(await sessionsOf(IDS.a)).toBe(2);
    // L'invitation préparée pour X (renvoi, ou nouvelle adresse) ne part pas : compte désactivé.
    expect(await workerSends()).toEqual([]);
    const open = await direct.db
      .select({ id: invitations.id })
      .from(invitations)
      .where(and(eq(invitations.userId, IDS.x), sql`${invitations.replacedAt} IS NULL`, eq(invitations.emailStatus, "pending")));
    expect(open.length, label).toBe(1);
  });

  it.each(ACTIONS)("désactivation de X d'abord, puis %s : pas d'interblocage, X reste désactivé", async (label, action) => {
    // La désactivation (B) s'arrête à la fermeture des sessions de X, verrou des comptes admin pris.
    const h = holdOneSessionOf(IDS.x);
    await h.started;
    const ofB = settle(make(web2).team.deactivateMember(as(IDS.b), { userId: IDS.x }));
    await untilWaitingForLock(1);
    const ofA = settle(action(make(web1)));
    await untilWaitingForLock(2);
    h.release();
    await h.done;
    const [a, b] = [await ofA, await ofB];
    expect(pgCode(a)).toBeNull();
    expect(pgCode(b)).toBeNull();
    expect(b.value).toMatchObject({ changed: true, sessionsClosed: 2 });
    expect(await isActive(IDS.x)).toBe(false);
    expect(await sessionsOf(IDS.x)).toBe(0);
    if (label.startsWith("renvoi")) {
      // Le renvoi relit X sous son verrou : désactivé → refusé, rien d'écrit.
      expect(a.ok).toBe(false);
      expect(messageKey(a)).toBe("admin.error.invitationUserInactive");
      expect(await direct.db.select().from(invitations).where(eq(invitations.userId, IDS.x))).toHaveLength(1);
      expect(await direct.db.select().from(auditLog).where(eq(auditLog.action, "team.invite_resend"))).toEqual([]);
    }
    expect(await workerSends()).toEqual([]);
  });

  it("B désactive A pendant que A renvoie l'invitation de X (audit avec clé étrangère vers A) : pas d'interblocage", async () => {
    const h = holdInvitationOf(IDS.x);
    await h.started;
    const ofA = settle(make(web1).team.resendInvitation(as(IDS.a), { userId: IDS.x }));
    await untilWaitingForLock(1);
    const ofB = settle(make(web2).team.deactivateMember(as(IDS.b), { userId: IDS.a }));
    // B verrouille A et B, puis attend X (tenu par le renvoi de A).
    await untilWaitingForLock(2);
    h.release();
    await h.done;
    const [a, b] = [await ofA, await ofB];
    expect(pgCode(a)).toBeNull();
    expect(pgCode(b)).toBeNull();
    expect(a.ok).toBe(true);
    expect(b.value).toMatchObject({ changed: true, sessionsClosed: 2 });
    expect(await isActive(IDS.a)).toBe(false);
    expect(await sessionsOf(IDS.a)).toBe(0);
    expect(await direct.db.select().from(auditLog).where(eq(auditLog.action, "team.invite_resend"))).toHaveLength(1);
  });

  it("session créée (autre connexion) pendant qu'une désactivation tient le verrou des comptes : la désactivation la ferme aussi", async () => {
    // Le verrou NO KEY UPDATE ne bloque pas l'insertion d'une session (clé étrangère, KEY SHARE).
    const h = hold((tx) => tx.select({ id: users.id }).from(users).where(eq(users.role, "admin")).orderBy(users.id).for("no key update"));
    await h.started;
    const ofB = settle(make(web2).team.deactivateMember(as(IDS.b), { userId: IDS.y }));
    await untilWaitingForLock(1);
    // Pendant que B attend : une session de Y est insérée et validée sans attendre.
    await direct.db.insert(sessions).values({ token: `jeton-factice-${generateInvitationToken()}`, userId: IDS.y, expiresAt: sql`now() + interval '7 days'` as never });
    h.release();
    await h.done;
    const b = await ofB;
    expect(pgCode(b)).toBeNull();
    expect(b.value).toMatchObject({ changed: true, sessionsClosed: 1 });
    expect(await sessionsOf(IDS.y)).toBe(0);
    expect(await isActive(IDS.y)).toBe(false);
  });
});
