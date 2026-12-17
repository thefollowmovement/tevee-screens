// Vérification pour la route de santé (T65) : l'application, la base, le
// worker et Xibo vont-ils bien ? Réponse oui / non, rien d'autre.
import "server-only";
import { readHeartbeatWithoutSession } from "@/server/auth";
import { SERVICE_DOWN_AFTER_MS, serviceStatus, type Heartbeat } from "./rules";

/** Réponse gardée en mémoire : un martèlement de la route ne charge pas la base. */
export const HEALTH_CACHE_MS = 5_000;
/** Base lente ou bloquée : on répond « en panne » sans attendre plus. */
export const HEALTH_DB_TIMEOUT_MS = 3_000;

/**
 * Fabrique la vérification. Au plus une lecture de la base par
 * `HEALTH_CACHE_MS`, et jamais une deuxième tant que la précédente n'a pas
 * répondu (base bloquée : les lectures ne s'empilent pas). Ne lève jamais.
 */
export function createHealthCheck(
  read: () => Promise<Heartbeat | null>,
  options: { now?: () => Date; timeoutMs?: number } = {},
): () => Promise<boolean> {
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? HEALTH_DB_TIMEOUT_MS;
  let cached: { at: number; answer: Promise<boolean> } | null = null;
  let reading = false;

  const check = async (): Promise<boolean> => {
    if (reading) return false;
    reading = true;
    const healthy = (async () => {
      try {
        return serviceStatus(await read(), now(), SERVICE_DOWN_AFTER_MS).kind === "ok";
      } catch {
        return false;
      } finally {
        reading = false;
      }
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([healthy, tooLong]);
    } finally {
      clearTimeout(timer);
    }
  };

  return () => {
    const at = performance.now();
    if (!cached || at - cached.at >= HEALTH_CACHE_MS) cached = { at, answer: check() };
    return cached.answer;
  };
}

/** Vérification de l'application (une par processus). */
export const isServiceHealthy = createHealthCheck(readHeartbeatWithoutSession);
