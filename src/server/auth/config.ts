// Réglages de la connexion lus dans l'environnement, vérifiés au démarrage du
// serveur (src/instrumentation.ts) et à la création de better-auth.
// Pas d'import "server-only" ici : ce module est aussi chargé par
// l'instrumentation de Next, hors du rendu React. Il ne contient aucun secret.
// T14zf : les refus de production lisent NODE_ENV sans tenir compte de la casse
// ni des espaces (`isProductionEnv`) ; l'avertissement TRUSTED_PROXY_HOPS garde
// la comparaison exacte (avertissement, pas refus).
import { isProductionEnv } from "../node-env";

const DEV_SECRET = "secret-de-dev-tevee-screens-jamais-en-production-0000";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

type Env = Record<string, string | undefined>;

/**
 * Clé de signature des cookies : obligatoire (32 caractères minimum) en
 * production ; en dev et en test, une valeur fixe sans valeur de sécurité est
 * utilisée si elle manque.
 */
export function resolveSecret(value: string | undefined, nodeEnv: string | undefined = process.env.NODE_ENV): string {
  const secret = value?.trim() ?? "";
  if (isProductionEnv(nodeEnv)) {
    if (secret.length < 32 || secret === "change-moi") {
      throw new Error(
        "BETTER_AUTH_SECRET manquant ou trop court (32 caractères minimum)\u00a0: générez une valeur aléatoire, par exemple avec « openssl rand -base64 32 ».",
      );
    }
    return secret;
  }
  return secret.length >= 32 ? secret : DEV_SECRET;
}

/**
 * Adresse publique de l'app. En production elle doit être en https (le cookie
 * de session est alors « Secure »). Seule exception : `next start` sur la
 * machine même (localhost) avec AUTORISER_HTTP_LOCAL=1, pour les tests de bout
 * en bout.
 */
export function resolveBaseURL(
  value: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV,
  allowHttpLocal = process.env.AUTORISER_HTTP_LOCAL === "1",
): string {
  const raw = value?.trim() || (isProductionEnv(nodeEnv) ? "" : "http://localhost:3000");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("BETTER_AUTH_URL manquant ou invalide\u00a0: indiquez l'adresse publique de l'app, par exemple « https://ecrans.example.com ».");
  }
  if (isProductionEnv(nodeEnv) && url.protocol !== "https:") {
    const local = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname) && allowHttpLocal;
    if (!local) {
      throw new Error(
        "BETTER_AUTH_URL doit commencer par https:// en production (sinon le cookie de session circulerait en clair).",
      );
    }
  }
  return raw.replace(/\/+$/, "");
}

/**
 * Nombre de proxys de confiance devant l'app (TRUSTED_PROXY_HOPS) : entier de
 * 0 à 10. 0 (par défaut) = l'en-tête X-Forwarded-For est ignoré.
 */
export function resolveTrustedProxyHops(value: string | undefined = process.env.TRUSTED_PROXY_HOPS): number {
  const raw = value?.trim() ?? "";
  if (raw === "") return 0;
  if (!/^\d+$/.test(raw) || Number(raw) > 10) {
    throw new Error("TRUSTED_PROXY_HOPS doit être un nombre entier entre 0 et 10 (nombre de proxys devant l'app).");
  }
  return Number(raw);
}

/** Vérifie toute la configuration ; lève une erreur claire au premier problème. */
export function assertAuthConfig(env: Env = process.env): void {
  resolveSecret(env.BETTER_AUTH_SECRET, env.NODE_ENV);
  resolveBaseURL(env.BETTER_AUTH_URL, env.NODE_ENV, env.AUTORISER_HTTP_LOCAL === "1");
  resolveTrustedProxyHops(env.TRUSTED_PROXY_HOPS);
}

/**
 * Réglages acceptés mais risqués : avertissements journalisés au démarrage
 * (le serveur démarre quand même).
 */
export function authConfigWarnings(env: Env = process.env): string[] {
  const warnings: string[] = [];
  if (env.NODE_ENV === "production" && resolveTrustedProxyHops(env.TRUSTED_PROXY_HOPS) === 0) {
    warnings.push(
      "TRUSTED_PROXY_HOPS=0\u00a0: l'adresse IP des visiteurs est inconnue. La limite de tentatives de connexion " +
        "par adresse IP est alors désactivée (seules restent les limites par compte\u00a0: 5 échecs en 15 minutes bloquent " +
        "ce compte pour tout le monde). Un attaquant peut aussi remplir la table des tentatives en essayant beaucoup de comptes\u00a0: " +
        "les nouvelles connexions sont alors refusées pendant 15 minutes. Derrière un proxy (cas normal en production), réglez TRUSTED_PROXY_HOPS=1.",
    );
  }
  return warnings;
}
