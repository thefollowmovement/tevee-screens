// Seuils de place libre sur le disque des fichiers (T66). Module pur : lu aussi
// au démarrage de l'app et du worker pour refuser une valeur invalide.
import { translate, type Locale } from "@/i18n";
import { formatNumber } from "@/i18n/format";

const MB = 1024 * 1024;

export interface StorageLimits {
  /** Place libre sous laquelle l'équipe Tevee est alertée (STORAGE_LOW_FREE_MB, 5120 par défaut). 0 : jamais. */
  lowFreeBytes: number;
  /** Place toujours gardée libre : un envoi qui l'entamerait est refusé (STORAGE_RESERVE_MB, 1024 par défaut). 0 : jamais. */
  reserveBytes: number;
}

export const DEFAULT_STORAGE_LIMITS: StorageLimits = { lowFreeBytes: 5120 * MB, reserveBytes: 1024 * MB };

function megabytes(env: Record<string, string | undefined>, name: string, fallbackBytes: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallbackBytes;
  if (!/^\d{1,9}$/.test(raw)) {
    throw new Error(`${name} doit être un nombre entier de Mo, 0 ou plus (0 = éteint) (reçu « ${raw} »).`);
  }
  return Number(raw) * MB;
}

/** Lit les deux réglages ; lève une erreur claire si l'un est invalide. */
export function readStorageLimits(env: Record<string, string | undefined> = process.env): StorageLimits {
  return {
    lowFreeBytes: megabytes(env, "STORAGE_LOW_FREE_MB", DEFAULT_STORAGE_LIMITS.lowFreeBytes),
    reserveBytes: megabytes(env, "STORAGE_RESERVE_MB", DEFAULT_STORAGE_LIMITS.reserveBytes),
  };
}

/**
 * Seuil d'alerte appliqué : jamais sous la réserve, sinon les envois des
 * commerçants seraient refusés avant que l'équipe soit prévenue. 0 : éteint.
 */
export function storageAlertThreshold({ lowFreeBytes, reserveBytes }: StorageLimits): number {
  return lowFreeBytes === 0 ? 0 : Math.max(lowFreeBytes, reserveBytes);
}

/** L'alerte se ferme au-dessus du seuil + 10 % (512 Mo au moins), pour ne pas clignoter. */
export function storageRecoveredAbove(threshold: number): number {
  return threshold + Math.max(threshold / 10, 512 * MB);
}

/** « 42 Go », « 4,9 Go », « 850 Mo » ; arrondi vers le bas (jamais plus que la vraie place). */
export function formatDiskSize(locale: Locale, bytes: number): string {
  const mb = Math.max(0, bytes) / MB;
  if (mb < 1024) return translate(locale, "unit.megabytes", { value: formatNumber(locale, Math.floor(mb)) });
  const gb = mb / 1024;
  return translate(locale, "unit.gigabytes", { value: formatNumber(locale, gb < 10 ? Math.floor(gb * 10) / 10 : Math.floor(gb)) });
}
