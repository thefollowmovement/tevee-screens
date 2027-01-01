// Erreur neutre à la place d'une erreur de la base (T67, T157, T205) : à
// part de password-storage.ts, car elle sert aussi aux invitations.
import "server-only";

/**
 * Nom de la contrainte violée d'un maillon d'erreur (T205) : `constraint`
 * (PGlite), sinon `constraint_name` (postgres.js, le pilote de la
 * production). Seulement un texte, sinon `undefined` (aussi pour `null`, un
 * non-objet ou une propriété qui lève).
 */
export function constraintOf(e: unknown): string | undefined {
  if ((typeof e !== "object" && typeof e !== "function") || e === null) return undefined;
  const read = (field: "constraint" | "constraint_name"): unknown => {
    try {
      return (e as Record<string, unknown>)[field];
    } catch {
      return undefined; // propriété piégée : comme absente
    }
  };
  const constraint = read("constraint");
  if (typeof constraint === "string") return constraint;
  const constraintName = read("constraint_name");
  return typeof constraintName === "string" ? constraintName : undefined;
}

/**
 * Écriture qui peut envoyer un secret à la base (T67 : empreinte du mot de
 * passe). L'erreur de Drizzle contient les valeurs envoyées, et celle de
 * PostgreSQL parfois la ligne refusée : elle est remplacée par une erreur
 * neutre, qui ne garde que le code, pour que le secret n'arrive jamais dans
 * un journal technique.
 * T157 : sert aussi à l'invitation (empreinte du jeton, lien chiffré), avec
 * son propre `message` et `keepConstraint` : le nom de la contrainte violée
 * (jamais une valeur) est gardé, pour que `isUniqueViolation(error, nom)` ne
 * prenne pas un doublon d'invitation pour une adresse déjà prise.
 * T205 : la contrainte est lue au maillon où se trouve le code (5 niveaux de
 * `cause` au plus), sous `constraint` ou `constraint_name`, et toujours
 * gardée sous le nom `constraint`.
 */
export async function hidingDbError<T>(
  write: () => PromiseLike<T>,
  options: { message?: string; keepConstraint?: boolean } = {},
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    let code: unknown;
    let constraint: string | undefined;
    for (let e: unknown = error, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
      code = (e as { code?: unknown }).code;
      if (code !== undefined) {
        constraint = constraintOf(e);
        break;
      }
    }
    throw Object.assign(
      new Error(options.message ?? "Enregistrement du mot de passe impossible\u00a0: erreur de la base de données."),
      typeof code === "string" ? { code } : {},
      options.keepConstraint && typeof code === "string" && constraint !== undefined ? { constraint } : {},
    );
  }
}
