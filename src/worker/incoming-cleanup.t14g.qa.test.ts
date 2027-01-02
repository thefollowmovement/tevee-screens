// T14g (QA) : cas limites du nettoyage des fichiers d'envoi `.part`
// abandonnés : limite exacte des 24 h, date dans le futur, liens durs, FIFO,
// noms proches du motif, stockage lui-même derrière un lien, beaucoup de
// fichiers, et fréquence dans la boucle du worker sur plusieurs heures
// (horloge injectée, y compris un changement d'heure à Paris).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkerConfig } from "./config";
import type { Logger, WorkerDeps } from "./deps";
import {
  cleanIncomingParts,
  INCOMING_CLEANUP_INTERVAL_MS,
  INCOMING_PART_MAX_AGE_MS,
  removeAbandonedIncomingParts,
} from "./incoming-cleanup";
import { createWorkerLoop } from "./loop";

const NOW = new Date("2026-11-30T10:00:00+01:00");
const HOUR = 3_600_000;
const OLD = new Date(NOW.getTime() - INCOMING_PART_MAX_AGE_MS - HOUR);

let tmp: string;
let storage: string;
let incoming: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tevee-t14g-qa-"));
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
const clean = (now = NOW) => removeAbandonedIncomingParts(storage, now);

describe("limite des 24 h (date de modification)", () => {
  it("pile 24 h : gardé (« plus de 24 h ») ; 24 h + 1 s : supprimé", async () => {
    // utimes a une précision à la seconde près sur certains systèmes : on
    // vérifie les bornes à la seconde.
    const exact = await file(path.join(incoming, part()), new Date(NOW.getTime() - INCOMING_PART_MAX_AGE_MS));
    const justOver = await file(path.join(incoming, part()), new Date(NOW.getTime() - INCOMING_PART_MAX_AGE_MS - 1000));
    const justUnder = await file(path.join(incoming, part()), new Date(NOW.getTime() - INCOMING_PART_MAX_AGE_MS + 1000));
    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    expect(await exists(exact)).toBe(true);
    expect(await exists(justOver)).toBe(false);
    expect(await exists(justUnder)).toBe(true);
  });

  it("date de modification dans le futur (horloge décalée) : gardé", async () => {
    const future = await file(path.join(incoming, part()), new Date(NOW.getTime() + 365 * 24 * HOUR));
    const veryOld = await file(path.join(incoming, part()), new Date(0));
    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    expect(await exists(future)).toBe(true);
    expect(await exists(veryOld)).toBe(false);
  });

  it("seule la date de modification compte (pas la date d'accès) : vieux accès, modification récente → gardé", async () => {
    const full = path.join(incoming, part());
    await writeFile(full, "x");
    await utimes(full, OLD, new Date(NOW.getTime() - HOUR));
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    expect(await exists(full)).toBe(true);
  });

  it("changement d'heure (nuit du 25 octobre 2026, Paris) : l'âge est calculé en vraie durée", async () => {
    // Cette nuit-là dure 25 h : « même heure la veille » ne veut pas dire 24 h.
    // Seule la vraie durée écoulée (millisecondes) doit compter.
    const now = new Date("2026-10-25T03:00:00+01:00");
    const realAge23h = await file(path.join(incoming, part()), new Date(now.getTime() - 23 * HOUR));
    const realAge25h = await file(path.join(incoming, part()), new Date(now.getTime() - 25 * HOUR));
    expect(await clean(now)).toEqual({ removed: 1, failed: 0 });
    expect(await exists(realAge23h)).toBe(true);
    expect(await exists(realAge25h)).toBe(false);
  });
});

describe("noms et types de fichiers", () => {
  it("noms proches du motif : gardés (UUID invalide, casse, nom très long, double extension)", async () => {
    // UUID fixe (T14t) : ses 8 premiers caractères contiennent des lettres, donc
    // la mise en majuscules partielle change toujours le nom (un UUID tiré au
    // hasard commençant par 8 chiffres restait valide ≈ 2 % des fois).
    const id = "3fa85f64-5717-4562-b3fc-2c963f66afa6";
    expect(id.slice(0, 8).toUpperCase()).not.toBe(id.slice(0, 8));
    const names = [
      `${id.slice(0, -1)}g.part`, // caractère non hexadécimal
      `${id.slice(0, -1)}.part`, // UUID trop court
      `${id}0.part`, // UUID trop long
      `${id}.Part`,
      `${id.slice(0, 8).toUpperCase()}${id.slice(8)}.part`, // majuscules partielles
      `${id}.part.part`,
      `x${id}.part`,
      `${"a".repeat(245)}.part`, // nom très long (255 caractères au plus)
      `${id}.partial`,
      `${id}..part`,
      `${id} .part`,
    ];
    for (const name of names) await file(path.join(incoming, name), OLD);
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    for (const name of names) expect(await exists(path.join(incoming, name)), name).toBe(true);
  });

  it("lien dur `<uuid>.part` vers un fichier de média : seul le nom dans `incoming` disparaît, le média reste entier", async () => {
    const mediaFile = await file(path.join(storage, "media", `${randomUUID()}.mp4`), OLD, "vidéo du client");
    const outside = await file(path.join(tmp, "outside", "secret.txt"), OLD, "ne pas toucher");
    const hard1 = path.join(incoming, part());
    const hard2 = path.join(incoming, part());
    await link(mediaFile, hard1);
    await link(outside, hard2);
    expect(await clean()).toEqual({ removed: 2, failed: 0 });
    expect(await readFile(mediaFile, "utf8")).toBe("vidéo du client");
    expect(await readFile(outside, "utf8")).toBe("ne pas toucher");
    expect((await stat(mediaFile)).nlink).toBe(1);
  });

  it("FIFO nommée `<uuid>.part` : ignorée (pas un fichier ordinaire), et le nettoyage ne bloque pas", async () => {
    const fifo = path.join(incoming, part());
    execFileSync("mkfifo", [fifo]);
    await utimes(fifo, OLD, OLD);
    const old = await file(path.join(incoming, part()), OLD);
    expect(await clean()).toEqual({ removed: 1, failed: 0 });
    expect(await exists(fifo)).toBe(true);
    expect(await exists(old)).toBe(false);
  });

  it("lien symbolique cassé `<uuid>.part` : gardé, sans erreur", async () => {
    const broken = path.join(incoming, part());
    await symlink(path.join(tmp, "nulle-part"), broken);
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    expect((await lstat(broken)).isSymbolicLink()).toBe(true);
  });

  it("`incoming` est un fichier (pas un dossier) ou `media` est un fichier : rien, sans erreur", async () => {
    await rm(incoming, { recursive: true });
    await writeFile(incoming, "pas un dossier");
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
    await rm(path.join(storage, "media"), { recursive: true });
    await writeFile(path.join(storage, "media"), "pas un dossier");
    expect(await clean()).toEqual({ removed: 0, failed: 0 });
  });

  it("beaucoup de fichiers (1 500 vieux, 500 récents) : tous les vieux supprimés, aucun récent", async () => {
    const old: string[] = [];
    const recent: string[] = [];
    for (let i = 0; i < 1500; i++) old.push(await file(path.join(incoming, part()), OLD));
    for (let i = 0; i < 500; i++) recent.push(await file(path.join(incoming, part()), new Date(NOW.getTime() - HOUR)));
    expect(await clean()).toEqual({ removed: 1500, failed: 0 });
    for (const f of recent) expect(await exists(f)).toBe(true);
  });
});

describe("emplacement du stockage", () => {
  it("STORAGE_DIR lui-même derrière un lien symbolique (déploiement courant) : le nettoyage fonctionne", async () => {
    const old = await file(path.join(incoming, part()), OLD);
    const linkedRoot = path.join(tmp, "storage-link");
    await symlink(storage, linkedRoot);
    expect(await removeAbandonedIncomingParts(linkedRoot, NOW)).toEqual({ removed: 1, failed: 0 });
    expect(await exists(old)).toBe(false);
  });

  it("STORAGE_DIR relatif ou avec `..` : seul `<stockage>/media/incoming` est concerné", async () => {
    const sibling = await file(path.join(tmp, "media", "incoming", part()), OLD);
    const inside = await file(path.join(incoming, part()), OLD);
    const tricky = path.join(storage, "media", "..");
    expect(await removeAbandonedIncomingParts(tricky, NOW)).toEqual({ removed: 1, failed: 0 });
    expect(await exists(inside)).toBe(false);
    expect(await exists(sibling)).toBe(true);
  });

  it("STORAGE_DIR qui pointe vers un fichier (mauvaise configuration) : l'étape du worker ne lève jamais, erreur au journal, fichier intact", async () => {
    const notDir = path.join(tmp, "fichier");
    await writeFile(notDir, "x");
    const lines: string[] = [];
    const logger: Logger = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(`error ${m}`) };
    const deps = { config: { storageDir: notDir } as WorkerConfig, logger, now: () => NOW };
    await expect(cleanIncomingParts(deps)).resolves.toEqual({ removed: 0, failed: 0 });
    expect(lines.every((l) => l.startsWith("error Nettoyage des fichiers d'envoi impossible"))).toBe(true);
    expect(await readFile(notDir, "utf8")).toBe("x");
  });
});

describe("boucle du worker sur plusieurs heures (horloge injectée)", () => {
  async function runLoopFor(steps: Array<{ advanceMs: number }>, start: number) {
    let clock = start;
    const calls: number[] = [];
    let syncs = 0;
    const lines: string[] = [];
    const logger: Logger = { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) };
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
        return { removed: 0, failed: 0 };
      },
    });
    const running = loop.run();
    const waitSyncs = async (n: number) => {
      const target = syncs + n;
      const deadline = Date.now() + 5000;
      while (syncs < target && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2));
      expect(syncs).toBeGreaterThanOrEqual(target);
    };
    try {
      await waitSyncs(3);
      for (const step of steps) {
        clock += step.advanceMs;
        await waitSyncs(3);
      }
    } finally {
      loop.stop();
      await running;
    }
    return calls;
  }

  it("6 h par pas de 5 min (73 positions d'horloge, des centaines de tours) : exactement 7 nettoyages, un par heure", async () => {
    const start = NOW.getTime();
    const calls = await runLoopFor(
      Array.from({ length: 72 }, () => ({ advanceMs: 5 * 60_000 })),
      start,
    );
    expect(calls).toEqual(Array.from({ length: 7 }, (_, i) => start + i * HOUR));
  });

  it("horloge immobile pendant des centaines de tours : un seul nettoyage", async () => {
    const calls = await runLoopFor(
      Array.from({ length: 20 }, () => ({ advanceMs: 0 })),
      NOW.getTime(),
    );
    expect(calls).toEqual([NOW.getTime()]);
  });

  it("à travers le passage à l'heure d'été (29 mars 2026, Paris) : toujours au plus une fois par heure réelle", async () => {
    const start = new Date("2026-03-29T00:30:00+01:00").getTime();
    const calls = await runLoopFor(
      Array.from({ length: 16 }, () => ({ advanceMs: 15 * 60_000 })),
      start,
    );
    // 4 h réelles : départ, +1 h, +2 h, +3 h, +4 h.
    expect(calls).toEqual([0, 1, 2, 3, 4].map((h) => start + h * HOUR));
    for (let i = 1; i < calls.length; i++) expect(calls[i]! - calls[i - 1]!).toBeGreaterThanOrEqual(INCOMING_CLEANUP_INTERVAL_MS);
  });

  it("saut d'horloge de plusieurs heures (machine en veille) : un seul nettoyage de rattrapage, pas un par heure manquée", async () => {
    const start = NOW.getTime();
    const calls = await runLoopFor([{ advanceMs: 10 * HOUR }, { advanceMs: 0 }, { advanceMs: 30 * 60_000 }], start);
    expect(calls).toEqual([start, start + 10 * HOUR]);
  });
});
