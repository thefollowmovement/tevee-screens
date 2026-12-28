// QA T152a — courses sur un VRAI PostgreSQL (PGlite met les transactions en
// file : la course n'y existe pas). Plusieurs connexions réelles :
//   (1) deux admins se désactivent l'un l'autre au même moment : un seul
//       passe, il reste un compte actif, une seule ligne d'audit ;
//   (2) trois admins en cercle (A→B, B→C, C→A) : il reste toujours au moins
//       un compte actif qui peut se connecter ;
//   (3) un membre invité accepte pendant qu'on le désactive : à la fin il est
//       désactivé et ne peut pas se connecter, dans les deux ordres ; aucun
//       mot de passe n'est posé après la désactivation ;
//   (4) adresse prise par une transaction pas encore validée : l'invitation
//       attend l'index unique, puis « déjà utilisée » (validée) ou passe (annulée).
// On attend des états de la base (verrou posé), jamais une durée. Aucune date fixe.
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { accounts, auditLog, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createAuth } from "./better-auth";
import { generateInvitationToken, hashInvitationToken } from "./invitation-token";
import { createInvitationService } from "./invitations";
import { createTeamService, type TeamService } from "./team";

const SECRET = "secret-de-test-qa-course-t152a-0123456789abcdef";
const PASSWORD = "Choisi-pendant-la-course-42";

describe.skipIf(!POSTGRES_BIN)("QA T152a — équipe Tevee : courses sur un vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let direct: DatabaseHandle;
  let web1: DatabaseHandle;
  let web2: DatabaseHandle;
  let web3: DatabaseHandle;
  let observer: DatabaseHandle;
  let teams: TeamService[];
  const ids = { a: "", b: "", c: "" };
  const as = (userId: string) => ({ userId, role: "admin" as const, clientId: null });

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-152a");
    await pg.creerBase("course_t152a");
    direct = createDatabase(pg.url("course_t152a"));
    web1 = createDatabase(pg.url("course_t152a"));
    web2 = createDatabase(pg.url("course_t152a"));
    web3 = createDatabase(pg.url("course_t152a"));
    observer = createDatabase(pg.url("course_t152a"));
    await direct.migrate();
    await direct.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
    const make = (h: DatabaseHandle) => createTeamService({ db: h.db, auth: createAuth(h.db, { baseURL: "http://localhost:3000" }), secret: SECRET });
    teams = [make(web1), make(web2), make(web3)];
  }, 180_000);
  afterAll(async () => {
    for (const h of [observer, web3, web2, web1, direct]) await h?.close();
    await pg?.arreter();
  }, 60_000);

  beforeEach(async () => {
    const { db } = direct;
    await db.delete(auditLog);
    await db.delete(sessions);
    await db.delete(invitations);
    await db.delete(accounts);
    await db.delete(users);
    const insert = async (email: string) => {
      const [row] = await db.insert(users).values({ email, name: email, role: "admin" }).returning();
      await db.insert(accounts).values({ userId: row!.id, accountId: row!.id, providerId: "credential", password: `empreinte-factice-${email}` });
      return row!.id;
    };
    ids.a = await insert("a@tevee.example.com");
    ids.b = await insert("b@tevee.example.com");
    ids.c = await insert("c@tevee.example.com");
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
  /** Tient le verrou de toutes les lignes admin jusqu'à `release` : les demandes lancées pendant ce temps partent ensemble. */
  function holdTeamLock() {
    let release!: () => void;
    const go = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = direct.db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.role, "admin")).for("update");
      ready();
      await go;
    });
    return { started, release, done };
  }
  const settle = <T>(p: Promise<T>) =>
    p.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  const activeAdmins = async () =>
    (await direct.db.select({ id: users.id }).from(users).where(and(eq(users.role, "admin"), eq(users.active, true)))).map((r) => r.id);

  it("(1) deux admins se désactivent l'un l'autre au même moment : un seul passe, il en reste un actif", async () => {
    await direct.db.update(users).set({ active: false }).where(eq(users.id, ids.c));
    const lock = holdTeamLock();
    await lock.started;
    const one = settle(teams[0]!.deactivateMember(as(ids.a), { userId: ids.b }));
    const two = settle(teams[1]!.deactivateMember(as(ids.b), { userId: ids.a }));
    await untilWaitingForLock(2);
    lock.release();
    await lock.done;
    const results = [await one, await two];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const failure = results.find((r) => !r.ok) as { error: { messageRef?: { key: string } } };
    expect(failure.error.messageRef?.key).toBe("admin.error.teamLastActiveAdmin");
    expect(await activeAdmins()).toHaveLength(1);
    expect(await direct.db.select().from(auditLog).where(eq(auditLog.action, "team.deactivate"))).toHaveLength(1);
  });

  it("(2) trois admins en cercle (A→B, B→C, C→A) : il reste toujours un compte actif", async () => {
    const lock = holdTeamLock();
    await lock.started;
    const all = [
      settle(teams[0]!.deactivateMember(as(ids.a), { userId: ids.b })),
      settle(teams[1]!.deactivateMember(as(ids.b), { userId: ids.c })),
      settle(teams[2]!.deactivateMember(as(ids.c), { userId: ids.a })),
    ];
    await untilWaitingForLock(3);
    lock.release();
    await lock.done;
    const results = await Promise.all(all);
    const active = await activeAdmins();
    expect(active.length).toBeGreaterThanOrEqual(1);
    // Chaque succès a été fait par un compte encore actif à ce moment : au plus deux sur trois.
    expect(results.filter((r) => r.ok).length).toBeLessThanOrEqual(2);
    expect(await direct.db.select().from(auditLog).where(eq(auditLog.action, "team.deactivate"))).toHaveLength(3 - active.length);
  });

  it.each([
    ["la désactivation arrive la première", "deactivate" as const],
    ["l'acceptation arrive la première", "accept" as const],
  ])("(3) le membre invité accepte pendant qu'on le désactive (%s) : jamais de mot de passe posé après la désactivation", async (_label, first) => {
    const token = generateInvitationToken();
    const [invited] = await direct.db.insert(users).values({ email: "invitee@tevee.example.com", name: "Invitée", role: "admin" }).returning();
    await direct.db.insert(invitations).values({
      userId: invited!.id,
      clientId: null,
      userRole: "admin",
      tokenHash: hashInvitationToken(token),
      emailStatus: "sent",
      expiresAt: sql`now() + interval '72 hours'` as never,
    });
    const links = createInvitationService({ db: web2.db, auth: createAuth(web2.db, { baseURL: "http://localhost:3000" }), secret: SECRET });
    // Verrou sur le compte invité : la désactivation et l'acceptation attendent
    // toutes deux, dans l'ordre où elles sont arrivées (file d'attente du verrou).
    let release!: () => void;
    const go = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const held = direct.db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, invited!.id)).for("update");
      ready();
      await go;
    });
    await started;
    const deactivate = () => settle(teams[0]!.deactivateMember(as(ids.a), { userId: invited!.id }));
    const acceptNow = () => settle(links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD }));
    let off: ReturnType<typeof deactivate>;
    let accept: ReturnType<typeof acceptNow>;
    if (first === "deactivate") {
      off = deactivate();
      await untilWaitingForLock(1);
      accept = acceptNow();
    } else {
      accept = acceptNow();
      await untilWaitingForLock(1);
      off = deactivate();
    }
    await untilWaitingForLock(2);
    release();
    await held;
    expect((await off).ok).toBe(true);
    const accepted = await accept;
    const [row] = await direct.db.select({ active: users.active }).from(users).where(eq(users.id, invited!.id));
    expect(row!.active).toBe(false);
    expect(await direct.db.select().from(sessions).where(eq(sessions.userId, invited!.id))).toEqual([]);
    expect(await links.readLink(token)).toMatchObject({ state: "inconnue" });
    const [password] = await direct.db.select({ p: accounts.password }).from(accounts).where(eq(accounts.userId, invited!.id));
    if (first === "deactivate") {
      // Désactivé d'abord : l'acceptation ne trouve plus de compte actif, rien n'est écrit.
      expect(accepted).toEqual({ ok: true, value: { ok: false, reason: "inconnue" } });
      expect(password).toBeUndefined();
      expect(await direct.db.select().from(auditLog).where(eq(auditLog.action, "invitation.accept"))).toEqual([]);
    } else {
      expect(accepted).toMatchObject({ ok: true, value: { ok: true } });
      expect(password?.p).toBeTruthy();
    }
  });

  it.each([
    ["validée", "commit" as const],
    ["annulée", "rollback" as const],
  ])("(4) adresse prise par une transaction pas encore %s : l'invitation attend, puis suit son issue", async (_label, how) => {
    const wanted = `prise-${how}@tevee.example.com`;
    let finish!: (h: "commit" | "rollback") => void;
    const decision = new Promise<"commit" | "rollback">((resolve) => (finish = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const held = direct.db
      .transaction(async (tx) => {
        await tx.insert(users).values({ email: wanted, name: "Autre", role: "admin" });
        ready();
        if ((await decision) === "rollback") throw new Error("abandon");
      })
      .catch((error: Error) => expect(error.message).toBe("abandon"));
    await started;
    const invite = settle(teams[0]!.inviteMember(as(ids.a), { email: wanted.toUpperCase(), name: "Nina" }));
    await untilWaitingForLock(1);
    finish(how);
    await held;
    const outcome = await invite;
    if (how === "commit") {
      expect(outcome.ok).toBe(false);
      expect((outcome as { error: { messageRef?: { key: string } } }).error.messageRef?.key).toBe("admin.error.emailTaken");
      expect(await direct.db.select().from(invitations)).toEqual([]);
    } else {
      expect(outcome.ok).toBe(true);
      expect(await direct.db.select().from(invitations)).toHaveLength(1);
    }
  });
});
