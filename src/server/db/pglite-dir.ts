// Réservé aux scripts (db:seed, db:migrate, create-admin) : jamais importé par l'app.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { resolveDatabaseTarget } from "./client";
import { checkDatabaseUrl, pgliteDiskPath } from "./database-url";

/**
 * Crée le dossier parent d'une base PGlite sur disque (ex. `.pglite/` pour
 * `pglite:./.pglite/dev`). T14zf : `pglite:file://./x` → dossier parent de
 * `./x`, comme PGlite (qui retire `file://`), pas un dossier « file: ».
 */
export function ensurePgliteParentDir(url: string | undefined): void {
  const target = resolveDatabaseTarget(url);
  if (target.kind !== "pglite" || !target.dataDir) return;
  const diskPath = pgliteDiskPath(checkDatabaseUrl(url));
  if (diskPath) mkdirSync(path.dirname(path.resolve(diskPath)), { recursive: true });
}
