// Vérification de la configuration au démarrage du serveur (appelée par
// src/instrumentation.ts, uniquement sous Node.js).
import { assertAuthConfig, authConfigWarnings } from "./config";

/**
 * Journalise un message clair et arrête le processus si la configuration est
 * dangereuse ; journalise un avertissement si elle est seulement risquée.
 */
export function exitOnInvalidConfig(
  exit: (code: number) => void = (code) => process.exit(code),
  warn: (message: string) => void = (message) => console.warn(message),
): void {
  try {
    assertAuthConfig();
  } catch (error) {
    console.error(`Configuration invalide, le serveur ne démarre pas : ${error instanceof Error ? error.message : error}`);
    exit(1);
    return;
  }
  for (const message of authConfigWarnings()) warn(`Attention : ${message}`);
}
