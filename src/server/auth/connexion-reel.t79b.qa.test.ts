// T79b QA — vrai PostgreSQL : pannes plus brutales que celle de
// `connexion-reel.t79b`, pendant que la connexion attend la fin d'un
// changement de mot de passe (relecture sous verrou) :
// (1) toutes les liaisons de la base coupées d'un coup (connexion ET
//     changement, comme un redémarrage de la base) : « réessayez », l'ancien
//     mot de passe vaut toujours (changement annulé par la base) ; la session
//     peut rester (limite écrite), le changement refait la ferme ;
// (2) PostgreSQL arrêté net : la suppression de la session échoue aussi ;
//     réponse « réessayez » quand même, aucune erreur levée, rien de la base ni
//     jeton au journal. Ce test arrête le serveur : il est le dernier.
// Sauté proprement sans PostgreSQL (comme `backup-reel.t64`). On attend des
// états de la base (verrou posé), jamais une durée.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { clients, sessions, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { EMAILS } from "./auth-test-helpers";
import { createAuth, type Auth } from "./better-auth";
import { storePasswordHash } from "./password-storage";
import { hashPassword } from "./passwords";
import { createAuthService, type AuthService } from "./session";

const OLD = "ancien-mot-de-passe-qa-2026";
const NEW = "Nouveau-mot-de-passe-qa-2026";
const BASE = "connexion_t79b_qa";
const DELAI = 120_000;
const UNAVAILABLE = { ok: false, reason: "unavailable", message: fr["error.login.unavailable"] };

describe.skipIf(!POSTGRES_BIN)("T79b QA — vrai PostgreSQL : coupures franches pendant la relecture du mot de passe", () => {
  let pg: PostgresReel;
  let handle: DatabaseHandle;
  let auth: Auth;
  let service: AuthService;
  let userId: string;
  let stopped = false;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-79-qa");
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
  }, DELAI);
  afterAll(async () => {
    if (!stopped) await handle?.close();
    await pg?.arreter();
  }, 60_000);
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    service = createAuthService({ db: handle.db, auth });
    await storePasswordHash(handle.db, userId, await hashPassword(auth, OLD));
  }, DELAI);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const login = (password: string, ip: string) => service.signIn({ email: EMAILS.a, password, ip });
  const open = async () => (await handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId))).map((s) => s.token);

  /** Changement de mot de passe commencé (empreinte écrite, sessions fermées), jamais enregistré ici. */
  async function startChange() {
    const hash = await hashPassword(auth, NEW);
    let ready!: () => void;
    const started = new Promise<void>((resolve) => (ready = resolve));
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const done = handle.db
      .transaction(async (tx) => {
        await storePasswordHash(tx, userId, hash);
        ready();
        await hold;
        throw new Error("abandon");
      })
      .then(
        () => "enregistré",
        () => "annulé",
      );
    await Promise.race([started, done]);
    return { release, done };
  }
  async function waitingPids(): Promise<number[]> {
    const rows = (await handle.db.execute<{ pid: number }>(
      sql`select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    )) as unknown as { pid: number }[];
    return rows.map((r) => Number(r.pid));
  }
  async function untilWaiting(answered: () => boolean): Promise<void> {
    while ((await waitingPids()).length === 0) {
      if (answered()) throw new Error("la connexion n'a pas attendu le changement");
    }
  }
  /**
   * Base revenue, nouvelle réserve de liaisons (comme l'app redémarrée) : les
   * liaisons coupées de l'ancienne réserve échouent une fois chacune, quelle
   * que soit la requête (hors du champ de T79b, noté dans le rapport QA).
   */
  async function reconnect(): Promise<void> {
    await handle.close().catch(() => undefined);
    handle = createDatabase(pg.url(BASE));
    auth = createAuth(handle.db, { baseURL: "http://localhost:3000" });
    service = createAuthService({ db: handle.db, auth });
  }
  const logged = () =>
    vi
      .mocked(console.error)
      .mock.calls.flat()
      .map((v) => (v instanceof Error ? `${v.message} ${String(v.stack)}` : String(v)))
      .join("\n");

  it("toutes les liaisons de la base coupées (connexion et changement) : « réessayez », l'ancien mot de passe vaut, et le changement refait ferme tout", async () => {
    const change = await startChange();
    let answered = false;
    const answer = login(OLD, "203.0.113.140").finally(() => (answered = true));
    await untilWaiting(() => answered);
    const tokens = await open();
    expect(tokens).toHaveLength(1);
    // La liaison qui attend d'abord (sinon, le changement coupé en premier libère
    // le verrou et la relecture peut aboutir avant d'être coupée : la panne tombe
    // alors APRÈS la relecture, hors du champ de T79b), puis toutes les autres.
    const pids = await waitingPids();
    await pg.admin(`select pg_terminate_backend(${pids.join(", ")})`);
    await pg.admin(`select pg_terminate_backend(pid) from pg_stat_activity where datname = '${BASE}'`);
    expect(await answer).toEqual(UNAVAILABLE);
    change.release();
    expect(await change.done).toBe("annulé");
    const text = logged();
    for (const token of tokens) expect(text).not.toContain(token);
    expect(text).not.toContain(OLD);
    await reconnect();
    // Limite écrite dans docs/decisions.md (T79b) : la suppression de la session
    // est partie sur une liaison coupée elle aussi ; la session peut rester. Elle
    // ne vaut alors que pour le mot de passe d'avant, toujours le bon (le
    // changement a été annulé par la base) …
    const left = await open();
    expect(left.every((t) => tokens.includes(t))).toBe(true);
    expect(await login(NEW, "203.0.113.142")).toMatchObject({ ok: false, reason: "invalid" });
    // … et le changement, refait, la ferme : l'ancien mot de passe n'ouvre plus rien.
    await storePasswordHash(handle.db, userId, await hashPassword(auth, NEW));
    expect(await open()).toEqual([]);
    expect(await login(OLD, "203.0.113.141")).toMatchObject({ ok: false, reason: "invalid" });
    expect(await login(NEW, "203.0.113.144")).toMatchObject({ ok: true, userId });
  }, DELAI);

  it("PostgreSQL arrêté net pendant l'attente : réponse « réessayez », aucune erreur levée, pas de jeton au journal", async () => {
    const change = await startChange();
    let answered = false;
    const answer = login(OLD, "203.0.113.143").finally(() => (answered = true));
    await untilWaiting(() => answered);
    const tokens = await open();
    expect(tokens).toHaveLength(1);
    stopped = true;
    // Arrêt immédiat du serveur : relecture ET suppression de la session échouent.
    const stopping = pg.arreter();
    const result = await answer;
    await stopping;
    change.release();
    await change.done;
    expect(result).toEqual(UNAVAILABLE);
    const text = logged();
    expect(text).toContain("Connexion");
    for (const token of tokens) expect(text).not.toContain(token);
    expect(text).not.toContain(OLD);
    expect(text).not.toMatch(/ECONNRESET|ECONNREFUSED|terminating connection|57P01|select |delete /i);
    await handle.close().catch(() => undefined);
  }, DELAI);
});
