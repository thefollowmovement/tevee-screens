// T152a (tour 2) — verrous sur un VRAI PostgreSQL (PGlite met les transactions
// en file : l'interblocage n'y existe pas). La désactivation verrouille toutes
// les lignes des comptes admin ; l'audit d'une autre action, écrit par un admin
// pendant ce temps, vérifie sa clé étrangère vers l'auteur (`KEY SHARE`). Avec
// `FOR UPDATE`, ces deux verrous se gênent : renvoi d'invitation (ou changement
// d'adresse T151a) du membre X par A pendant que B désactive Y → interblocage,
// PostgreSQL annule une des deux. `FOR NO KEY UPDATE` ne gêne pas `KEY SHARE`.
// Ordre forcé : identifiants choisis (A < B < X < Y, l'ordre du verrou de la
// désactivation) et une ligne d'invitation de X tenue par une autre connexion,
// qui arrête l'action de A juste après le verrou de X. On attend des états de
// la base (verrou en attente), jamais une durée. Aucune date fixe.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { accounts, auditLog, emailChangeNotices, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createAuth } from "./better-auth";
import { createEmailChangeService } from "./email-change";
import { generateInvitationToken, hashInvitationToken } from "./invitation-token";
import { LoginRateLimiter } from "./login-rate-limit";
import { createTeamService } from "./team";

const SECRET = "secret-de-test-verrous-t152a-0123456789abcdef";
const IDS = { a: "t152a-verrou-1-a", b: "t152a-verrou-2-b", x: "t152a-verrou-3-x", y: "t152a-verrou-4-y" } as const;

describe.skipIf(!POSTGRES_BIN)("T152a — désactivation et audit d'un autre admin en même temps (vrai PostgreSQL)", () => {
  let pg: PostgresReel;
  let direct: DatabaseHandle;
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
    pg = await demarrerPostgres("Mdp-Factice-152a-verrous");
    await pg.creerBase("verrous_t152a");
    direct = createDatabase(pg.url("verrous_t152a"));
    web1 = createDatabase(pg.url("verrous_t152a"));
    web2 = createDatabase(pg.url("verrous_t152a"));
    observer = createDatabase(pg.url("verrous_t152a"));
    await direct.migrate();
    await direct.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
  }, 180_000);
  afterAll(async () => {
    for (const h of [observer, web2, web1, direct]) await h?.close();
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
      // X est un membre invité (sans mot de passe) ; les autres peuvent se connecter.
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
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );

  /** Tient la ligne d'invitation de X : l'action de A s'arrête là, après avoir verrouillé X. */
  function holdInvitationOfX() {
    let release!: () => void;
    const go = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = direct.db.transaction(async (tx) => {
      await tx.select({ id: invitations.id }).from(invitations).where(eq(invitations.userId, IDS.x)).for("update");
      ready();
      await go;
    });
    return { started, release, done };
  }

  type ActionOfA = (s: ReturnType<typeof make>) => Promise<unknown>;
  it.each<[string, ActionOfA]>([
    ["renvoi de l'invitation de X par A", (s) => s.team.resendInvitation(as(IDS.a), { userId: IDS.x })],
    ["changement d'adresse de X par A (T151a)", (s) => s.email.changeEmail(as(IDS.a), { userId: IDS.x, email: "x.nouvelle@tevee.example.com" })],
  ])("%s pendant que B désactive Y : les deux passent (pas d'interblocage)", async (_label, actionOfA) => {
    const hold = holdInvitationOfX();
    await hold.started;
    // A verrouille X, puis attend la ligne d'invitation tenue.
    const ofA = settle(actionOfA(make(web1)));
    await untilWaitingForLock(1);
    // B verrouille les comptes admin dans l'ordre (A, B), puis attend X.
    const ofB = settle(make(web2).team.deactivateMember(as(IDS.b), { userId: IDS.y }));
    await untilWaitingForLock(2);
    // A reprend et écrit son audit (clé étrangère vers A, verrouillé par B).
    hold.release();
    await hold.done;
    const [a, b] = [await ofA, await ofB];
    expect(a.ok ? null : (a.error as { cause?: { code?: string } }).cause?.code ?? String(a.error)).toBeNull();
    expect(b.ok ? null : (b.error as { cause?: { code?: string } }).cause?.code ?? String(b.error)).toBeNull();
    const [y] = await direct.db.select({ active: users.active }).from(users).where(eq(users.id, IDS.y));
    expect(y!.active).toBe(false);
    expect(await direct.db.select().from(auditLog).where(eq(auditLog.action, "team.deactivate"))).toHaveLength(1);
    expect(await direct.db.select().from(auditLog).where(eq(auditLog.action, "team.invite_resend"))).toHaveLength(1);
  });

  it("deux désactivations restent l'une après l'autre (le verrou des comptes admin tient toujours)", async () => {
    let release!: () => void;
    const go = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    // Une désactivation « en cours » : verrou des comptes admin pris, comme `lockTeam`.
    const held = direct.db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.role, "admin")).orderBy(users.id).for("no key update");
      ready();
      await go;
    });
    await started;
    const ofB = settle(make(web2).team.deactivateMember(as(IDS.b), { userId: IDS.y }));
    await untilWaitingForLock(1);
    release();
    await held;
    expect((await ofB).ok).toBe(true);
  });
});
