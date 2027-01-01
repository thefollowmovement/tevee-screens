// T204 : reconnaissance des processus Node et du worker, pour les tests qui
// lancent vraiment `npm run worker` (`src/worker/script-npm.t104.test.ts`).
// Fonctions pures : elles reçoivent ce que le test a lu dans /proc (exécutable,
// ligne de commande) et le chemin réel du Node qui fait tourner Vitest, et ne
// lisent rien elles-mêmes ; elles sont testées sur des lignes de commande
// fabriquées (`processus.t204.test.ts`).
import path from "node:path";

const NOMS_DE_NODE = new Set(["node", "nodejs"]);

/**
 * Un processus est compté comme Node (T156) si l'un de ces trois indices est
 * vrai : son exécutable est celui de ce Node (`nodeDeVitest`, chemin réel de
 * `process.execPath`), ou le nom de base de son exécutable est `node` /
 * `nodejs` (quel que soit son dossier : Node de nvm, de /usr/bin, d'un autre
 * PATH), ou le nom de base du programme de sa ligne de commande (argv[0]) est
 * `node` / `nodejs`.
 * Pourquoi « ou » : chaque indice seul peut manquer un Node (le `npm` du PATH
 * peut tourner sur un autre Node que Vitest ; un Node peut changer sa ligne de
 * commande avec `process.title` ; un Node copié sous un autre nom garde
 * argv[0] = `node` s'il est lancé par ce nom). Compter un processus de trop ne
 * peut que faire échouer le test, jamais le faire passer à tort.
 * Limite connue : une copie de Node renommée et lancée sous son propre nom
 * (exécutable et argv[0] ni `node` ni `nodejs`, et pas le Node de Vitest) n'est
 * pas comptée ; elle ne l'était pas non plus avant T156 (pas de recul).
 * Ne comptent pas : les petits outils que le worker lance parfois (ffprobe,
 * pg_dump --version, service esbuild de tsx…), dont ni l'exécutable ni argv[0]
 * ne s'appellent `node` ; `sh` lancé par npm non plus.
 *
 * @param exe exécutable du processus (chemin réel), `null` s'il est illisible
 * @param ligne ligne de commande (argv[0] compris), vide si illisible
 * @param nodeDeVitest chemin réel de l'exécutable du Node de Vitest
 */
export function estNode(exe: string | null, ligne: readonly string[], nodeDeVitest: string): boolean {
  if (exe !== null && (exe === nodeDeVitest || NOMS_DE_NODE.has(path.basename(exe)))) return true;
  const programme = ligne[0];
  return programme !== undefined && NOMS_DE_NODE.has(path.basename(programme));
}

/**
 * Le worker, reconnu par sa ligne de commande : un processus Node (`estNode`)
 * dont les arguments contiennent `--import` suivi de `tsx`, puis plus loin
 * `src/worker/index.ts` (le chemin donné par le script). L'ancien relais `tsx`
 * (`…/tsx/dist/cli.mjs src/worker/index.ts`) et son enfant
 * (`--import file://…/loader.mjs`) ne sont pas reconnus.
 * Mêmes paramètres que `estNode`.
 */
export function estLeWorker(exe: string | null, ligne: readonly string[], nodeDeVitest: string): boolean {
  if (!estNode(exe, ligne, nodeDeVitest)) return false;
  const args = ligne.slice(1);
  const i = args.findIndex((a, n) => a === "--import" && args[n + 1] === "tsx");
  return i >= 0 && args.indexOf("src/worker/index.ts", i + 2) > i;
}
