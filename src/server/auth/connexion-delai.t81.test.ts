// T81 — la connexion ne doit pas attendre sans fin une base qui ne répond plus.
// Vrai PostgreSQL (le délai est dans le pilote), se passe s'il n'est pas
// installé. Délai d'une seconde au lieu de 15. Pannes réelles : une table
// verrouillée par quelqu'un d'autre, puis un réseau muet (un relais qui
// n'achemine plus rien). Sans délai, ces tests attendraient jusqu'à DELAI.
import net from "node:net";
import { eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fr } from "@/i18n/fr";
import { clients, sessions, users } from "@/server/db/schema";
import { createDatabase, getSystemDatabase, WEB_QUERY_TIMEOUT_SECONDS, type DatabaseHandle } from "@/server/db/unsafe-system";
import { demarrerPostgres, POSTGRES_BIN, type PostgresReel } from "@/test-utils/postgres-reel";
import { EMAILS } from "./auth-test-helpers";
import { createAuth } from "./better-auth";
import { LOGIN_LIMITS } from "./login-rate-limit";
import { storePasswordHash } from "./password-storage";
import { hashPassword } from "./passwords";
import { createAuthService, type AuthService } from "./session";

const PASSWORD = "mot-de-passe-t81-solide";
const BASE = "connexion_t81";
const DELAI = 60_000;
const UNAVAILABLE = { ok: false, reason: "unavailable", message: fr["error.login.unavailable"] };

describe.skipIf(!POSTGRES_BIN)("T81 — vrai PostgreSQL : base qui ne répond plus pendant une connexion", () => {
  let pg: PostgresReel;
  /** Accès direct, sans délai : prépare et vérifie. */
  let direct: DatabaseHandle;
  let handle: DatabaseHandle;
  let service: AuthService;
  let userId: string;
  let release: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    pg = await demarrerPostgres("Mdp-Factice-81");
    await pg.creerBase(BASE);
    direct = createDatabase(pg.url(BASE));
    await direct.migrate();
    const [client] = await direct.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [user] = await direct.db
      .insert(users)
      .values({ email: EMAILS.a, name: "Gérant A", role: "client", clientId: client!.id })
      .returning();
    userId = user!.id;
    await storePasswordHash(direct.db, userId, await hashPassword(createAuth(direct.db, { baseURL: "http://localhost:3000" }), PASSWORD));
  }, 120_000);
  afterAll(async () => {
    await direct?.close();
    await pg?.arreter();
  }, 60_000);

  function serviceOn(url: string) {
    handle = createDatabase(url, { queryTimeoutSeconds: 1 });
    service = createAuthService({ db: handle.db, auth: createAuth(handle.db, { baseURL: "http://localhost:3000" }) });
  }
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await direct.db.delete(sessions);
    serviceOn(pg.url(BASE));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await release?.();
    release = undefined;
    await handle.close();
  });

  const login = (ip = "203.0.113.81") => service.signIn({ email: EMAILS.a, password: PASSWORD, ip });
  const open = () => direct.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, userId));

  /** Quelqu'un d'autre garde un verrou jusqu'à `release`. */
  async function hold(statement: string) {
    const other = postgres(pg.url(BASE), { max: 1 });
    await other.unsafe(`begin; ${statement}`);
    release = async () => {
      release = undefined;
      await other.unsafe("rollback");
      await other.end();
    };
  }

  it("avant la vérification du mot de passe : « réessayez », chaque essai compté, puis tout remarche", async () => {
    await hold("lock table users in access exclusive mode");
    for (let i = 0; i < LOGIN_LIMITS.perEmailAndIp; i++) expect(await login()).toEqual(UNAVAILABLE);
    expect(await login()).toMatchObject({ ok: false, reason: "rate_limited" });
    await release!();
    expect(await login()).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(await login("203.0.113.82")).toMatchObject({ ok: true, userId });
    expect(await open()).toHaveLength(1);
  }, DELAI);

  it("création de la session bloquée : connexion refusée, la session n'apparaît pas plus tard", async () => {
    await hold("lock table sessions in exclusive mode");
    expect((await login()).ok).toBe(false);
    await release!();
    // La requête a été annulée dans la base, pas seulement oubliée : plus rien n'attend.
    const waiting = await direct.db.execute(
      sql`select pid from pg_stat_activity where datname = current_database() and query ilike '%insert into "sessions"%' and state = 'active' and pid <> pg_backend_pid()`,
    );
    expect([...(waiting as unknown as unknown[])]).toEqual([]);
    expect(await open()).toEqual([]);
  }, DELAI);

  it("relecture du mot de passe bloquée (changement jamais terminé) : « réessayez », la session créée est supprimée", async () => {
    await hold("select 1 from accounts for update");
    expect(await login()).toEqual(UNAVAILABLE);
    expect(await open()).toEqual([]);
  }, DELAI);

  it("réseau muet juste après l'envoi de la session : réponse quand même, jeton donné à personne, puis tout remarche", async () => {
    const relay = await startRelay(pg.port, 'insert into "sessions"');
    try {
      await handle.close();
      serviceOn(pg.url(BASE).replace(`:${pg.port}/`, `:${relay.port}/`));
      const result = await login();
      expect(relay.frozen()).toBe(true);
      expect(result.ok).toBe(false);
      expect(result).not.toHaveProperty("headers");
      // La base a pu créer la ligne (sa réponse s'est perdue) : le jeton n'est écrit nulle part.
      const left = await open();
      expect(left).toHaveLength(1);
      const text = JSON.stringify([result, vi.mocked(console.error).mock.calls.map((args) => args.map(String))]);
      expect(text).not.toContain(left[0]!.token);
      relay.thaw();
      expect(await login()).toMatchObject({ ok: true, userId });
    } finally {
      await handle.close();
      await relay.stop();
    }
  }, DELAI);
});

/** Relais TCP devant PostgreSQL. Une fois la requête `trigger` arrivée à la base, plus rien ne passe. */
async function startRelay(target: number, trigger: string) {
  let frozen = false;
  let step: "text" | "values" | "done" = "text";
  const sockets = new Set<net.Socket>();
  const server = net.createServer((near) => {
    const far = net.connect(target, "127.0.0.1");
    let dead = frozen;
    for (const socket of [near, far]) {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        sockets.delete(socket);
        near.destroy();
        far.destroy();
      });
    }
    near.on("data", (data) => {
      if (dead || frozen) return void (dead = true);
      far.write(data);
      // Le pilote envoie d'abord le texte de la requête, puis ses valeurs : on coupe après les valeurs.
      if (step === "values") {
        step = "done";
        frozen = true;
        dead = true;
      } else if (step === "text" && data.includes(trigger)) step = "values";
    });
    far.on("data", (data) => {
      if (dead || frozen) return void (dead = true);
      near.write(data);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    frozen: () => frozen,
    thaw: () => void (frozen = false),
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("T81 — délai de la base partagée", () => {
  const KEY = Symbol.for("tevee.systemDb");
  const store = globalThis as unknown as Record<symbol, unknown>;
  afterEach(() => {
    vi.unstubAllEnvs();
    delete store[KEY];
  });

  it.each([
    ["app web", undefined, WEB_QUERY_TIMEOUT_SECONDS],
    ["worker", { backgroundProgram: true }, 0],
  ])("%s", (_who, asked, expected) => {
    // Aucune connexion n'est ouverte tant qu'aucune requête n'est envoyée.
    vi.stubEnv("DATABASE_URL", "postgres://utilisateur:factice@127.0.0.1:1/base");
    delete store[KEY];
    const { db } = getSystemDatabase(asked);
    expect((db as unknown as { $client: { options: { query_timeout: number } } }).$client.options.query_timeout).toBe(expected);
  });
});
