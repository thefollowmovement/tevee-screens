// T14f (reprise T07b) : la taille d'un fichier servi est lue sur le fichier
// OUVERT (`handle.stat()`), pas avant son ouverture : si le fichier est
// remplacé entre les vérifications et l'ouverture, Content-Length correspond
// aux octets réellement envoyés. Lien symbolique toujours refusé.
import { rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { importMedia, type MediaServiceDeps } from "./import";
import { handleFileRequest } from "./http";
import { concat, MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

/** Action lancée juste après la vérification `realpath` du fichier (entre contrôles et ouverture). */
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

async function pngOfA() {
  const { media } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, deps);
  return { media, file: path.join(b.deps.config.storageDir, "media", `${media.id}.png`) };
}

describe("fichier servi : taille lue après ouverture", () => {
  it("cas normal : Content-Length = taille du fichier = octets envoyés", async () => {
    const { media } = await pngOfA();
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    expect(response.status).toBe(200);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(response.headers.get("content-length")).toBe(String(body.length));
    expect(body).toEqual(MAGIC.png());
  });

  it("fichier remplacé (plus gros) entre les vérifications et l'ouverture : Content-Length suit le fichier ouvert", async () => {
    const { media, file } = await pngOfA();
    const bigger = concat(MAGIC.png(), new Uint8Array(4096).fill(7));
    hook.afterRealpath = async () => {
      // Remplacement atomique, comme après une recompression.
      await writeFile(`${file}.nouveau`, bigger);
      await rename(`${file}.nouveau`, file);
    };
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    expect(hook.afterRealpath).toBeUndefined(); // le remplacement a bien eu lieu
    expect(response.status).toBe(200);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.length).toBe(bigger.length);
    expect(response.headers.get("content-length")).toBe(String(bigger.length));
  });

  it("fichier remplacé (plus petit) : Content-Length suit aussi le fichier ouvert", async () => {
    const { media, file } = await pngOfA();
    const smaller = MAGIC.png().slice(0, 8);
    hook.afterRealpath = async () => {
      await writeFile(`${file}.nouveau`, smaller);
      await rename(`${file}.nouveau`, file);
    };
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.length).toBe(smaller.length);
    expect(response.headers.get("content-length")).toBe(String(smaller.length));
  });

  it("lien symbolique posé entre les vérifications et l'ouverture : non suivi, 404", async () => {
    const { media, file } = await pngOfA();
    const outside = path.join(b.deps.config.storageDir, "..", `secret-${media.id}.txt`);
    await writeFile(outside, "secret");
    hook.afterRealpath = async () => {
      await rm(file);
      await symlink(outside, file);
    };
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    expect(response.status).toBe(404);
    await rm(outside);
  });

  it("fichier supprimé entre les vérifications et l'ouverture : 404", async () => {
    const { media, file } = await pngOfA();
    hook.afterRealpath = async () => {
      await rm(file);
    };
    expect((await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps)).status).toBe(404);
  });

  it("isolation : le média de A reste introuvable pour B", async () => {
    const { media } = await pngOfA();
    expect((await handleFileRequest({ ctx: b.ctx.b }, media.id, "original", deps)).status).toBe(404);
  });
});
