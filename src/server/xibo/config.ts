import "server-only";

import { XiboConfigError } from "./errors";
import { assertXiboClientSecret } from "./secret";

/** Trace d'un appel, utilisée par les tests de conformité au swagger. */
export interface XiboRequestTrace {
  method: string;
  /** Route telle qu'écrite dans le swagger, ex. « /display/status/{id} ». */
  route: string;
  /** Noms des paramètres envoyés dans l'URL (query). */
  queryParams: string[];
  /** Noms des paramètres envoyés dans le corps (formulaire ou multipart). */
  formParams: string[];
  contentType?: string;
}

export interface XiboConfig {
  /** Adresse du CMS, sans « /api » (ex. http://localhost:4010). */
  url: string;
  clientId: string;
  clientSecret: string;
  /** Délai maximal d'une requête, en millisecondes (défaut 15 s). */
  timeoutMs?: number;
  /** Délai maximal d'un envoi de fichier (uploadMedia), en millisecondes (défaut 10 min). */
  uploadTimeoutMs?: number;
  /**
   * Nombre de nouvelles tentatives (défaut 2 ; 0 pour désactiver). GET et PUT : sur erreur
   * réseau, délai dépassé ou 5xx. POST et DELETE : seulement si la connexion n'a pas pu
   * s'établir (la requête n'a sûrement pas atteint Xibo). Voir docs/decisions.md.
   */
  retries?: number;
  /** Délai de base du backoff exponentiel, en millisecondes (défaut 300 ms : 300, 600, 1200…). */
  retryBaseDelayMs?: number;
  /** Taille des pages pour les listes (défaut 100). */
  pageSize?: number;
  /** Marge avant expiration du token, en secondes (défaut 60, plafonnée à la moitié de la durée de vie). */
  tokenMarginSeconds?: number;
  /** Fuseau dans lequel les dates sont envoyées à Xibo (défaut Europe/Paris). */
  timeZone?: string;
  /** Injection pour les tests. */
  fetch?: typeof fetch;
  /** Horloge injectable pour les tests (millisecondes). */
  now?: () => number;
  /** Observateur de chaque appel (tests de conformité). */
  onRequest?: (trace: XiboRequestTrace) => void;
}

/** Normalise l'adresse : sans « / » final ni « /api » final. */
export function normalizeXiboUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new XiboConfigError("L'adresse de Xibo (XIBO_URL) n'est pas une adresse web valide.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new XiboConfigError("L'adresse de Xibo (XIBO_URL) doit utiliser le protocole http ou https.");
  }
  return parsed.toString().replace(/\/+$/, "").replace(/\/api$/, "");
}

/** Lit la configuration depuis les variables d'environnement (XIBO_URL, XIBO_CLIENT_ID, XIBO_CLIENT_SECRET). */
export function readXiboConfigFromEnv(env: Record<string, string | undefined> = process.env): XiboConfig {
  const manquantes = (["XIBO_URL", "XIBO_CLIENT_ID", "XIBO_CLIENT_SECRET"] as const).filter(
    (nom) => !env[nom]?.trim(),
  );
  if (manquantes.length > 0) {
    throw new XiboConfigError(
      `Configuration Xibo incomplète\u00a0: variable(s) manquante(s) ${manquantes.join(", ")}.`,
    );
  }
  assertXiboClientSecret(env.XIBO_CLIENT_SECRET as string);
  return {
    url: normalizeXiboUrl(env.XIBO_URL as string),
    clientId: (env.XIBO_CLIENT_ID as string).trim(),
    clientSecret: env.XIBO_CLIENT_SECRET as string,
    timeZone: env.APP_TIMEZONE?.trim() || undefined,
  };
}
