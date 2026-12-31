// T190 : faux programmes et fausses réponses de PostgreSQL pour les tests de
// la sauvegarde et de la restauration (src/server/db/backup), sans PostgreSQL.
// RÉSERVÉ AUX TESTS. Partagé par prevenir.t71.test.ts,
// espaces-messages.t143.test.ts et espaces-messages.t143.qa.test.ts (la même
// quinzaine de lignes y était recopiée) ; chaque fichier garde ses variantes.
import { writeFileSync } from "node:fs";
import { vi } from "vitest";
import type { DatabaseInfo, RunTool } from "@/server/db/backup/common";

/** Le seul média de la base de référence (chemin relatif à STORAGE_DIR). */
export const MEDIA = "media/00000000-0000-4000-8000-000000000001.mp4";

/** Base PostgreSQL 16 à jour, avec un média. */
export const INFO: DatabaseInfo = {
  serverMajor: 16, sizeBytes: 1000, objects: 50, lastMigration: 1_790_000_000_000, migrations: { status: "current" }, mediaFiles: [MEDIA], otherFiles: [],
};

/** La même base, vide (avant une restauration). */
export const VIDE: DatabaseInfo = { ...INFO, objects: 0, lastMigration: null };

/**
 * Faux programmes de PostgreSQL. `--version` : « <commande> (PostgreSQL) 16.4 »
 * (ou `version`) ; sinon la copie de la base est écrite dans `--file=…` s'il y
 * en a un, `pendant` est appelé pendant la vraie commande, puis la commande
 * finit avec `code` (0 par défaut ; `null` : tuée) et `stderr`.
 */
export function fauxPostgres(
  fin: { version?: number; code?: number | null; stderr?: string; pendant?: () => void } = {},
): RunTool {
  return async (command, args) => {
    if (args[0] === "--version") return { code: 0, stdout: `${command} (PostgreSQL) ${fin.version ?? 16}.4\n`, stderr: "" };
    const sortie = args.find((a) => a.startsWith("--file="))?.slice(7);
    if (sortie) writeFileSync(sortie, "copie de la base");
    fin.pendant?.();
    return { code: fin.code === undefined ? 0 : fin.code, stdout: "", stderr: fin.stderr ?? "" };
  };
}

/** Erreur levée par une commande arrêtée (Ctrl+C, SIGTERM). */
export const interrompu = () => Object.assign(new Error("Interrompu."), { name: "AbortError" });

/** Base qui répond `avant` une fois (VIDE par défaut), puis ne répond plus. */
export const baseMuette = (avant: DatabaseInfo = VIDE) =>
  vi.fn(async (): Promise<DatabaseInfo> => Promise.reject(new Error("coupée"))).mockResolvedValueOnce(avant);

/** Base vide avant la restauration, puis `apres`. */
export const baseVideAvant = (apres: DatabaseInfo) => vi.fn(async () => apres).mockResolvedValueOnce(VIDE);
