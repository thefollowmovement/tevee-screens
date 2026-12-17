// T66 : règles pures de l'état du service et des seuils de place libre.
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_STORAGE_LIMITS,
  formatDiskSize,
  readStorageLimits,
  storageAlertThreshold,
  storageRecoveredAbove,
} from "@/server/storage/limits";
import { exitOnInvalidConfig } from "@/server/auth/startup";
import { readWorkerConfig } from "@/worker/config";
import type { ServiceStatus } from "./rules";
import { diskState, emailState, emailTestRefusal, emailTestState, type ServiceState } from "./service-state";

const NOW = new Date("2026-10-25T01:30:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const MIN = 60_000;
const MB = 1024 * 1024;
const OK: ServiceStatus = { kind: "ok" };
const SILENT: ServiceStatus = { kind: "worker_silent", since: ago(60 * MIN) };

const row = (patch: Partial<ServiceState> = {}): ServiceState => ({
  id: 1,
  emailEnabled: true,
  emailDisabledReason: null,
  emailLastOkAt: null,
  emailFailingSince: null,
  emailLastError: null,
  emailTestId: null,
  emailTestRequestedAt: null,
  emailTestStatus: null,
  emailTestFinishedAt: null,
  emailTestError: null,
  diskFreeBytes: null,
  diskCheckedAt: null,
  diskLowSince: null,
  backupStatus: null,
  backupCheckedAt: null,
  backupLastAt: null,
  backupMissingSince: null,
  backupError: null,
  backupLateSince: null,
  ...patch,
});

describe("état des e-mails", () => {
  it("jamais « actifs » sans worker qui tourne", () => {
    expect(emailState(null, OK).kind).toBe("unknown");
    expect(emailState(row({ emailEnabled: null }), OK).kind).toBe("unknown");
    expect(emailState(row(), { kind: "never_started" })).toEqual({ kind: "unknown", reason: "never_started" });
    expect(emailState(row(), SILENT)).toEqual({ kind: "unknown", reason: "worker_silent" });
    expect(emailState(row(), { kind: "xibo_unreachable", since: null }).kind).toBe("active");
  });

  it("éteints, en échec (même worker silencieux), actifs", () => {
    expect(emailState(row({ emailEnabled: false, emailDisabledReason: "X manquant(s)" }), OK)).toEqual({ kind: "off", reason: "X manquant(s)" });
    const failing = row({ emailFailingSince: ago(MIN), emailLastError: "refus" });
    expect(emailState(failing, OK)).toEqual({ kind: "failing", since: ago(MIN), error: "refus" });
    expect(emailState(failing, SILENT).kind).toBe("failing");
    expect(emailState(row({ emailLastOkAt: ago(MIN) }), OK)).toEqual({ kind: "active", lastOkAt: ago(MIN) });
  });
});

describe("e-mail d'essai", () => {
  const test = (status: ServiceState["emailTestStatus"], age: number) =>
    row({ emailTestStatus: status, emailTestRequestedAt: ago(age), emailTestId: "x" });

  it("en attente, expiré après 10 min, interrompu si le worker est mort pendant l'envoi, plus rien après 1 h", () => {
    expect(emailTestState(test("pending", 10 * MIN), NOW)?.kind).toBe("waiting");
    expect(emailTestState(test("pending", 10 * MIN + 1), NOW)?.kind).toBe("expired");
    expect(emailTestState(test("sending", 11 * MIN), NOW)?.kind).toBe("waiting");
    expect(emailTestState(test("sending", 13 * MIN), NOW)?.kind).toBe("interrupted");
    expect(emailTestState(test("sent", 59 * MIN), NOW)?.kind).toBe("sent");
    expect(emailTestState(test("sent", 61 * MIN), NOW)).toBeNull();
    expect(emailTestState(row(), NOW)).toBeNull();
  });

  it("une demande à la fois, une par minute, jamais si éteint ou worker silencieux", () => {
    expect(emailTestRefusal(row(), OK, NOW)).toBeNull();
    expect(emailTestRefusal(test("pending", 5 * MIN), OK, NOW)).toBe("busy");
    expect(emailTestRefusal(test("sent", 30_000), OK, NOW)).toBe("too_soon");
    expect(emailTestRefusal(test("failed", MIN), OK, NOW)).toBeNull();
    expect(emailTestRefusal(test("pending", 11 * MIN), OK, NOW)).toBeNull();
    expect(emailTestRefusal(row({ emailEnabled: false }), OK, NOW)).toBe("off");
    expect(emailTestRefusal(row(), SILENT, NOW)).toBe("unknown");
    expect(emailTestRefusal(row({ emailFailingSince: ago(MIN) }), SILENT, NOW)).toBe("unknown");
    // Date absurde, loin dans le futur (horloge remise à l'heure) : ne bloque pas.
    expect(emailTestRefusal(test("pending", -600 * MIN), OK, NOW)).toBeNull();
  });
});

describe("place libre", () => {
  it("inconnue si la mesure date de plus de 15 min", () => {
    expect(diskState(row({ diskFreeBytes: 5, diskCheckedAt: ago(15 * MIN) }), NOW)).toEqual({ freeBytes: 5, low: false });
    expect(diskState(row({ diskFreeBytes: 5, diskCheckedAt: ago(16 * MIN), diskLowSince: NOW }), NOW)).toEqual({ freeBytes: null, low: false });
    expect(diskState(null, NOW).freeBytes).toBeNull();
  });

  it("réglages : défauts, 0, valeurs refusées ; seuil jamais sous la réserve", () => {
    expect(readStorageLimits({})).toEqual(DEFAULT_STORAGE_LIMITS);
    expect(readStorageLimits({ STORAGE_LOW_FREE_MB: " 0 ", STORAGE_RESERVE_MB: "" })).toEqual({ lowFreeBytes: 0, reserveBytes: 1024 * MB });
    for (const bad of ["-1", "1.5", "5 Go", "1e3", "99999999999"]) {
      expect(() => readStorageLimits({ STORAGE_LOW_FREE_MB: bad }), bad).toThrow(/STORAGE_LOW_FREE_MB doit être/);
      expect(() => readWorkerConfig({ STORAGE_RESERVE_MB: bad }), bad).toThrow(/STORAGE_RESERVE_MB doit être/);
    }
    expect(storageAlertThreshold({ lowFreeBytes: 10, reserveBytes: 20 })).toBe(20);
    expect(storageAlertThreshold({ lowFreeBytes: 0, reserveBytes: 20 })).toBe(0);
    expect(storageRecoveredAbove(20_000 * MB)).toBe(22_000 * MB);
    expect(storageRecoveredAbove(100 * MB)).toBe(612 * MB);
  });

  it("l'app refuse de démarrer avec un réglage invalide", () => {
    vi.stubEnv("STORAGE_RESERVE_MB", "beaucoup");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.fn();
    expect(exitOnInvalidConfig(exit, () => {})).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(String(error.mock.calls[0])).toContain("STORAGE_RESERVE_MB");
    error.mockRestore();
    vi.unstubAllEnvs();
  });

  it("taille lisible, jamais arrondie au-dessus", () => {
    expect(formatDiskSize("fr", 42.9 * 1024 * MB)).toBe("42 Go");
    expect(formatDiskSize("fr", 4.99 * 1024 * MB)).toBe("4,9 Go");
    expect(formatDiskSize("en", 4.99 * 1024 * MB)).toBe("4.9 GB");
    expect(formatDiskSize("fr", 850.9 * MB)).toBe("850 Mo");
    expect(formatDiskSize("en", 0)).toBe("0 MB");
  });
});
