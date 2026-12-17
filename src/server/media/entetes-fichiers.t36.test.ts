// T36 : les en-têtes de sécurité des pages (posés par `src/proxy.ts`) ne
// touchent pas les réponses de fichiers. Le fichier d'un média garde sa CSP
// `sandbox` à lui seul : le proxy ne passe pas sur /api (vérifié avec le
// matcher réel de Next), donc aucune seconde CSP ni X-Frame-Options n'est
// ajoutée.
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { config } from "@/proxy";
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

describe("T36 — réponse de fichier média : CSP sandbox gardée", () => {
  it("le fichier servi garde sa CSP sandbox, seule, sans en-tête anti-cadre de page ; le proxy ne passe pas sur sa route", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, deps);
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; img-src 'self'; media-src 'self'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBeNull();
    expect(response.headers.get("referrer-policy")).toBeNull();
    for (const kind of ["fichier", "vignette"]) {
      expect(unstable_doesMiddlewareMatch({ config, url: `http://localhost:3000/api/medias/${media.id}/${kind}` })).toBe(false);
    }
    expect(unstable_doesMiddlewareMatch({ config, url: "http://localhost:3000/api/medias" })).toBe(false);
  });
});
