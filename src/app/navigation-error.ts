// Erreur par laquelle Next annonce une navigation (redirection, page
// introuvable…). Utilisé par le navigateur et par le serveur (T80, T83b).
import { unstable_rethrow } from "next/navigation";

/** Causes suivies au plus (T80) : au-delà, aucune erreur réelle n'en a autant. */
const MAX_CAUSES = 100;

/**
 * La navigation annoncée par cette erreur, elle-même ou une de ses causes ;
 * sinon `undefined`. `unstable_rethrow` relance cette erreur ; mais si les
 * causes forment une boucle sans navigation, il finit par une erreur « pile
 * pleine » : seule compte une erreur de la chaîne, parcourue une fois au plus (T80).
 */
export function navigationIn(error: unknown): unknown {
  try {
    unstable_rethrow(error);
  } catch (thrown) {
    const seen = new Set<unknown>();
    for (let e: unknown = error; e !== undefined && !seen.has(e) && seen.size < MAX_CAUSES; e = e instanceof Error ? e.cause : undefined) {
      if (thrown === e) return e;
      seen.add(e);
    }
  }
  return undefined;
}

export const isNavigation = (error: unknown): boolean => navigationIn(error) !== undefined;
