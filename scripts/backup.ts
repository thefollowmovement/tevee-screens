// `npm run backup` : sauvegarde la base PostgreSQL et les fichiers dans
// BACKUP_DIR, sans arrêter l'application (T64). Voir docs/installation.md,
// « Sauvegarde automatique ».
import { backup } from "@/server/db/backup/backup";
import { describeBackupError, formatBytes, plural } from "@/server/db/backup/common";

// Tout ce qui est écrit n'est lisible que par l'utilisateur qui lance la commande.
process.umask(0o077);
const stop = new AbortController();
// `on` et non `once` : npm, `tsx` ou une deuxième pression sur Ctrl+C renvoie le signal, qui tuerait la commande sans un mot (T71).
for (const name of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(name, () => stop.abort());

backup({ env: process.env, signal: stop.signal })
  .then(({ folder, manifest, copied, ignored, removed, missingMedia, future, cleanupError }) => {
    const { nombre, octets } = manifest.fichiers;
    console.log(`Sauvegarde terminée\u00a0: ${folder}`);
    const linked = nombre - copied.count;
    console.log(`Base\u00a0: ${formatBytes(manifest.base.octets)}. Fichiers\u00a0: ${nombre} (${formatBytes(octets)}).`);
    if (linked > 0) console.log(`${linked} fichier${plural(linked)} déjà dans la sauvegarde précédente\u00a0: pas recopié${plural(linked)}.`);
    if (removed > 0) console.log(`${removed} ancienne${plural(removed)} sauvegarde${plural(removed)} supprimée${plural(removed)}.`);
    if (ignored > 0) {
      console.warn(`Attention\u00a0: ${ignored} lien${plural(ignored)} ou fichier${plural(ignored)} spécia${ignored > 1 ? "ux" : "l"} de STORAGE_DIR non sauvegardé${plural(ignored)}.`);
    }
    if (missingMedia > 0) {
      console.warn(`Attention\u00a0: ${missingMedia} média${plural(missingMedia)} de la base n'${missingMedia > 1 ? "ont" : "a"} pas de fichier dans STORAGE_DIR, donc pas dans cette sauvegarde.`);
    }
    if (future.length > 0) {
      console.warn(`Attention\u00a0: sauvegarde${plural(future.length)} datée${plural(future.length)} dans le futur, ni comptée${plural(future.length)} ni supprimée${plural(future.length)}\u00a0: ${future.join(", ")}. Vérifiez l'heure du serveur (« timedatectl »).`);
    }
    if (cleanupError) {
      console.error(`Échec\u00a0: la sauvegarde est faite, mais les anciennes n'ont pas pu être supprimées\u00a0: ${cleanupError}`);
      process.exitCode = 1;
    }
  })
  .catch((error: unknown) => {
    console.error("Échec de la sauvegarde\u00a0:", describeBackupError(error));
    process.exitCode = 1;
  });
