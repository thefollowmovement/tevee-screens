// Ressources uniques du processus serveur (base, limiteur de connexion),
// rangées sur `globalThis` sous une clé `Symbol.for("tevee.<nom>")`.
//
// ⚠ Réservé à `src/server/db/` et `src/server/auth/` (et aux tests) : la base
// brute est rangée ici. Une règle ESLint interdit d'importer ce module et
// d'écrire `Symbol.for("tevee.…")` ailleurs (voir eslint.config.mjs).
//
// Pourquoi pas une simple variable de module : Next compile les pages, les
// actions serveur et les routes (`route.ts`) dans des paquets séparés. Chaque
// paquet a alors SA copie du module, donc sa propre variable. Avec PGlite, une
// 2e copie ouvrait une 2e base sur le même dossier, avec une photo périmée des
// données : la route de l'image ne trouvait pas la session et effaçait le
// cookie (déconnexion). `globalThis` est commun à tout le processus ; il
// survit aussi au rechargement à chaud de `next dev`.
//
// ATTENTION : n'y ranger que des objets dont aucun code ne teste les erreurs
// ou le type avec `instanceof` (base de données, compteurs du limiteur de
// connexion). Un service partagé lèverait les classes d'erreur du paquet qui
// l'a créé, et `error instanceof NotFoundError` serait faux dans les autres
// paquets (vérifié : la route de l'image renvoyait 500 au lieu de 404).
import "server-only";

export function processSingleton<T>(name: string, create: () => T): T {
  const key = Symbol.for(`tevee.${name}`);
  const store = globalThis as unknown as Record<symbol, T | undefined>;
  let value = store[key];
  if (value === undefined) {
    value = create();
    store[key] = value;
  }
  return value;
}
