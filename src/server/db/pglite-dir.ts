// Réservé aux scripts (db:seed, db:migrate, create-admin) : jamais importé par l'app.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { resolveDatabaseTarget } from "./client";

/** Crée le dossier parent d'une base PGlite sur disque (ex. `.pglite/` pour `pglite:./.pglite/dev`). */
export function ensurePgliteParentDir(url: string | undefined): void {
  const target = resolveDatabaseTarget(url);
  if (target.kind === "pglite" && target.dataDir) {
    mkdirSync(path.dirname(path.resolve(target.dataDir)), { recursive: true });
  }
}
