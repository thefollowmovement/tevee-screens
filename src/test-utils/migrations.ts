// Migrations désignées par leur nom dans les tests (T85b) : une nouvelle
// migration ajoutée à la fin ne change pas ce que ces tests vérifient.
import journal from "../../drizzle/meta/_journal.json";

/** Rang (à partir de 0) et date d'une migration, d'après son nom exact dans `drizzle/`. */
export function migrationNommee(nom: string): { rang: number; date: number } {
  const rang = journal.entries.findIndex((entry) => entry.tag === nom);
  if (rang < 0) throw new Error(`Migration ${nom} introuvable dans drizzle/meta/_journal.json.`);
  return { rang, date: journal.entries[rang]!.when };
}

/**
 * 0025 ajoute une colonne : elle échoue quand on la rejoue (« existe déjà »).
 * 0026 ne change qu'une valeur par défaut et se rejoue sans erreur (T84b).
 */
export const MIGRATION_QUI_NE_SE_REJOUE_PAS = migrationNommee("0025_fenetres_de_calme");
