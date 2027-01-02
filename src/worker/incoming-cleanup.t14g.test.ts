// T14g : nettoyage par le worker des fichiers d'envoi `.part` abandonnés,
// sur un vrai dossier temporaire (liens symboliques, sous-dossiers, noms
// proches du motif), et fréquence bornée dans la boucle (horloge injectée).
import { randomUUID } from "node:crypto";
import { lstat, lutimes, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkerConfig } from "./config";
import type { Logger, WorkerDeps } from "./deps";
import {
  cleanIncomingParts,
  INCOMING_CLEANUP_INTERVAL_MS,
  INCOMING_PART_MAX_AGE_MS,
  removeAbandonedIncomingParts,
} from "./incoming-cleanup";
import { createWorkerLoop } from "./loop";
import { closeSharedDatabase, createBench } from "./test-utils";

const NOW = new Date("2026-11-30T10:00:00+01:00");
const HOUR = 3_600_000;
const OLD = new Date(NOW.getTime() - INCOMING_PART_MAX_AGE_MS - HOUR);
const RECENT = new Date(NOW.getTime() - HOUR);

let tmp: string;
let storage: string;
let incoming: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tevee-t14g-"));
  storage = path.join(tmp, "storage");
  incoming = path.join(storage, "media", "incoming");
  await mkdir(incoming, { recursive: true });
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const part = () => `${randomUUID()}.part`;
async function file(full: string, mtime: Date, content = "x"): Promise<string> {
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
  await utimes(full, mtime, mtime);
  return full;
}
const exists = (full: string) =>
  lstat(full).then(
    () => true,
    () => false,
  );
const clean = (options: Parameters<typeof removeAbandonedIncomingParts>[2] = {}) =>
  removeAbandonedIncomingParts(storage, NOW, options);

describe("removeAbandonedIncomingParts", () => {
  it("supprime un vieux `.part`, garde un `.part` récent (envoi en cours)", async () => {
    const old = await file(path.join(incoming, part()), OLD);
    const recent = await file(path.join(incoming, part()), RECENT);
    // Juste sous la limite (23 h 59) : gardé.
    const almost = await file(path.join(incoming, part()), new Date(NOW.getTime() - INCOMING_PART_MAX_AGE_MS + 60_000));
    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    expect(await exists(old)).toBe(false);
    expect(await exists(recent)).toBe(true);
    expect(await exists(almost)).toBe(true);
  });

  it("le délai est de 24 h", () => {
    expect(INCOMING_PART_MAX_AGE_MS).toBe(24 * HOUR);
  });

  it("fichiers des médias, vignettes et captures : jamais touchés, même vieux", async () => {
    const id = randomUUID();
    const kept = [
      await file(path.join(storage, "media", `${id}.mp4`), OLD),
      await file(path.join(storage, "media", `${id}.part`), OLD),
      await file(path.join(storage, "thumbnails", `${id}.jpg`), OLD),
      await file(path.join(storage, "thumbnails", `${id}.part`), OLD),
      await file(path.join(storage, "screenshots", `${id}.png`), OLD),
      await file(path.join(storage, `${id}.part`), OLD),
    ];
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    for (const f of kept) expect(await exists(f)).toBe(true);
  });

  it("noms qui ne suivent pas exactement le motif `<uuid>.part` : gardés", async () => {
    const id = randomUUID();
    const names = [
      "abc.part",
      "x.part.mp4",
      ".part",
      `${id}.PART`,
      `${id.toUpperCase()}.part`,
      `${id}.part.tmp`,
      `${id}.part.123.tmp`,
      `${id}.mp4`,
      `${id}`,
      ` ${id}.part`,
      `${id}.part `,
      `${id}x.part`,
      `${id.replaceAll("-", "")}.part`,
      `${id}.part\n`,
    ];
    for (const name of names) await file(path.join(incoming, name), OLD);
    const matching = await file(path.join(incoming, part()), OLD);
    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    for (const name of names) expect(await exists(path.join(incoming, name)), name).toBe(true);
    expect(await exists(matching)).toBe(false);
  });

  it("lien symbolique `<uuid>.part` vers un fichier hors du stockage : lien et cible intacts", async () => {
    const outside = await file(path.join(tmp, "outside", "secret.txt"), OLD, "ne pas toucher");
    const link = path.join(incoming, part());
    await symlink(outside, link);
    await lutimes(link, OLD, OLD);
    // Lien vers un dossier hors du stockage contenant un vieux `.part`.
    const outsidePart = await file(path.join(tmp, "outside-dir", part()), OLD);
    const dirLink = path.join(incoming, part());
    await symlink(path.dirname(outsidePart), dirLink);
    await lutimes(dirLink, OLD, OLD);

    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect((await lstat(dirLink)).isSymbolicLink()).toBe(true);
    expect(await readFile(outside, "utf8")).toBe("ne pas toucher");
    expect(await exists(outsidePart)).toBe(true);
  });

  it("sous-dossier nommé `<uuid>.part` : gardé, on n'y descend pas", async () => {
    const dir = path.join(incoming, part());
    const inner = await file(path.join(dir, part()), OLD);
    await utimes(dir, OLD, OLD);
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    expect((await lstat(dir)).isDirectory()).toBe(true);
    expect(await exists(inner)).toBe(true);
  });

  it("`media/incoming` (ou `media`) remplacé par un lien vers l'extérieur : rien n'est supprimé", async () => {
    const outsidePart = await file(path.join(tmp, "elsewhere", part()), OLD);
    await rm(incoming, { recursive: true });
    await symlink(path.dirname(outsidePart), incoming);
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    expect(await exists(outsidePart)).toBe(true);

    await rm(path.join(storage, "media"), { recursive: true });
    await mkdir(path.join(tmp, "media-outside", "incoming"), { recursive: true });
    const other = await file(path.join(tmp, "media-outside", "incoming", part()), OLD);
    await symlink(path.join(tmp, "media-outside"), path.join(storage, "media"));
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    expect(await exists(other)).toBe(true);
  });

  it("dossier `incoming` absent, ou stockage absent : 0, sans erreur", async () => {
    await rm(incoming, { recursive: true });
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    await rm(storage, { recursive: true });
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
  });

  it("une erreur sur un fichier n'empêche pas les autres ; un fichier disparu entre-temps n'est pas une erreur", async () => {
    const files = [];
    for (let i = 0; i < 4; i++) files.push(await file(path.join(incoming, part()), OLD));
    const [denied, vanished] = files;
    const result = await clean({
      fs: {
        unlink: async (full) => {
          if (full === denied) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          if (full === vanished) {
            await rm(full);
            throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
          }
          await rm(full);
        },
      },
    });
    expect(result).toEqual({ removed: 2, failed: 1 });
    expect(await exists(denied!)).toBe(true);
    for (const f of files.slice(2)) expect(await exists(f)).toBe(false);
  });
});

function recorder(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info: (m) => lines.push(`info ${m}`),
    warn: (m) => lines.push(`warn ${m}`),
    error: (m) => lines.push(`error ${m}`),
  };
}

describe("cleanIncomingParts (étape du worker)", () => {
  it("journalise le nombre de fichiers supprimés, rien si aucun", async () => {
    await file(path.join(incoming, part()), OLD);
    await file(path.join(incoming, part()), OLD);
    const logger = recorder();
    const deps = { config: { storageDir: storage } as WorkerConfig, logger, now: () => NOW };
    expect(await cleanIncomingParts(deps)).toEqual({ removed: 2, failed: 0 });
    expect(logger.lines).toEqual(["info 2 fichier(s) d'envoi abandonné(s) supprimé(s)."]);
    expect(await cleanIncomingParts(deps)).toEqual({ removed: 0, failed: 0 });
    expect(logger.lines).toHaveLength(1);
  });

  it("erreur inattendue (chemin invalide) : journalisée, ne lève jamais", async () => {
    const logger = recorder();
    const deps = { config: { storageDir: `${storage}\0bad` } as WorkerConfig, logger, now: () => NOW };
    await expect(cleanIncomingParts(deps)).resolves.toEqual({ removed: 0, failed: 0 });
    expect(logger.lines.some((l) => l.startsWith("error Nettoyage des fichiers d'envoi impossible"))).toBe(true);
  });
});

describe("boucle du worker : nettoyage au démarrage puis au plus une fois par heure", () => {
  it("horloge injectée : 1 appel au démarrage, aucun avant 1 h, un de plus après", async () => {
    let clock = NOW.getTime();
    const calls: number[] = [];
    let syncs = 0;
    const logger = recorder();
    const deps = {
      config: { syncIntervalMs: 1, jobPollMs: 1, offlineAfterMinutes: 10, reconcileIntervalMs: HOUR, storageDir: storage },
      logger,
      now: () => new Date(clock),
    } as unknown as WorkerDeps;
    const loop = createWorkerLoop(deps, {}, {
      sync: async () => {
        syncs += 1;
        return undefined as never;
      },
      runJob: async () => false,
      cleanIncoming: async (d) => {
        calls.push(d.now().getTime());
        // Une erreur de l'étape n'arrête pas la boucle.
        if (calls.length === 2) throw new Error("disque indisponible");
        return { removed: 0, failed: 0 };
      },
    });
    const running = loop.run();
    const waitSyncs = async (n: number) => {
      const target = syncs + n;
      const deadline = Date.now() + 5000;
      while (syncs < target && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      expect(syncs).toBeGreaterThanOrEqual(target);
    };
    try {
      await waitSyncs(5);
      expect(calls).toEqual([NOW.getTime()]);
      clock += INCOMING_CLEANUP_INTERVAL_MS - 1;
      await waitSyncs(5);
      expect(calls).toHaveLength(1);
      clock += 1;
      await waitSyncs(5);
      expect(calls).toHaveLength(2);
      expect(logger.lines.some((l) => l.includes("Nettoyage des fichiers d'envoi interrompu"))).toBe(true);
      // La boucle continue après l'erreur, et l'heure suivante repart de l'appel en erreur.
      clock += INCOMING_CLEANUP_INTERVAL_MS;
      await waitSyncs(5);
      expect(calls).toHaveLength(3);
    } finally {
      loop.stop();
      await running;
    }
  });

  it("avec la vraie étape : le vieux `.part` est supprimé par la boucle et journalisé", async () => {
    const old = await file(path.join(incoming, part()), OLD);
    const logger = recorder();
    const deps = {
      config: { syncIntervalMs: 1, jobPollMs: 1, offlineAfterMinutes: 10, reconcileIntervalMs: HOUR, storageDir: storage },
      logger,
      now: () => NOW,
    } as unknown as WorkerDeps;
    let syncs = 0;
    const loop = createWorkerLoop(deps, {}, {
      sync: async () => {
        syncs += 1;
        return undefined as never;
      },
      runJob: async () => false,
      cleanIncoming: cleanIncomingParts,
    });
    const running = loop.run();
    const deadline = Date.now() + 5000;
    while (syncs < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    loop.stop();
    await running;
    expect(await exists(old)).toBe(false);
    expect(logger.lines).toContain("info 1 fichier(s) d'envoi abandonné(s) supprimé(s).");
  });
});

describe("boucle du worker avec ses étapes par défaut (base et Xibo simulés)", () => {
  afterAll(closeSharedDatabase);

  it("le vieux `.part` du stockage du worker est supprimé dès le premier tour, le récent est gardé", async () => {
    const b = await createBench({ syncIntervalMs: 10, jobPollMs: 5 });
    try {
      const dir = path.join(b.deps.config.storageDir, "media", "incoming");
      const now = b.deps.now();
      const old = await file(path.join(dir, part()), new Date(now.getTime() - INCOMING_PART_MAX_AGE_MS - HOUR));
      const recent = await file(path.join(dir, part()), new Date(now.getTime() - HOUR));
      const loop = createWorkerLoop(b.deps, {});
      const running = loop.run();
      const deadline = Date.now() + 10_000;
      while ((await exists(old)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      loop.stop();
      await running;
      expect(await exists(old)).toBe(false);
      expect(await exists(recent)).toBe(true);
      expect(b.logs).toContainEqual({ level: "info", message: "1 fichier(s) d'envoi abandonné(s) supprimé(s)." });
    } finally {
      await b.close();
    }
  });
});
