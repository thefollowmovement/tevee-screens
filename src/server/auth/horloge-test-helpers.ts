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
//
// T83a : PGlite ne connaît l'heure qu'à la milliseconde (`Date.now()`), alors
// que le vrai PostgreSQL la donne à la microseconde. Deux tâches créées l'une
// après l'autre dans la même milliseconde avaient donc la même date, et leur
// ordre dépendait de leur identifiant, tiré au sort : tests rouges au hasard.
// Chaque nouvelle requête reçue dans la même milliseconde avance ici d'une
// microseconde, comme en production.
//
// T84b : ici, et non dans src/test-utils/, car `createAuthFixture` s'en sert
// aussi, et le lint lui interdit ce dossier (il sert aux tests de src/app).
import "server-only";
import type { PGlite } from "@electric-sql/pglite";
import type { Database } from "@/server/db";

type Executer = PGlite["execProtocolRawSync"];
/** Appel d'origine au moteur, par base : une base réglée une deuxième fois ne garde que le dernier réglage (T84b). */
const origines = new WeakMap<PGlite, Executer>();

/** Messages du protocole de PostgreSQL qui commencent une requête : « Parse » et « Query ». */
const DEBUT_DE_REQUETE = [0x50, 0x51];
/** Au-delà (horloge figée par un test), la dernière microseconde est gardée. */
const DERNIERE_MICROSECONDE = 999;

/**
 * `now()` de la base = heure rendue par `maintenant`. PGlite lit l'heure par
 * `Date.now()`, pendant l'appel (synchrone) au moteur : `Date.now` n'est
 * remplacé que le temps de cet appel, jamais pour le code testé.
 */
export function reglerHorlogeBase(db: Database, maintenant: () => number): void {
  const { $client: client } = db as unknown as { $client: PGlite };
  const executer = origines.get(client) ?? client.execProtocolRawSync.bind(client);
  origines.set(client, executer);
  let milliseconde = Number.NaN;
  let microseconde = 0;
  client.execProtocolRawSync = (message) => {
    // Lue avant le remplacement : `maintenant` se sert en général de `Date.now`.
    const lue = Math.floor(maintenant());
    if (lue !== milliseconde) {
      milliseconde = lue;
      microseconde = 0;
    } else if (DEBUT_DE_REQUETE.includes(message?.[0] ?? 0)) {
      microseconde = Math.min(microseconde + 1, DERNIERE_MICROSECONDE);
    }
    // Une demi-microseconde de plus : la base tronque, l'arrondi du nombre ne doit pas en perdre une.
    const instant = microseconde === 0 ? lue : lue + (microseconde + 0.5) / 1000;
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
