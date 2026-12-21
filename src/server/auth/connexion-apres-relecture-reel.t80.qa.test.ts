// QA T80 — vrai PostgreSQL : la base refuse une étape de la connexion juste
// APRÈS la relecture du mot de passe. Pannes réelles de la base (pas des
// requêtes simulées) : un déclencheur qui refuse la suppression de sessions,
// une colonne renommée pendant que la connexion attend la relecture. Réponse
// attendue : « Réessayez dans un instant », aucune erreur levée, et aucune
// nouvelle session laissée quand la base permet de la supprimer. Se passe si
// PostgreSQL n'est pas installé (comme `connexion-reel.t79b`). On attend des
// états de la base (verrou posé), jamais une durée. Aucune date fixe.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { clients, sessions, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { EMAILS, requestHeadersFrom } from "./auth-test-helpers";
import { createAuth, type Auth } from "./better-auth";
import { storePasswordHash } from "./password-storage";
import { hashPassword } from "./passwords";
import { createAuthService, type AuthService } from "./session";

const PASSWORD = "mot-de-passe-qa-t80-solide";
const BASE = "connexion_t80_qa";
const DELAI = 120_000;
const UNAVAILABLE = { ok: false, reason: "unavailable", message: fr["error.login.unavailable"] };

describe.skipIf(!POSTGRES_BIN)("QA T80 — vrai PostgreSQL : panne juste après la relecture du mot de passe", () => {
  let pg: PostgresReel;
  let handle: DatabaseHandle;
  let auth: Auth;
  let service: AuthService;
  let userId: string;
  let ip = 0;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-80");
    await pg.creerBase(BASE);
    handle = createDatabase(pg.url(BASE));
    await handle.migrate();
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [user] = await handle.db
      .insert(users)
      .values({ email: EMAILS.a, name: "Gérant A", role: "client", clientId: client!.id })
      .returning();
    userId = user!.id;
    auth = createAuth(handle.db, { baseURL: "http://localhost:3000" });
    // Panne réelle : la base refuse de supprimer les sessions listées (ou toutes celles d'un utilisateur).
    await handle.db.execute(sql.raw(`
      create table qa_t80_refus (session_id text, user_id text);
      create function qa_t80_refuse_delete() returns trigger language plpgsql as $$
      begin
        if exists (select 1 from qa_t80_refus r where r.session_id = old.id::text or r.user_id = old.user_id) then
          raise exception 'suppression refusée par la base (QA T80)';
        end if;
        return old;
      end $$;
      create trigger qa_t80_refus before delete on sessions for each row execute function qa_t80_refuse_delete();
    `));
  }, DELAI);
  afterAll(async () => {
    await handle?.close();
    await pg?.arreter();
  }, 60_000);
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await handle.db.execute(sql`delete from qa_t80_refus`);
    service = createAuthService({ db: handle.db, auth });
    await storePasswordHash(handle.db, userId, await hashPassword(auth, PASSWORD));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await handle.db.execute(sql`delete from qa_t80_refus`);
    await unfinished?.("rollback");
    unfinished = undefined;
  });

  const login = (headers?: Headers) => service.signIn({ email: EMAILS.a, password: PASSWORD, ip: `203.0.113.${190 + (ip++ % 50)}`, headers });
  const open = async () =>
    (await handle.db.select({ id: sessions.id, token: sessions.token }).from(sessions).where(eq(sessions.userId, userId))).map((s) => s);
  const logged = () => vi.mocked(console.error).mock.calls.flat().map(String).join("\n");

  /** Session ouverte sur l'appareil : en-têtes de requête et numéro de la session. */
  async function previousOnDevice() {
    const first = await login();
    if (!first.ok) throw new Error(`connexion de départ refusée : ${first.message}`);
    const headers = requestHeadersFrom(first.headers);
    const [row] = await open();
    return { headers, sessionId: row!.id };
  }

  it("la base refuse de fermer l'ancienne session de l'appareil : « réessayez », la nouvelle session ne reste pas", async () => {
    const previous = await previousOnDevice();
    await handle.db.execute(sql`insert into qa_t80_refus (session_id) values (${previous.sessionId})`);
    expect(await login(previous.headers)).toEqual(UNAVAILABLE);
    // Seule l'ancienne reste (la base a refusé de la fermer) ; la nouvelle a été supprimée.
    expect((await open()).map((s) => s.id)).toEqual([previous.sessionId]);
    // Base réparée : la même connexion marche et il ne reste qu'une session.
    await handle.db.execute(sql`delete from qa_t80_refus`);
    const again = await login(previous.headers);
    expect(again).toMatchObject({ ok: true, userId });
    expect(await open()).toHaveLength(1);
    expect((await open())[0]!.id).not.toBe(previous.sessionId);
  }, DELAI);

  it("double panne (fermeture ET suppression de la nouvelle refusées) : « réessayez », pas d'erreur, aucun jeton au journal ni dans la réponse", async () => {
    const previous = await previousOnDevice();
    await handle.db.execute(sql`insert into qa_t80_refus (user_id) values (${userId})`);
    const result = await login(previous.headers);
    expect(result).toEqual(UNAVAILABLE);
    expect(result).not.toHaveProperty("headers");
    // Limite écrite (docs/decisions.md, T80) : les deux lignes restent en base.
    const left = await open();
    expect(left).toHaveLength(2);
    const text = logged();
    expect(text).toContain("Connexion");
    for (const s of left) expect(text).not.toContain(s.token);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain("QA T80");
  }, DELAI);

  it("lecture du rôle impossible (colonne renommée pendant que la connexion attend la relecture) : « réessayez », aucune session", async () => {
    const end = await startChange();
    let answered = false;
    const answer = login().finally(() => (answered = true));
    while ((await waiting()).length === 0) {
      if (answered) throw new Error("la connexion n'a pas attendu le changement");
    }
    // La session est déjà créée ; la base perd la colonne « role » avant la lecture du rôle.
    expect(await open()).toHaveLength(1);
    await handle.db.execute(sql`alter table users rename column role to role_qa_t80`);
    try {
      await end("rollback");
      expect(await answer).toEqual(UNAVAILABLE);
      expect(await open()).toEqual([]);
    } finally {
      await handle.db.execute(sql`alter table users rename column role_qa_t80 to role`);
    }
    expect(await login()).toMatchObject({ ok: true, userId, home: "/ecrans" });
  }, DELAI);

  /** Changement de mot de passe abandonnable qui retient la relecture (même méthode que T79b). */
  let unfinished: ((how: "commit" | "rollback") => Promise<void>) | undefined;
  async function startChange() {
    const hash = await hashPassword(auth, "Autre-mot-de-passe-qa-2026");
    let finish!: (how: "commit" | "rollback") => void;
    const decision = new Promise<"commit" | "rollback">((resolve) => (finish = resolve));
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    const done = handle.db
      .transaction(async (tx) => {
        await storePasswordHash(tx, userId, hash);
        ready();
        if ((await decision) === "rollback") throw new Error("abandon");
      })
      .catch((error: Error) => expect(error.message).toBe("abandon"));
    await Promise.race([started, done]);
    const end = async (how: "commit" | "rollback") => {
      unfinished = undefined;
      finish(how);
      await done;
    };
    unfinished = end;
    return end;
  }
  async function waiting(): Promise<number[]> {
    const rows = (await handle.db.execute<{ pid: number }>(
      sql`select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    )) as unknown as { pid: number }[];
    return rows.map((r) => r.pid);
  }
});
