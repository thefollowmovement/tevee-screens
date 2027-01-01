// T202 — course acceptation d'une invitation d'équipe / `create-admin` sur un
// VRAI PostgreSQL (PGlite met les transactions en file : la course n'y existe
// pas). L'acceptation et `upsertAdmin` verrouillent la même ligne du compte
// (`FOR UPDATE`) : l'une attend que l'autre ait fini, dans l'ordre d'arrivée.
//   - create-admin d'abord : l'acceptation relit le mot de passe sous le
//     verrou et refuse (« remplacée »), rien n'est écrit ;
//   - acceptation d'abord : create-admin attend, puis remplace le mot de passe.
// Dans les deux ordres, c'est le mot de passe de create-admin qui reste.
// On attend des états de la base (verrou posé), jamais une durée. Aucune date fixe.
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDatabase, type DatabaseHandle } from "@/server/db/client";
import { accounts, auditLog, invitations, serviceState, sessions, users } from "@/server/db/schema";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { createAuth } from "./better-auth";
import { upsertAdmin } from "./bootstrap";
import { generateInvitationToken, hashInvitationToken } from "./invitation-token";
import { createInvitationService } from "./invitations";
import { readPasswordHash } from "./password-storage";
import { verifyPassword } from "./passwords";

const SECRET = "secret-de-test-course-t202-0123456789abcdef";
const PASSWORD = "Choisi-pendant-la-course-T202-42";
const CLI_PASSWORD = "Pose-par-create-admin-course-77";
const EMAIL = "nina@tevee.example.com";

describe.skipIf(!POSTGRES_BIN)("T202 — acceptation et create-admin en même temps, vrai PostgreSQL", () => {
  let pg: PostgresReel;
  let direct: DatabaseHandle;
  let web: DatabaseHandle;
  let cli: DatabaseHandle;
  let observer: DatabaseHandle;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-T202");
    await pg.creerBase("course_t202");
    direct = createDatabase(pg.url("course_t202"));
    web = createDatabase(pg.url("course_t202"));
    cli = createDatabase(pg.url("course_t202"));
    observer = createDatabase(pg.url("course_t202"));
    await direct.migrate();
    await direct.db.insert(serviceState).values({ id: 1, emailEnabled: true }).onConflictDoUpdate({ target: serviceState.id, set: { emailEnabled: true } });
  }, 180_000);
  afterAll(async () => {
    for (const h of [observer, cli, web, direct]) await h?.close();
    await pg?.arreter();
  }, 60_000);

  beforeEach(async () => {
    const { db } = direct;
    await db.delete(auditLog);
    await db.delete(sessions);
    await db.delete(invitations);
    await db.delete(accounts);
    await db.delete(users);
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

  it.each([
    ["create-admin arrive le premier", "cli" as const],
    ["l'acceptation arrive la première", "accept" as const],
  ])("%s : le mot de passe de create-admin reste, jamais écrasé en silence", async (_label, first) => {
    const token = generateInvitationToken();
    const [member] = await direct.db.insert(users).values({ email: EMAIL, name: "Nina", role: "admin" }).returning();
    const [invitation] = await direct.db
      .insert(invitations)
      .values({
        userId: member!.id,
        clientId: null,
        userRole: "admin",
        tokenHash: hashInvitationToken(token),
        emailStatus: "sent",
        expiresAt: sql`now() + interval '72 hours'` as never,
      })
      .returning();
    const auth = createAuth(web.db, { baseURL: "http://localhost:3000" });
    const links = createInvitationService({ db: web.db, auth, secret: SECRET });
    // La page a été ouverte : lien valide.
    expect(await links.readLink(token)).toMatchObject({ state: "valide", team: true });
    // Verrou sur le compte : les deux demandes attendent, dans leur ordre d'arrivée.
    let release!: () => void;
    const go = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const held = direct.db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, member!.id)).for("update");
      ready();
      await go;
    });
    await started;
    const runCli = () => settle(upsertAdmin(cli.db, { email: EMAIL, password: CLI_PASSWORD }));
    const runAccept = () => settle(links.acceptInvitation({ token, password: PASSWORD, confirm: PASSWORD }));
    let cliDone: ReturnType<typeof runCli>;
    let accepted: ReturnType<typeof runAccept>;
    if (first === "cli") {
      cliDone = runCli();
      await untilWaitingForLock(1);
      accepted = runAccept();
    } else {
      accepted = runAccept();
      await untilWaitingForLock(1);
      cliDone = runCli();
    }
    await untilWaitingForLock(2);
    release();
    await held;
    expect(await cliDone).toMatchObject({ ok: true, value: { userId: member!.id, created: false } });
    const hash = await readPasswordHash(direct.db, member!.id);
    expect(hash).not.toBeNull();
    expect(await verifyPassword(auth, hash!, CLI_PASSWORD)).toBe(true);
    expect(await verifyPassword(auth, hash!, PASSWORD)).toBe(false);
    const [after] = await direct.db.select().from(invitations).where(eq(invitations.id, invitation!.id));
    const acceptAudit = await direct.db.select().from(auditLog).where(eq(auditLog.action, "invitation.accept"));
    if (first === "cli") {
      // Mot de passe relu sous le verrou : refus, rien n'est écrit ; invitation fermée par create-admin.
      expect(await accepted).toEqual({ ok: true, value: { ok: false, reason: "remplacee" } });
      expect(after!.usedAt).toBeNull();
      expect(after!.replacedAt).not.toBeNull();
      expect(acceptAudit).toEqual([]);
    } else {
      // Acceptée d'abord (invitation « acceptée », non remplacée), puis create-admin remplace le mot de passe.
      expect(await accepted).toMatchObject({ ok: true, value: { ok: true, userId: member!.id } });
      expect(after!.usedAt).not.toBeNull();
      expect(after!.replacedAt).toBeNull();
      expect(acceptAudit).toHaveLength(1);
    }
    expect(after!.linkCiphertext).toBeNull();
    expect(await links.readLink(token)).toEqual({ state: first === "cli" ? "remplacee" : "utilisee" });
  });
});
