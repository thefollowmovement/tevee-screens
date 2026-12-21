// Erreurs de la base sans aucune donnée (T84a), pour l'app web.
//
// L'erreur de Drizzle contient la requête et ses valeurs, celle de PostgreSQL
// parfois la ligne refusée, et Next écrit au journal toute erreur qui sort
// d'une page ou d'une route. Elles sont donc remplacées ici, à la source : une
// page n'a rien à faire, et ne peut rien oublier (composants imbriqués,
// `generateMetadata`, `Promise.all`, transactions). Restent la nature de la
// requête, nos tables, l'étiquette sûre et les codes que l'app lit pour décider.
import "server-only";
import { safeErrorLabel } from "@/server/auth/safe-log";
import type { DatabaseHandle } from "./client";
import { errorField } from "./migration-state";

type Run = (...args: unknown[]) => Promise<unknown>;
interface Prepared {
  execute: Run;
  all: Run;
}
type Transaction = (work: (tx: Transactional) => Promise<unknown>, config?: unknown) => Promise<unknown>;
/** Session de Drizzle : toute requête passe par `prepareQuery`, quel que soit le pilote. */
interface Session {
  prepareQuery: (...args: unknown[]) => Prepared;
  transaction: Transaction;
}
interface Transactional {
  _: { session: Session };
  transaction: Transaction;
}

/** Ce que l'app lit : `code` (« 23505 »), `severity` (« FATAL »), et ceux de la cause, à la même place. */
function codesOf(error: unknown, depth = 0): object | undefined {
  if (typeof error !== "object" || error === null || depth >= 5) return undefined;
  const found: Record<string, unknown> = {};
  for (const field of ["code", "severity"]) {
    const value = errorField(error, field);
    if (typeof value === "string" && /^[A-Z0-9_]{1,40}$/.test(value)) found[field] = value;
  }
  const cause = codesOf(errorField(error, "cause"), depth + 1);
  if (cause) found.cause = cause;
  return found;
}

const withoutData = (what: string, error: unknown): Error =>
  Object.assign(new Error(`Requête à la base (${what}) impossible : ${safeErrorLabel(error)}.`), codesOf(error));

/** « select media, jobs » : ce que Drizzle dit de la requête (jamais son texte), sinon « sans détail ». */
function describeQuery(metadata: unknown): string {
  const { type, tables } = (metadata ?? {}) as { type?: string; tables?: string[] };
  return type && tables ? `${type} ${tables.join(", ")}` : "sans détail";
}

function guardSession(session: Session): void {
  const prepareQuery = session.prepareQuery.bind(session);
  session.prepareQuery = (...args) => {
    const prepared = prepareQuery(...args);
    const what = describeQuery(args[5]);
    for (const method of ["execute", "all"] as const) {
      const run = prepared[method].bind(prepared);
      prepared[method] = async (...values) => {
        try {
          return await run(...values);
        } catch (error) {
          throw withoutData(what, error);
        }
      };
    }
    return prepared;
  };
  guardTransaction(session);
}

/** L'erreur levée par `work` passe telle quelle (refus, redirection…) ; celles de `begin` et `commit` sont remplacées. */
function guardTransaction(owner: { transaction: Transaction }): void {
  const transaction = owner.transaction.bind(owner);
  owner.transaction = async (work, config) => {
    let thrown: { error: unknown } | undefined;
    try {
      return await transaction(async (tx) => {
        guardSession(tx._.session);
        guardTransaction(tx);
        try {
          return await work(tx);
        } catch (error) {
          thrown = { error };
          throw error;
        }
      }, config);
    } catch (error) {
      if (thrown !== undefined && thrown.error === error) throw error;
      throw withoutData("transaction", error);
    }
  };
}

/** La même base, dont aucune erreur ne contient de donnée. À appeler une seule fois par base. */
export function hideQueryData<T extends Pick<DatabaseHandle, "db">>(handle: T): T {
  guardSession((handle.db as unknown as Transactional)._.session);
  return handle;
}
