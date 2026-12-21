// T79b — course de connexion de T78 sur un VRAI PostgreSQL, et la panne qui
// peut la couper : la connexion attend la fin d'un changement de mot de passe
// (relecture sous verrou) quand sa liaison avec la base est coupée. Elle doit
// répondre « réessayez dans un instant », sans laisser de session. Se passe si
// PostgreSQL n'est pas installé (comme `backup-reel.t64`). On attend des états
// de la base (verrou posé), jamais une durée.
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
import { createAuthService, LOGIN_ERROR, type AuthService } from "./session";

const OLD = "ancien-mot-de-passe-2026";
const NEW = "Nouveau-mot-de-passe-2026";
const BASE = "connexion_t79b";
const DELAI = 120_000;

describe.skipIf(!POSTGRES_BIN)("T79b — vrai PostgreSQL : connexion coupée pendant la relecture du mot de passe", () => {
  let pg: PostgresReel;
  let handle: DatabaseHandle;
  let auth: Auth;
  let service: AuthService;
  let userId: string;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-79");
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
    await handle?.close();
    await pg?.arreter();
  }, 60_000);
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    service = createAuthService({ db: handle.db, auth });
    await storePasswordHash(handle.db, userId, await hashPassword(auth, OLD));
  });
  /** Changement encore ouvert si un test s'arrête en route : abandonné, sinon il bloquerait les suivants. */
  let unfinished: ((how: "commit" | "rollback") => Promise<void>) | undefined;
  afterEach(async () => {
    vi.restoreAllMocks();
    await unfinished?.("rollback");
    unfinished = undefined;
  });

  const login = (password: string, ip = "203.0.113.80") => service.signIn({ email: EMAILS.a, password, ip });
  const open = () => handle.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, userId));

  /** Changement de mot de passe commencé (empreinte écrite, sessions fermées), pas encore enregistré. */
  async function startChange() {
    const hash = await hashPassword(auth, NEW);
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
  /** Processus de la base arrêtés sur un verrou (la connexion qui attend). */
  async function waiting(): Promise<number[]> {
    const rows = (await handle.db.execute<{ pid: number }>(
      sql`select pid from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    )) as unknown as { pid: number }[];
    return rows.map((r) => r.pid);
  }

  it("liaison coupée pendant l'attente : « réessayez dans un instant », aucune session ; ensuite tout marche", async () => {
    const end = await startChange();
    let answered = false;
    const answer = login(OLD).finally(() => (answered = true));
    let pids: number[] = [];
    while (pids.length === 0) {
      pids = await waiting();
      if (answered) throw new Error("la connexion n'a pas attendu le changement");
    }
    // La session existe déjà : la connexion attend la fin du changement pour la garder ou non.
    expect(await open()).toHaveLength(1);
    await pg.admin(`select pg_terminate_backend(${pids.map(Number).join(", ")})`);
    expect(await answer).toEqual({ ok: false, reason: "unavailable", message: fr["error.login.unavailable"] });
    expect(await open()).toHaveLength(0);
    await end("rollback");
    // Le changement abandonné, l'ancien mot de passe vaut toujours.
    expect(await login(OLD, "203.0.113.81")).toMatchObject({ ok: true, userId });
  }, DELAI);

  it("témoin, même course sans coupure : changement enregistré → refus ordinaire, aucune session", async () => {
    const end = await startChange();
    let answered = false;
    const answer = login(OLD, "203.0.113.82").finally(() => (answered = true));
    // Réponse arrivée sans attendre le changement : échec tout de suite (T80), pas 120 s d'attente.
    while ((await waiting()).length === 0) {
      if (answered) throw new Error("la connexion n'a pas attendu le changement");
    }
    await end("commit");
    expect(await answer).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    expect(await open()).toHaveLength(0);
    expect(await login(NEW, "203.0.113.83")).toMatchObject({ ok: true, userId });
  }, DELAI);
});
