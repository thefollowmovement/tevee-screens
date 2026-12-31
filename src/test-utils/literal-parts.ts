// T192 : balayage commun des tests d'espaces de T102 (T102a à T102d3, tests
// seulement). Une seule version : les sept tests l'importent (avant T192,
// chacun en avait sa copie ; celles de T102d1 à T102d3 sautaient en plus les
// expressions régulières, c'est cette version qui est gardée : elle donne le
// même résultat que l'autre sur tous les fichiers balayés par T102a à T102c2).
// Testée par src/worker/espaces-taches.t145.qa.test.ts et
// src/test-utils/literal-parts.t192.test.ts.

/**
 * Morceaux de texte (hors `${…}`) des chaînes du source, commentaires et
 * expressions régulières exclus. `file` ne sert qu'au message d'erreur.
 *
 * Expression régulière : un « / » est pris pour le début d'une expression
 * quand le dernier signe avant lui (espaces sautées, 40 caractères au plus)
 * est l'un de `( , = : [ ! & | ? { } ;`, ou le début du source ; elle est
 * sautée jusqu'au « / » qui la ferme (hors `[…]`) ou jusqu'à la fin de la ligne.
 *
 * Limites connues (figées par src/test-utils/literal-parts.t192.test.ts). À
 * l'écriture de T192, aucun fichier balayé n'en souffre : ses deux expressions
 * régulières écrites après `return` (src/server/db/compatibility.ts,
 * src/server/media/tools.ts) n'ont ni `//` ni guillemet, et aucune division
 * n'est prise pour une expression.
 * - une expression régulière qui ne suit pas l'un de ces signes (après `)`,
 *   `]`, un nom ou un mot comme `return`) est lue comme du code : un `//`
 *   dedans (`return /a\//`) est pris pour un commentaire (le reste de la ligne
 *   est ignoré), un guillemet dedans ouvre une chaîne ;
 * - une division juste après l'un de ces signes (`{a}/{b}` dans du JSX) est
 *   prise pour une expression régulière : le reste de la ligne jusqu'au « / »
 *   suivant est sauté.
 *
 * Une chaîne, un gabarit ou un `${…}` encore ouverts en fin de source font
 * échouer clairement le balayage : `chaîne non fermée dans <file> (position N)`.
 * C'est la vraie protection contre une boucle sans fin : chaque boucle avance
 * d'au moins un caractère et s'arrête en fin de source. Le délai de 1 s des
 * tests « chaîne non fermée » ne protégerait de rien : une boucle sans fin
 * synchrone ne rend jamais la main, Vitest ne pourrait pas l'interrompre.
 */
export function literalParts(source: string, file = "source"): string[] {
  const parts: string[] = [];
  const unclosed = (at: number): never => {
    throw new Error(`chaîne non fermée dans ${file} (position ${at})`);
  };
  const scan = (start: number, inExpression: boolean): number => {
    let i = start;
    let depth = 0;
    while (i < source.length) {
      if (source.startsWith("//", i)) {
        const end = source.indexOf("\n", i);
        i = end < 0 ? source.length : end;
        continue;
      }
      if (source.startsWith("/*", i)) {
        const end = source.indexOf("*/", i);
        i = end < 0 ? source.length : end + 2;
        continue;
      }
      const c = source[i]!;
      // Expression régulière : « / » après un signe qui ne peut pas finir une valeur.
      if (c === "/" && /(^|[(,=:[!&|?{};])\s*$/.test(source.slice(Math.max(0, i - 40), i))) {
        let j = i + 1;
        let inClass = false;
        while (j < source.length && source[j] !== "\n") {
          if (source[j] === "\\") {
            j += 2;
            continue;
          }
          if (source[j] === "[") inClass = true;
          else if (source[j] === "]") inClass = false;
          else if (source[j] === "/" && !inClass) break;
          j += 1;
        }
        i = j + 1;
        continue;
      }
      if (inExpression && c === "{") depth += 1;
      if (inExpression && c === "}") {
        if (depth === 0) return i + 1;
        depth -= 1;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
        if (j >= source.length) unclosed(i);
        parts.push(source.slice(i + 1, j));
        i = j + 1;
        continue;
      }
      if (c === "`") {
        let j = i + 1;
        let from = j;
        for (;;) {
          if (j >= source.length) unclosed(i);
          if (source[j] === "\\") {
            j += 2;
          } else if (source.startsWith("${", j)) {
            parts.push(source.slice(from, j));
            j = scan(j + 2, true);
            from = j;
          } else if (source[j] === "`") {
            parts.push(source.slice(from, j));
            break;
          } else {
            j += 1;
          }
        }
        i = j + 1;
        continue;
      }
      i += 1;
    }
    if (inExpression) unclosed(start);
    return i;
  };
  scan(0, false);
  return parts;
}
