// Dossier Xibo d'un client (`tevee-client-<clientId>`) : tous ses objets Xibo
// (médias, playlists…) y sont rangés. Aussi utilisé par la préparation des
// écrans (T06a) : POINT DE FUSION, une seule fonction pour les deux.
import type { XiboClient } from "./client";
import { XiboError } from "./errors";
import type { XiboFolder } from "./types";

/** Nom du dossier Xibo d'un client. */
export function clientFolderName(clientId: string): string {
  return `tevee-client-${clientId}`;
}

/**
 * Dossier existant du client, ou undefined. Le filtre `folderName` de Xibo est
 * une recherche partielle : on ne garde que le nom exact (le plus ancien si
 * jamais il y en a plusieurs).
 */
export async function findClientFolder(xibo: XiboClient, clientId: string): Promise<XiboFolder | undefined> {
  const name = clientFolderName(clientId);
  const folders = await xibo.listFolders({ folderName: name });
  return folders.filter((f) => f.text === name).sort((a, b) => a.id - b.id)[0];
}

/** Fin du dernier appel en cours pour chaque client (T54, vidé au fur et à mesure). */
const inProgress = new Map<string, Promise<unknown>>();

/**
 * Trouve ou crée le dossier du client. Si la création a un résultat
 * incertain (Xibo a peut-être créé le dossier), on le recherche avant de
 * renoncer : pas de doublon.
 *
 * T54 : les deux files du worker peuvent le demander en même temps. Les appels
 * pour un même client passent l'un après l'autre dans ce processus (un seul
 * worker par base) : le deuxième trouve le dossier créé par le premier. Chacun
 * refait sa propre recherche : l'échec de l'un ne touche pas l'autre.
 */
export async function findOrCreateClientFolder(xibo: XiboClient, clientId: string): Promise<XiboFolder> {
  const result = (inProgress.get(clientId) ?? Promise.resolve()).then(() => findOrCreate(xibo, clientId));
  const finished = result.catch(() => undefined);
  inProgress.set(clientId, finished);
  try {
    return await result;
  } finally {
    if (inProgress.get(clientId) === finished) inProgress.delete(clientId);
  }
}

async function findOrCreate(xibo: XiboClient, clientId: string): Promise<XiboFolder> {
  const existing = await findClientFolder(xibo, clientId);
  if (existing) return existing;
  try {
    return await xibo.createFolder({ text: clientFolderName(clientId) });
  } catch (error) {
    if (error instanceof XiboError && error.resultatIncertain) {
      const created = await findClientFolder(xibo, clientId);
      if (created) return created;
    }
    throw error;
  }
}
