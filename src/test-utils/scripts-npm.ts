// T104 : lancer un script npm `node … --import tsx <fichier>` tel qu'écrit dans
// package.json, depuis un autre dossier que la racine (pour lui donner son
// propre `.env.local`).
//
// Seules adaptations, faites ici et nulle part ailleurs :
// - `--import tsx` : Node cherche `tsx` depuis le dossier courant ; hors de la
//   racine, on lui donne le même fichier par son adresse complète
//   (`node_modules/tsx`, point d'entrée `exports["."]`) ;
// - le fichier lancé (`scripts/…` ou `src/…`) est pris à la racine ;
// - `TSX_TSCONFIG_PATH` : le tsconfig.json de la racine (alias `@/…`), que tsx
//   cherche lui aussi depuis le dossier courant.
// Toutes les autres options passent telles quelles (`--conditions`,
// `--env-file-if-exists=.env.local`, lu dans le dossier courant).
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect } from "vitest";

export const RACINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** Début exact des scripts `worker`, `backup` et `restore` (T104). */
export const DEBUT_NODE_IMPORT_TSX = "node --conditions=react-server --env-file-if-exists=.env.local --import tsx ";

export function scriptNpm(nom: string): string {
  const { scripts } = JSON.parse(readFileSync(path.join(RACINE, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const commande = scripts[nom];
  expect(commande, `script ${nom} absent de package.json`).toBeTruthy();
  return commande!;
}

/**
 * Programme, arguments et variables pour lancer le script `nom` depuis un
 * autre dossier. Vérifie d'abord que le script est bien `node … --import tsx
 * <un seul fichier>`.
 */
export function commandeNodeImportTsx(nom: "worker" | "backup" | "restore"): { programme: string; args: string[]; env: Record<string, string> } {
  const commande = scriptNpm(nom);
  expect(commande.startsWith(DEBUT_NODE_IMPORT_TSX), commande).toBe(true);
  const [programme, ...options] = commande.split(" ");
  expect(programme).toBe("node");
  const fichier = options.at(-1)!;
  expect(fichier).toMatch(/^(scripts|src)\/[\w/-]+\.ts$/);
  const dossierTsx = path.join(RACINE, "node_modules/tsx");
  const entree = (JSON.parse(readFileSync(path.join(dossierTsx, "package.json"), "utf8")) as { exports: Record<string, string> }).exports["."]!;
  const chargeur = pathToFileURL(path.join(dossierTsx, entree)).href;
  const args = options.map((o, i) => (o === "tsx" && options[i - 1] === "--import" ? chargeur : o === fichier && i === options.length - 1 ? path.join(RACINE, o) : o));
  return { programme: process.execPath, args, env: { TSX_TSCONFIG_PATH: path.join(RACINE, "tsconfig.json") } };
}
