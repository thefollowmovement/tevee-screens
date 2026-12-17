// Tests QA (T05a, tour 2) : le renommage du fichier temporaire échoue.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { requestScreenshot } from "@/server/screens/screenshot";
import { storeFile } from "@/server/storage";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const renameFails = { on: false };
vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...original,
    rename: async (...args: Parameters<typeof original.rename>) => {
      if (renameFails.on) {
        throw Object.assign(new Error("EXDEV: cross-device link not permitted (simulé)"), { code: "EXDEV" });
      }
      return original.rename(...args);
    },
  };
});

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  renameFails.on = false;
  b = await createBench();
  data = createDataAccess(b.handle.db);
  await syncScreens(b.deps);
});
afterEach(async () => {
  renameFails.on = false;
  await b?.close();
});
afterAll(closeSharedDatabase);

const listDir = async () => {
  try {
    return await readdir(path.join(b.deps.config.storageDir, "screenshots"));
  } catch {
    return [];
  }
};

describe("QA T05a tour 2 — rename qui échoue", () => {
  it("storeFile : erreur remontée, ni fichier final ni .tmp laissé", async () => {
    renameFails.on = true;
    await expect(storeFile(b.deps.config.storageDir, "screenshots", "png", new Uint8Array([1, 2, 3]))).rejects.toThrow(
      /EXDEV/,
    );
    expect(await listDir()).toEqual([]);
  });

  it("job de capture : pas de faux succès, pas de fichier orphelin, l'ancienne capture est conservée", async () => {
    // Une première capture réussie.
    await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    const [first] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
    expect(first!.lastScreenshotPath).not.toBeNull();

    renameFails.on = true;
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    for (let i = 0; i < 5; i++) await runNextJob(b.deps, JOB_HANDLERS);
    const [r] = await b.handle.db.select().from(jobs).where(eq(jobs.id, j.id));
    expect(r!.status).toBe("failed");
    expect(r!.attempts).toBe(3);
    expect(r!.error).not.toMatch(/EXDEV|\/tmp|storage/);
    const [after] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
    expect(after!.lastScreenshotPath).toBe(first!.lastScreenshotPath);
    expect(await listDir()).toEqual([path.basename(first!.lastScreenshotPath!)]);
  });
});
