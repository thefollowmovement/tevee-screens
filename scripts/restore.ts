// `npm run restore -- <dossier de sauvegarde> --force-postgres` : remet une
// sauvegarde dans une base VIDE et un STORAGE_DIR VIDE. Ne détruit jamais rien
// (T64). Voir docs/installation.md, « Revenir en arrière ».
import { BackupError, describeBackupError, formatBytes, plural } from "@/server/db/backup/common";
import { restore } from "@/server/db/backup/restore";
import { NEWER_DATABASE_MESSAGE } from "@/server/db/migration-state";

const stop = new AbortController();
// `on` et non `once` : npm, `tsx` ou une deuxième pression sur Ctrl+C renvoie le signal, qui tuerait la commande sans un mot (T71).
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(name, () => stop.abort());

async function main() {
  const args = process.argv.slice(2);
  const folders = args.filter((arg) => !arg.startsWith("--"));
  if (folders.length > 1 || args.some((arg) => arg.startsWith("--") && arg !== "--force-postgres")) {
    throw new BackupError("commande mal écrite. Tapez\u00a0: npm run restore -- /chemin/de/la/sauvegarde --force-postgres");
  }
  const { files, missingMedia, missingOther, migrations, stoppedTooLate } = await restore({
    env: process.env,
    folder: folders[0],
    forcePostgres: args.includes("--force-postgres"),
    signal: stop.signal,
  });
  console.log(`Restauration terminée\u00a0: la base et ${files.count} fichier${plural(files.count)} (${formatBytes(files.bytes)}) sont en place.`);
  if (stoppedTooLate) {
    console.warn("Arrêt demandé trop tard\u00a0: la base était déjà restaurée, la restauration a donc été menée au bout. Il n'y a rien à refaire.");
  }
  if (missingMedia > 0) {
    console.warn(`Attention\u00a0: ${missingMedia} média${plural(missingMedia)} de la base n'${missingMedia > 1 ? "ont" : "a"} pas de fichier dans cette sauvegarde. Il faudra les envoyer de nouveau.`);
  }
  if (missingOther > 0) {
    console.warn(`Attention\u00a0: ${missingOther} vignette${plural(missingOther)} ou capture${plural(missingOther)} d'écran manque${missingOther > 1 ? "nt" : ""} (sans gravité).`);
  }
  if (migrations.status === "late") console.log("À faire maintenant, avant de démarrer\u00a0: npm run db:migrate");
  else if (migrations.status === "newer") console.warn(`Attention\u00a0: ${NEWER_DATABASE_MESSAGE}`);
  else console.log("La base est à jour\u00a0: pas besoin de « npm run db:migrate ».");
}

main().catch((error: unknown) => {
  console.error("Échec de la restauration\u00a0:", describeBackupError(error));
  process.exitCode = 1;
});
