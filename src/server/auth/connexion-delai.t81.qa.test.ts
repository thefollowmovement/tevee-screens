// QA T81 — délai maximum par requête sur un vrai PostgreSQL : une requête
// bloquée est abandonnée, puis le verrou est levé. Rien ne doit s'écrire après
// coup, aucune transaction ne doit rester à moitié faite, et les connexions
// doivent revenir au pool. Délai d'une seconde au lieu de 15.
// Facultatif : TEST_POSTGRES_URL=postgres://… (base jetable, son utilisateur propriétaire).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { accounts, auditLog, clients, sessions, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { requestHeadersFrom } from "./auth-test-helpers";
import { createAuth } from "./better-auth";
import { storePasswordHash } from "./password-storage";
import { hashPassword } from "./passwords";
import { createAuthService, type AuthService } from "./session";

const url = process.env.TEST_POSTGRES_URL;
const PASSWORD = "mot-de-passe-qa-t81-solide";
const NEXT = "Nouveau-mot-de-passe-qa-t81";
const DELAI = 90_000;
const UNAVAILABLE = { ok: false, reason: "unavailable", message: fr["error.login.unavailable"] };

describe.skipIf(!url)("QA T81 — vrai PostgreSQL (TEST_POSTGRES_URL) : requête abandonnée puis verrou levé", () => {
  const tag = randomUUID().slice(0, 8);
  const EMAIL = `gerant-${tag}@example.com`;
  const ADMIN = `admin-${tag}@example.com`;
  let direct: DatabaseHandle;
  let handle: DatabaseHandle;
  let service: AuthService;
  let ids: { client: string; user: string; admin: string };
  let release: (() => Promise<void>) | undefined;
  let ip = 0;

  beforeAll(async () => {
    direct = createDatabase(url!);
    await direct.migrate();
    const [client] = await direct.db.insert(clients).values({ name: `Le Comptoir ${tag}` }).returning();
    const [user] = await direct.db.insert(users).values({ email: EMAIL, name: "Gérant", role: "client", clientId: client!.id }).returning();
    const [admin] = await direct.db.insert(users).values({ email: ADMIN, name: "Équipe", role: "admin" }).returning();
    ids = { client: client!.id, user: user!.id, admin: admin!.id };
  }, DELAI);
  afterAll(async () => {
    await direct?.close();
  });
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    handle = createDatabase(url!, { queryTimeoutSeconds: 1 });
    const auth = createAuth(handle.db, { baseURL: "http://localhost:3000", log: true });
    service = createAuthService({ db: handle.db, auth });
    const hash = await hashPassword(auth, PASSWORD);
    // Ferme aussi les sessions du test précédent.
    await storePasswordHash(direct.db, ids.user, hash);
    await storePasswordHash(direct.db, ids.admin, hash);
    await direct.db.delete(auditLog).where(eq(auditLog.clientId, ids.client));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await release?.();
    await handle.close();
  });

  /** Quelqu'un d'autre (le worker, une sauvegarde…) garde un verrou jusqu'à `release`. */
  async function hold(statement: string) {
    const other = postgres(url!, { max: 1 });
    await other.unsafe(`begin; ${statement}`);
    release = async () => {
      release = undefined;
      await other.unsafe("rollback");
      await other.end();
    };
  }
  const login = (email = EMAIL, headers?: Headers) =>
    service.signIn({ email, password: PASSWORD, ip: `203.0.113.${ip++ % 250}`, headers });
  async function connected(email = EMAIL) {
    const result = await login(email);
    if (!result.ok) throw new Error(result.message);
    const headers = requestHeadersFrom(result.headers);
    return { headers, session: (await service.getSession(headers))! };
  }
  const open = (userId = ids.user) => direct.db.select().from(sessions).where(eq(sessions.userId, userId));
  const audit = (action: string) =>
    direct.db.select().from(auditLog).where(and(eq(auditLog.clientId, ids.client), eq(auditLog.action, action)));
  const hashNow = async () => (await direct.db.select({ h: accounts.password }).from(accounts).where(eq(accounts.accountId, ids.user)))[0]!.h;
  const pool = () => (handle.db as unknown as { $client: { stats: { leased: number; waiting: number } } }).$client.stats;
  const logged = () => [console.error, console.warn].flatMap((m) => vi.mocked(m).mock.calls.flat().map((v) => inspect(v, { depth: null }))).join("\n");
  /** Plus aucune de nos requêtes n'attend ni n'écrit dans la base. */
  const pending = async () =>
    [
      ...((await direct.db.execute(
        sql`select query from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and (state like 'idle in transaction%' or state = 'active') and backend_type = 'client backend'`,
      )) as unknown as { query: string }[]),
    ].map((r) => r.query);
  /** Laisse à une écriture tardive le temps d'arriver, puis vérifie que plus rien n'est en cours. */
  async function releaseAndSettle() {
    await release!();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await pending()).toEqual([]);
    expect(pool()).toMatchObject({ leased: 0, waiting: 0 });
  }
  const failure = (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error);

  it("changement de mot de passe bloqué à la dernière étape : rien n'est changé, puis le même changement marche", async () => {
    await connected();
    const { session } = await connected();
    expect(await open()).toHaveLength(2);
    const before = await hashNow();
    await hold("lock table audit_log in exclusive mode");
    const change = () => service.changeOwnPassword(session, { current: PASSWORD, next: NEXT, confirm: NEXT });
    const error = await failure(change());
    expect(error).not.toBeNull();
    const text = inspect(error, { depth: null, showHidden: true });
    for (const secret of [before!, PASSWORD, NEXT, ...(await open()).map((s) => s.token)]) expect(text).not.toContain(secret);
    await releaseAndSettle();
    expect(await hashNow()).toBe(before);
    expect(await open()).toHaveLength(2);
    expect(await audit("user.password_change")).toEqual([]);
    expect(await change()).toEqual({ ok: true });
    expect((await open()).map((s) => s.id)).toEqual([session.sessionId]);
  }, DELAI);

  it("création d'un compte bloquée au milieu : ni compte ni mot de passe ne restent", async () => {
    const email = `zoe-${tag}@example.com`;
    const admin = { userId: ids.admin, role: "admin" as const, clientId: null };
    const create = () => service.createClientUser(admin, { clientId: ids.client, email, name: "Zoé" });
    await hold("lock table audit_log in exclusive mode");
    expect(await failure(create())).not.toBeNull();
    await releaseAndSettle();
    expect(await direct.db.select().from(users).where(eq(users.email, email))).toEqual([]);
    const { user } = await create();
    expect(user.email).toBe(email);
    await direct.db.delete(accounts).where(eq(accounts.accountId, user.id));
    await direct.db.delete(users).where(eq(users.id, user.id));
  }, DELAI);

  it("ouverture d'un espace client bloquée au milieu : espace non ouvert, ligne de session libérée", async () => {
    const { headers, session } = await connected(ADMIN);
    await hold("lock table audit_log in exclusive mode");
    expect(await failure(service.openClientSpace(session, ids.client))).not.toBeNull();
    // Avant même la fin du blocage : la transaction abandonnée ne garde pas la session verrouillée.
    await direct.db.execute(sql`select id from sessions where id = ${session.sessionId} for update nowait`);
    await releaseAndSettle();
    expect((await service.getSession(headers))!.actingAs).toBe(false);
    expect(await audit("space.open")).toEqual([]);
    await service.openClientSpace(session, ids.client);
    expect((await service.getSession(headers))!.actingAs).toBe(true);
    expect(await audit("space.open")).toHaveLength(1);
  }, DELAI);

  it("connexion bloquée en fermant l'ancienne session de l'appareil : « réessayez », seule l'ancienne reste, et elle n'est pas fermée après coup", async () => {
    const { headers, session } = await connected();
    await hold(`select 1 from sessions where id = '${session.sessionId}' for update`);
    expect(await login(EMAIL, headers)).toEqual(UNAVAILABLE);
    await releaseAndSettle();
    expect((await open()).map((s) => s.id)).toEqual([session.sessionId]);
    expect(await service.getSession(headers)).toMatchObject({ sessionId: session.sessionId });
    expect(await login(EMAIL, headers)).toMatchObject({ ok: true });
    expect(await open()).toHaveLength(1);
  }, DELAI);

  it("dix-neuf connexions bloquées à la fois à la création de la session : toutes refusées, aucune session n'apparaît, puis dix-neuf connexions normales", async () => {
    await hold("lock table sessions in exclusive mode");
    const start = Date.now();
    const blocked = await Promise.all(Array.from({ length: 19 }, () => login()));
    expect(blocked.filter((r) => r.ok)).toEqual([]);
    expect(Date.now() - start).toBeLessThan(40_000);
    await releaseAndSettle();
    expect(await open()).toEqual([]);
    // Limite par adresse e-mail (20 essais) : service neuf.
    service = createAuthService({ db: handle.db, auth: createAuth(handle.db, { baseURL: "http://localhost:3000" }) });
    const normal = await Promise.all(Array.from({ length: 19 }, () => login()));
    expect(normal.filter((r) => !r.ok)).toEqual([]);
    expect(await open()).toHaveLength(19);
    expect(pool()).toMatchObject({ leased: 0, waiting: 0 });
  }, DELAI);

  it("plus de transactions bloquées que de connexions : toutes échouent, le pool se vide, les suivantes sont normales", async () => {
    await hold(`select 1 from users where id = '${ids.user}' for update`);
    const rename = (name: string) =>
      handle.db.transaction(async (tx) => {
        await tx.insert(auditLog).values({ actorUserId: ids.admin, clientId: ids.client, action: "qa.t81", targetType: "user", targetId: ids.user, details: {} });
        await tx.update(users).set({ name }).where(eq(users.id, ids.user));
      });
    const errors = await Promise.all(Array.from({ length: 25 }, (_, i) => failure(rename(`Tardif ${i}`))));
    expect(errors.filter((e) => e === null)).toEqual([]);
    await releaseAndSettle();
    expect((await direct.db.select().from(users).where(eq(users.id, ids.user)))[0]!.name).toBe("Gérant");
    expect(await audit("qa.t81")).toEqual([]);
    expect(await Promise.all(Array.from({ length: 25 }, () => failure(rename("Gérant"))))).toEqual(Array(25).fill(null));
    expect(await audit("qa.t81")).toHaveLength(25);
  }, DELAI);

  it("verrou court du worker : l'app attend et réussit ; le worker (sans délai) attend plus longtemps que le délai de l'app", async () => {
    const { session } = await connected();
    await hold(`select 1 from users where id = '${ids.user}' for update`);
    const change = service.changeOwnPassword(session, { current: PASSWORD, next: NEXT, confirm: NEXT });
    await new Promise((resolve) => setTimeout(resolve, 500));
    await release!();
    expect(await change).toEqual({ ok: true });

    const worker = createDatabase(url!, { queryTimeoutSeconds: 0 });
    try {
      await hold(`select 1 from users where id = '${ids.user}' for update`);
      const slow = failure(worker.db.update(users).set({ name: "Gérant" }).where(eq(users.id, ids.user)).then(() => undefined));
      const first = await Promise.race([slow, new Promise((resolve) => setTimeout(resolve, 2_500, "attend"))]);
      expect(first).toBe("attend");
      await release!();
      expect(await slow).toBeNull();
    } finally {
      await worker.close();
    }
  }, DELAI);

  it("le délai vaut par requête : une transaction plus longue que lui, faite de requêtes courtes, va au bout", async () => {
    await handle.db.transaction(async (tx) => {
      for (let i = 0; i < 3; i++) {
        await tx.execute(sql`select pg_sleep(0.6)`);
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
      await tx.update(users).set({ name: "Gérant" }).where(eq(users.id, ids.user));
    });
    expect(pool().leased).toBe(0);
  }, DELAI);

  it("déconnexion et lecture de la session bloquées : réponse, panne notée sans jeton, et tout remarche", async () => {
    const { headers } = await connected();
    const [row] = await open();
    await hold("lock table sessions in access exclusive mode");
    expect(await service.getSession(headers)).toBeNull();
    await service.signOut(headers);
    expect(logged()).toContain("INTERNAL_SERVER_ERROR — cause\u00a0: QUERY_TIMEOUT");
    expect(logged()).toContain("Failed to read session from database — cause\u00a0: QUERY_TIMEOUT");
    for (const secret of [row!.token, EMAIL, PASSWORD]) expect(logged()).not.toContain(secret);
    await releaseAndSettle();
    await service.signOut(headers);
    expect(await open()).toEqual([]);
  }, DELAI);
});

describe("QA T81 — le worker demande une base sans délai", () => {
  // Sans cette option, une longue attente du worker serait coupée à 15 s, et aucun autre test ne le verrait.
  // Lu dans le code : importer ce fichier lancerait le worker.
  it("src/worker/index.ts : getSystemDatabase({ backgroundProgram: true }), et rien d'autre", () => {
    const code = readFileSync(path.join(process.cwd(), "src/worker/index.ts"), "utf8");
    expect([...code.matchAll(/getSystemDatabase\([^)]*\)/g)].map((m) => m[0])).toEqual(["getSystemDatabase({ backgroundProgram: true })"]);
  });
});
