import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// rename peut être forcé en échec pour simuler une écriture ratée.
const renameFails = { value: false };
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    rename: async (...args: Parameters<typeof original.rename>) => {
      if (renameFails.value) throw new Error("disque plein (simulé)");
      return original.rename(...args);
    },
  };
});

const { isScreenshotPath, removeStoredFile, storeFile } = await import("./index");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "tevee-storage-"));
  renameFails.value = false;
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("stockage des captures", () => {
  it("format des chemins de capture", () => {
    expect(isScreenshotPath("screenshots/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.png")).toBe(true);
    expect(isScreenshotPath("screenshots/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.jpg")).toBe(true);
    for (const p of [
      null,
      "",
      "screenshots/victime.png",
      "screenshots/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.gif",
      "screenshots/../3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.png",
      "/screenshots/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.png",
      "media/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.png",
      "screenshots/3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f.png\n",
    ]) {
      expect(isScreenshotPath(p), JSON.stringify(p)).toBe(false);
    }
  });

  it("un chemin hors format n'est jamais supprimé, même dans STORAGE_DIR", async () => {
    await writeFile(path.join(dir, "garder.png"), "x");
    await removeStoredFile(dir, "garder.png");
    expect(await readdir(dir)).toEqual(["garder.png"]);
  });

  it("écriture ratée : erreur, et pas de fichier temporaire laissé", async () => {
    renameFails.value = true;
    await expect(storeFile(dir, "screenshots", "png", new Uint8Array([1, 2, 3]))).rejects.toThrow(/disque plein/);
    expect(await readdir(path.join(dir, "screenshots"))).toEqual([]);
  });

  it("écriture réussie : un seul fichier, au format attendu", async () => {
    const relative = await storeFile(dir, "screenshots", "png", new Uint8Array([1, 2, 3]));
    expect(isScreenshotPath(relative)).toBe(true);
    expect(await readdir(path.join(dir, "screenshots"))).toEqual([path.basename(relative)]);
  });
});
