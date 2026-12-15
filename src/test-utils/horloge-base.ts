// T38 : horloge d'une base PGlite de test, choisie par le test.
//
// `created_at`, et `updated_at` à l'insertion, viennent de `now()` dans la base,
// donc de la vraie date ; un test qui simule une autre heure (« on est le 10 décembre »)
// avait ainsi deux horloges, et devenait rouge quand la vraie date dépassait la
// date simulée.
//
// Seul `now()` en base est réglé ici. Les dates posées par l'application avec
// `new Date()` (`updated_at` après une modification, `deletingAt`…) restent à la
// vraie date : un test qui en dépend les écrit explicitement ou fige `Date`.
import type { PGlite } from "@electric-sql/pglite";
import type { Database } from "@/server/db";

/**
 * `now()` de la base = heure rendue par `maintenant`. PGlite lit l'heure par
 * `Date.now()`, pendant l'appel (synchrone) au moteur : `Date.now` n'est
 * remplacé que le temps de cet appel, jamais pour le code testé.
 */
export function reglerHorlogeBase(db: Database, maintenant: () => number): void {
  const { $client: client } = db as unknown as { $client: PGlite };
  const executer = client.execProtocolRawSync.bind(client);
  client.execProtocolRawSync = (message) => {
    // Lue avant le remplacement : `maintenant` se sert en général de `Date.now`.
    const instant = maintenant();
    const DateDuTest = Date;
    const { now } = DateDuTest;
    DateDuTest.now = () => instant;
    try {
      return executer(message);
    } finally {
      DateDuTest.now = now;
    }
  };
}
