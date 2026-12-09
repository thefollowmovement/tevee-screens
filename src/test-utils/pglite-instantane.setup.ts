// Chaque fichier de test (T34) : rend l'archive PGlite migrée du lancement
// (voir pglite-instantane.global-setup.ts) visible de `createDatabase`.
// Le nom doit rester égal à `PGLITE_TEST_SNAPSHOT_ENV` (src/server/db/client.ts) :
// vérifié par src/server/db/pglite-instantane.t34.test.ts.
import { inject } from "vitest";

const instantane: string | undefined = inject("instantanePglite");
if (!instantane) {
  throw new Error("Instantané PGlite des tests absent : globalSetup non lancé.");
}
process.env.TEVEE_TESTS_INSTANTANE_PGLITE = instantane;
