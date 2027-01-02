// Vitest, une fois par lancement (T34) : base PGlite migrée puis archivée.
// Créer une base PGlite coûte ~2 s (initdb) ; repartir de cette archive ~0,4 s.
// Le chemin de l'archive est transmis aux fichiers de test par `provide` ;
// `pglite-instantane.setup.ts` le range dans la variable lue par
// `createDatabase` (src/server/db/client.ts). Dossier supprimé à la fin.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import type { TestProject } from "vitest/node";
import { MIGRATIONS_FOLDER } from "../server/db/client";

declare module "vitest" {
  export interface ProvidedContext {
    instantanePglite: string;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const dir = await mkdtemp(path.join(tmpdir(), "tevee-instantane-pglite-"));
  const file = path.join(dir, "base-migree.tar");
  const client = new PGlite();
  try {
    await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER });
    // Sans CHECKPOINT, PostgreSQL rejoue son journal au chargement de l'archive
    // et les séquences repartent en avance (32 valeurs) : bases différentes
    // d'une base vierge migrée.
    await client.exec("CHECKPOINT");
    const archive = await client.dumpDataDir("none");
    await writeFile(file, new Uint8Array(await archive.arrayBuffer()));
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw new Error("Instantané PGlite des tests : création impossible.", { cause: error });
  } finally {
    await client.close();
  }
  project.provide("instantanePglite", file);
  return async () => {
    await rm(dir, { recursive: true, force: true });
  };
}
