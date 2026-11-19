// Point d'entrée « sûr » de la base : uniquement le schéma et les types.
// Le client Drizzle brut (sans garde d'isolation) n'est PAS exporté ici : pour
// lire ou écrire des données, passer par la garde `@/server/auth`. Seuls le
// worker, les scripts et la garde elle-même utilisent `./unsafe-system`.
import "server-only";

export type { Database, DatabaseHandle, DatabaseTarget } from "./client";
export * as schema from "./schema";
