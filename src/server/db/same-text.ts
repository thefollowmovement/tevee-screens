// Comparer en SQL un texte en base à un texte calculé, à la sorte d'espace
// près (T142). Même règle que `normalizeSpaces` (`src/i18n/spaces.ts`) :
// l'espace insécable (U+00A0) et l'espace fine insécable (U+202F) valent une
// espace ordinaire, PARTOUT dans le texte. Un ancien texte qui mêle les sortes
// d'espace (insécable avant un « : », ordinaire avant un autre) est donc
// reconnu, ce que les trois écritures de `spaceSpellings` ne couvrent pas.
//
// `translate` remplace un caractère par un caractère (même longueur), comme
// `normalizeSpaces`. Les caractères passent en paramètres de requête : rien
// d'invisible dans le source, et même comportement sous PostgreSQL et PGlite.
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { normalizeSpaces } from "@/i18n/spaces";

/** Espaces à rendre ordinaires, et leur remplaçant (une espace par caractère). */
const NON_BREAKING = "\u00a0\u202f";
const ORDINARY = " ".repeat(NON_BREAKING.length);

/** Condition SQL : le texte de `column` diffère de `text`, à la sorte d'espace près. */
export function differsFromText(column: SQLWrapper, text: string): SQL {
  return sql`translate(${column}, ${NON_BREAKING}::text, ${ORDINARY}::text) <> ${normalizeSpaces(text)}::text`;
}
