// `npm run backup` : sauvegarde la base PostgreSQL et les fichiers dans
// BACKUP_DIR, sans arrêter l'application (T64). Voir docs/installation.md,
// « Sauvegarde automatique ».
import { backup } from "@/server/db/backup/backup";
import { describeBackupError, formatBytes, plural } from "@/server/db/backup/common";

// Tout ce qui est écrit n'est lisible que par l'utilisateur qui lance la commande.
process.umask(0o077);
const stop = new AbortController();
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(name, () => stop.abort());

backup({ env: process.env, signal: stop.signal })
  .then(({ folder, manifest, copied, ignored, removed, cleanupError }) => {
    const { nombre, octets } = manifest.fichiers;
    console.log(`Sauvegarde terminée : ${folder}`);
    const linked = nombre - copied.count;
    console.log(`Base : ${formatBytes(manifest.base.octets)}. Fichiers : ${nombre} (${formatBytes(octets)}).`);
    if (linked > 0) console.log(`${linked} fichier${plural(linked)} déjà dans la sauvegarde précédente : pas recopié${plural(linked)}.`);
    if (removed > 0) console.log(`${removed} ancienne${plural(removed)} sauvegarde${plural(removed)} supprimée${plural(removed)}.`);
    if (ignored > 0) {
      console.warn(`Attention : ${ignored} lien${plural(ignored)} ou fichier${plural(ignored)} spécia${ignored > 1 ? "ux" : "l"} de STORAGE_DIR non sauvegardé${plural(ignored)}.`);
    }
    if (cleanupError) {
      console.error(`Échec : la sauvegarde est faite, mais les anciennes n'ont pas pu être supprimées : ${cleanupError}`);
      process.exitCode = 1;
    }
  })
  .catch((error: unknown) => {
    console.error("Échec de la sauvegarde :", describeBackupError(error));
    process.exitCode = 1;
  });
