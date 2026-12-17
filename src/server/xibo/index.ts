// Point d'entrée du client Xibo. Côté serveur UNIQUEMENT : le navigateur ne
// parle jamais à Xibo (voir CLAUDE.md). `server-only` fait échouer la
// compilation si ce module est importé depuis un composant client.
import "server-only";

import { XiboClient } from "./client";
import { readXiboConfigFromEnv, type XiboConfig } from "./config";

export { XiboClient, XIBO_EVENT_TYPE, type XiboScheduleInput } from "./client";
export { clientFolderName, findClientFolder, findOrCreateClientFolder } from "./client-folder";
export { normalizeXiboUrl, readXiboConfigFromEnv, type XiboConfig, type XiboRequestTrace } from "./config";
export { formatXiboDate, type XiboDateInput } from "./dates";
export { isXiboOne, isXiboZero, readDisplayGroupId, readXiboId } from "./ids";
export { mediaReleaseState, XIBO_PENDING_CONVERSION_TEXT, type XiboMediaReleaseState } from "./media-release";
export * from "./errors";
export type { XiboBinary, XiboRequestOptions } from "./http";
export type * from "./types";

/** Crée un client avec une configuration explicite (tests, scripts). */
export function createXiboClient(config: XiboConfig): XiboClient {
  return new XiboClient(config);
}

let clientParDefaut: XiboClient | undefined;

/** Client partagé, configuré par les variables d'environnement (XIBO_URL, XIBO_CLIENT_ID, XIBO_CLIENT_SECRET). */
export function getXiboClient(): XiboClient {
  clientParDefaut ??= new XiboClient(readXiboConfigFromEnv());
  return clientParDefaut;
}
