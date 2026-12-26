// Réservé aux scripts (db:seed, db:migrate, create-admin) : jamais importé par l'app.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { checkDatabaseUrl, pgliteDiskPath } from "./database-url";

/**
 * Crée le dossier parent d'une base PGlite sur disque (ex. `.pglite/` pour
 * `pglite:./.pglite/dev`). T14zf : `pglite:file://./x` → dossier parent de
 * `./x`, comme PGlite (qui retire `file://`), pas un dossier « file: ».
 * T96a : l'adresse n'est vérifiée qu'une fois (`checkDatabaseUrl`, mêmes refus
 * et mêmes messages que `resolveDatabaseTarget`, qui l'appelle aussi).
 */
export function ensurePgliteParentDir(url: string | undefined): void {
  const value = checkDatabaseUrl(url);
  if (!value.startsWith("pglite:")) return;
  const diskPath = pgliteDiskPath(value);
  if (diskPath) mkdirSync(path.dirname(path.resolve(diskPath)), { recursive: true });
}
