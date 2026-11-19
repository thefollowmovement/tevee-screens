// Vérification de la configuration au démarrage du serveur (appelée par
// src/instrumentation.ts, uniquement sous Node.js).
import { assertAuthConfig } from "./config";

/** Journalise un message clair et arrête le processus si la configuration est dangereuse. */
export function exitOnInvalidConfig(exit: (code: number) => void = (code) => process.exit(code)): void {
  try {
    assertAuthConfig();
  } catch (error) {
    console.error(`Configuration invalide, le serveur ne démarre pas : ${error instanceof Error ? error.message : error}`);
    exit(1);
  }
}
