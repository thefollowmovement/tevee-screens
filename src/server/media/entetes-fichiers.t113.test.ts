// T113 : les réponses de fichiers de médias (fichier, vignette, refus 404 et
// 401) n'envoient pas `X-Powered-By`. Next ne l'ajoute jamais à une réponse
// qui n'est pas une page HTML (voir src/entetes-securite.t113.test.ts) ; ici on
// vérifie que la route elle-même n'en pose pas.
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { handleFileRequest } from "./http";
import { importMedia, type MediaServiceDeps } from "./import";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

let b: Bench;
let deps: MediaServiceDeps;

beforeEach(async () => {
  b = await createBench();
  deps = { data: createDataAccess(b.handle.db), storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

describe("T113 — réponses de fichiers de médias : pas de X-Powered-By", () => {
  it("fichier et vignette servis, refus d'un autre client (404) et hors connexion (401)", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, deps);
    const relative = "thumbnails/11111111-1111-4111-8111-111111111113.jpg";
    await mkdir(path.join(b.deps.config.storageDir, "thumbnails"), { recursive: true });
    await writeFile(path.join(b.deps.config.storageDir, relative), MAGIC.jpg());
    await b.handle.db.update(mediaTable).set({ thumbnailPath: relative }).where(eq(mediaTable.id, media.id));

    const cases = [
      { session: { ctx: b.ctx.a }, kind: "original", status: 200 },
      { session: { ctx: b.ctx.a }, kind: "thumbnail", status: 200 },
      { session: { ctx: b.ctx.b }, kind: "original", status: 404 },
      { session: { ctx: b.ctx.b }, kind: "thumbnail", status: 404 },
      { session: null, kind: "original", status: 401 },
    ] as const;
    for (const { session, kind, status } of cases) {
      const response = await handleFileRequest(session, media.id, kind, deps);
      expect(response.status, kind).toBe(status);
      expect(response.headers.get("x-powered-by"), kind).toBeNull();
      await response.body?.cancel();
    }
  });
});
