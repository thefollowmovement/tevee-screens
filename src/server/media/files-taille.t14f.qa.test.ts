// QA T14f — fichier d'un média servi : le descripteur ouvert est bien libéré
// (lecture complète, abandon du flux, refus après ouverture), un dossier ou un
// lien symbolique à la place du fichier donne 404, et l'isolation A/B tient
// aussi avec un fichier remplacé entre-temps.
import { mkdir, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { importMedia, type MediaServiceDeps } from "./import";
import { handleFileRequest } from "./http";
import { concat, MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

/** Action lancée juste après la vérification `realpath` (entre contrôles et ouverture). */
const hook: { afterRealpath?: (p: string) => Promise<void> } = {};

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const realpath = (async (p: string, ...rest: unknown[]) => {
    const result = await (actual.realpath as (...a: unknown[]) => Promise<string>)(p, ...rest);
    const action = hook.afterRealpath;
    if (action && String(p).endsWith(".png")) {
      hook.afterRealpath = undefined;
      await action(String(p));
    }
    return result;
  }) as typeof actual.realpath;
  return { ...actual, default: { ...actual, realpath }, realpath };
});

let b: Bench;
let deps: MediaServiceDeps;
beforeEach(async () => {
  b = await createBench();
  deps = { data: createDataAccess(b.handle.db), storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
});
afterEach(async () => {
  hook.afterRealpath = undefined;
  await b?.close();
});
afterAll(closeSharedDatabase);

async function pngOf(who: "a" | "b") {
  const { media } = await importMedia(b.ctx[who], { fileName: "Promo.png", buffer: MAGIC.png() }, deps);
  return { media, file: path.join(b.deps.config.storageDir, "media", `${media.id}.png`) };
}

/** Descripteurs ouverts par le processus qui pointent dans le dossier de stockage. */
async function openInStorage(): Promise<string[]> {
  const fds = await readdir("/proc/self/fd").catch(() => []);
  const targets = await Promise.all(fds.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => "")));
  return targets.filter((t) => t.startsWith(b.deps.config.storageDir));
}
const settle = () => new Promise((r) => setTimeout(r, 50));

describe("QA T14f — descripteur du fichier servi libéré", () => {
  it("lecture complète : aucun descripteur ne reste ouvert", async () => {
    const { media } = await pngOf("a");
    for (let i = 0; i < 5; i++) {
      const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
      await response.arrayBuffer();
    }
    await settle();
    expect(await openInStorage()).toEqual([]);
  });

  it("flux abandonné sans être lu (navigateur fermé) : descripteur fermé", async () => {
    const { media, file } = await pngOf("a");
    await writeFile(file, concat(MAGIC.png(), new Uint8Array(2 * 1024 * 1024).fill(3)));
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    expect(response.status).toBe(200);
    expect(await openInStorage()).toHaveLength(1);
    await response.body!.cancel();
    await settle();
    expect(await openInStorage()).toEqual([]);
  });

  it("flux abandonné après un premier morceau : descripteur fermé", async () => {
    const { media, file } = await pngOf("a");
    await writeFile(file, concat(MAGIC.png(), new Uint8Array(4 * 1024 * 1024).fill(3)));
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
    await settle();
    expect(await openInStorage()).toEqual([]);
  });

  it("dossier mis à la place du fichier après les contrôles : 404 et descripteur refermé", async () => {
    const { media, file } = await pngOf("a");
    hook.afterRealpath = async () => {
      await rm(file);
      await mkdir(file);
    };
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    expect(hook.afterRealpath).toBeUndefined();
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("Introuvable.");
    await settle();
    expect(await openInStorage()).toEqual([]);
  });
});

describe("QA T14f — liens symboliques et isolation", () => {
  it("lien symbolique déjà en place (vers un fichier du stockage d'un autre client) : 404", async () => {
    const { media: mediaA, file: fileA } = await pngOf("a");
    const { file: fileB } = await pngOf("b");
    await rm(fileA);
    await symlink(fileB, fileA);
    expect((await handleFileRequest({ ctx: b.ctx.a }, mediaA.id, "original", deps)).status).toBe(404);
  });

  it("lien symbolique posé entre-temps vers le fichier de B : jamais servi à A (404)", async () => {
    const { media: mediaA, file: fileA } = await pngOf("a");
    const { file: fileB } = await pngOf("b");
    await writeFile(fileB, concat(MAGIC.png(), new TextEncoder().encode("secret de B")));
    hook.afterRealpath = async () => {
      await rm(fileA);
      await symlink(fileB, fileA);
    };
    const response = await handleFileRequest({ ctx: b.ctx.a }, mediaA.id, "original", deps);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("secret de B");
  });

  it("B demande le média de A pendant que son fichier est remplacé : 404, aucun fichier ouvert", async () => {
    const { media, file } = await pngOf("a");
    hook.afterRealpath = async () => {
      await writeFile(`${file}.nouveau`, MAGIC.png());
      await rename(`${file}.nouveau`, file);
    };
    const response = await handleFileRequest({ ctx: b.ctx.b }, media.id, "original", deps);
    expect(response.status).toBe(404);
    // La garde refuse avant tout accès au disque : le crochet n'a pas servi.
    expect(hook.afterRealpath).toBeDefined();
    expect(await openInStorage()).toEqual([]);
  });

  it("B : 404 identique pour un média de A, un média inexistant et un identifiant piégé (vignette et fichier)", async () => {
    const { media } = await pngOf("a");
    for (const kind of ["original", "thumbnail"] as const) {
      for (const id of [media.id, "00000000-0000-4000-8000-000000000000", "\u0000", "../media", ` ${media.id}`]) {
        const response = await handleFileRequest({ ctx: b.ctx.b }, id, kind, deps);
        expect(response.status, `${kind} ${JSON.stringify(id)}`).toBe(404);
        expect(await response.text()).toBe("Introuvable.");
      }
    }
  });

  it("non connecté : 401, rien ouvert", async () => {
    const { media } = await pngOf("a");
    expect((await handleFileRequest(null, media.id, "original", deps)).status).toBe(401);
    expect(await openInStorage()).toEqual([]);
  });
});
