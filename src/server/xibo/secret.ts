// Vérification de XIBO_CLIENT_SECRET (T14c). Pas d'import "server-only" : ce
// module est aussi chargé au démarrage du serveur par l'instrumentation de
// Next. Le message d'erreur n'affiche jamais le secret (ni sa longueur exacte).

import { XiboConfigError } from "./errors";

/**
 * Longueur minimale acceptée. Les secrets générés par Xibo (Applications →
 * Ajouter) sont bien plus longs (plusieurs dizaines de caractères aléatoires) :
 * en dessous de 16, c'est une valeur d'exemple, tronquée ou mal copiée.
 */
export const XIBO_SECRET_MIN_LENGTH = 16;

/** Refuse un secret trop court (espaces autour ignorés pour le calcul). */
export function assertXiboClientSecret(secret: string): void {
  if (secret.trim().length < XIBO_SECRET_MIN_LENGTH) {
    throw new XiboConfigError(
      `XIBO_CLIENT_SECRET est trop court (moins de ${XIBO_SECRET_MIN_LENGTH} caractères)\u00a0: copiez le secret complet ` +
        "de l'application créée dans Xibo (menu Applications). En local, utilisez la valeur de .env.example.",
    );
  }
}
