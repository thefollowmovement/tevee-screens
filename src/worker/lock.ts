// Un seul worker par base PostgreSQL (T14d).
//
// Au démarrage, le worker prend un verrou consultatif de SESSION
// (`pg_try_advisory_lock`) sur une connexion dédiée, ouverte pendant toute sa
// vie (un verrou de session appartient à la connexion qui l'a pris : il ne
// doit pas passer par le pool de la base). Verrou refusé → un autre worker
// tourne déjà : arrêt sans rien lancer. Le verrou est relâché en fermant la
// connexion (arrêt normal), ou par PostgreSQL lui-même si le processus est tué
// (la connexion tombe). PGlite : pas de verrou (une base PGlite n'est ouverte
// que par un seul processus de toute façon), voir docs/decisions.md (T14d).
import postgres from "postgres";

/**
 * Clé fixe du verrou « un seul worker » : 1952806501 = 0x74657665, les octets
 * ASCII de « teve ». Ne pas la changer : deux versions du worker avec des clés
 * différentes pourraient tourner ensemble sur la même base.
 */
export const WORKER_LOCK_KEY = 1_952_806_501;

/** Requête de prise du verrou (paramètre : la clé). */
export const WORKER_LOCK_SQL = "select pg_try_advisory_lock($1::bigint) as locked";

/** Connexion dédiée au verrou (PostgreSQL en production, fausse connexion ou PGlite dans les tests). */
export interface LockConnection {
  query(text: string, params: unknown[]): Promise<Record<string, unknown>[]>;
  /** Ferme la connexion : PostgreSQL relâche alors le verrou de session. */
  close(): Promise<void>;
}

export interface WorkerLock {
  /** Relâche le verrou (ferme la connexion dédiée). Sans erreur, idempotent. */
  release(): Promise<void>;
}

export type WorkerLockResult = { ok: true; lock: WorkerLock } | { ok: false; message: string };

export const LOCK_REFUSED_MESSAGE = "Un autre worker tourne déjà sur cette base\u00a0: arrêt.";

/**
 * Prend le verrou « un seul worker ». Jamais d'exception : en cas de refus ou
 * d'erreur, un message clair en français (sans adresse ni mot de passe).
 */
export async function acquireWorkerLock(open: () => Promise<LockConnection>): Promise<WorkerLockResult> {
  let connection: LockConnection | undefined;
  try {
    connection = await open();
    const rows = await connection.query(WORKER_LOCK_SQL, [WORKER_LOCK_KEY]);
    if (rows[0]?.locked !== true) {
      await closeQuietly(connection);
      return { ok: false, message: LOCK_REFUSED_MESSAGE };
    }
  } catch (error) {
    if (connection) await closeQuietly(connection);
    return {
      ok: false,
      message: `Impossible de vérifier qu'aucun autre worker ne tourne sur cette base (connexion à la base impossible${safeCode(error)})\u00a0: arrêt.`,
    };
  }
  const held = connection;
  let released: Promise<void> | undefined;
  return {
    ok: true,
    lock: {
      release: () => (released ??= closeQuietly(held)),
    },
  };
}

/**
 * Connexion PostgreSQL dédiée au verrou : un client à part (`max: 1`), sa
 * connexion réservée (`reserve()`) et jamais renouvelée (`max_lifetime` et
 * `idle_timeout` désactivés). `onLost` est appelé si la connexion tombe alors
 * qu'on ne l'a pas fermée (redémarrage de PostgreSQL, réseau) : le verrou est
 * alors perdu.
 */
export async function openPostgresLockConnection(url: string, onLost?: () => void): Promise<LockConnection> {
  let closing = false;
  const client = postgres(url, {
    max: 1,
    max_lifetime: null,
    idle_timeout: null,
    connect_timeout: 10,
    onnotice: () => {},
    onclose: () => {
      if (!closing) onLost?.();
    },
  });
  const close = async () => {
    closing = true;
    // Rien d'autre ne passe par cette connexion : fermeture immédiate.
    await client.end({ timeout: 0 });
  };
  try {
    const reserved = await client.reserve();
    return {
      query: async (text, params) => [...(await reserved.unsafe(text, params as never[]))],
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}

async function closeQuietly(connection: LockConnection): Promise<void> {
  try {
    await connection.close();
  } catch {
    // Connexion déjà tombée : le verrou est relâché de toute façon.
  }
}

/** Code d'erreur court (ex. ECONNREFUSED, 28P01) : jamais le message, qui peut citer l'hôte ou l'utilisateur. */
function safeCode(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? `, code ${code}` : "";
}
