// Vérification de la configuration au démarrage du serveur (appelée par
// src/instrumentation.ts, uniquement sous Node.js).
import { checkDatabaseUrl } from "@/server/db/database-url";
import { readMediaToolPaths } from "@/server/media/tool-paths";
import { assertXiboClientSecret } from "@/server/xibo/secret";
import { assertAuthConfig, authConfigWarnings } from "./config";

/**
 * Journalise un message clair et arrête le processus si la configuration est
 * dangereuse ; journalise un avertissement si elle est seulement risquée.
 * T14c : vérifie aussi DATABASE_URL (obligatoire en production) et, s'il est
 * renseigné, la longueur de XIBO_CLIENT_SECRET ; T14e : FFMPEG_PATH et
 * FFPROBE_PATH (que des espaces ou caractère de contrôle refusés).
 */
export function exitOnInvalidConfig(
  exit: (code: number) => void = (code) => process.exit(code),
  warn: (message: string) => void = (message) => console.warn(message),
): void {
  try {
    assertAuthConfig();
    checkDatabaseUrl(process.env.DATABASE_URL, process.env.NODE_ENV);
    const xiboSecret = process.env.XIBO_CLIENT_SECRET;
    if (xiboSecret?.trim()) assertXiboClientSecret(xiboSecret);
    readMediaToolPaths(process.env); // T14e : FFMPEG_PATH / FFPROBE_PATH invalides
  } catch (error) {
    console.error(`Configuration invalide, le serveur ne démarre pas : ${error instanceof Error ? error.message : error}`);
    exit(1);
    return;
  }
  for (const message of authConfigWarnings()) warn(`Attention : ${message}`);
}
