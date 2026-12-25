// T113 — Tests QA : types de réponse que les tests du ticket ne couvraient pas,
// sans `X-Powered-By` : routes API (envoi d'un média : succès, refus 403 / 401
// / 409 / 400 ; santé 200 / 503), 404 d'une route de fichier (média inconnu,
// identifiant mal formé, vignette pas encore faite), redirections du proxy
// (avec requête, méthode HEAD / POST, chemin encodé) et adresses /api que le
// proxy ne couvre pas.
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as santeGet } from "@/app/api/sante/route";
import { createDataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { isServiceHealthy } from "@/server/health/check";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { proxy } from "@/proxy";
import { handleFileRequest, handleUploadRequest, SPACE_HEADER } from "./http";
import type { MediaServiceDeps } from "./import";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

vi.mock("@/server/health/check", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/health/check")>()),
  isServiceHealthy: vi.fn(),
}));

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

function sessionA(): CurrentSession {
  return {
    sessionId: "s",
    user: { id: "u", email: "x@example.com", name: "X", role: "client" },
    ctx: b.ctx.a,
    client: { id: b.ids.A, name: "Le Comptoir" },
    actingAs: false,
  };
}

function upload(options: { origin?: string | null; space?: string | null; body?: Uint8Array | null } = {}): Request {
  const headers = new Headers({ host: "app.example.com", "content-type": "application/octet-stream" });
  const origin = options.origin === undefined ? "http://app.example.com" : options.origin;
  if (origin) headers.set("origin", origin);
  const space = options.space === undefined ? b.ids.A : options.space;
  if (space) headers.set(SPACE_HEADER, space);
  const body = options.body === undefined ? MAGIC.png() : options.body;
  return new Request("http://app.example.com/api/medias?nom=Promo.png", {
    method: "POST",
    ...(body ? { body: body as BodyInit, duplex: "half" } : {}),
    headers,
  } as RequestInit);
}

const noPoweredBy = (response: Response, label: string) => expect(response.headers.get("x-powered-by"), label).toBeNull();

describe("T113 QA — routes API : pas de X-Powered-By", () => {
  it("POST /api/medias : 201, 403 (origine), 401 (hors connexion), 409 (autre espace), 400 (corps vide)", async () => {
    const cases: [string, Request, CurrentSession | null, number][] = [
      ["envoi accepté", upload(), sessionA(), 201],
      ["autre origine", upload({ origin: "http://pirate.example.com" }), sessionA(), 403],
      ["hors connexion", upload(), null, 401],
      ["autre espace", upload({ space: "00000000-0000-4000-8000-000000000000" }), sessionA(), 409],
      ["corps absent", upload({ body: null }), sessionA(), 400],
    ];
    for (const [label, request, session, status] of cases) {
      const response = await handleUploadRequest(request, session, deps);
      expect(response.status, label).toBe(status);
      noPoweredBy(response, label);
      await response.body?.cancel();
    }
  });

  it("GET /api/sante : 200 et 503", async () => {
    for (const [ok, status] of [[true, 200], [false, 503]] as const) {
      vi.mocked(isServiceHealthy).mockResolvedValueOnce(ok);
      const response = await santeGet();
      expect(response.status).toBe(status);
      noPoweredBy(response, `santé ${status}`);
    }
  });
});

describe("T113 QA — 404 d'une route de fichier : pas de X-Powered-By", () => {
  it("média inconnu, identifiant mal formé, vignette pas encore faite", async () => {
    const { importMedia } = await import("./import");
    const { media } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, deps);
    const cases: [string, string, "original" | "thumbnail"][] = [
      ["média inconnu", "11111111-1111-4111-8111-111111111199", "original"],
      ["identifiant mal formé", "../../etc/passwd", "original"],
      ["vignette pas encore faite", media.id, "thumbnail"],
    ];
    for (const [label, id, kind] of cases) {
      const response = await handleFileRequest({ ctx: b.ctx.a }, id, kind, deps);
      expect(response.status, label).toBe(404);
      noPoweredBy(response, label);
      await response.body?.cancel();
    }
  });
});

describe("T113 QA — proxy : redirections et adresses hors matcher", () => {
  const BASE = "http://localhost:3000";
  it.each([
    ["avec requête", "/ecrans?onglet=1", "GET"],
    ["HEAD", "/mediatheque", "HEAD"],
    ["POST (action serveur hors connexion)", "/planning", "POST"],
    ["sous-page admin", "/admin/clients/42", "GET"],
    ["chemin encodé", "/%65crans", "GET"],
    ["capture hors connexion", "/ecrans/11111111-1111-4111-8111-111111111111/capture", "GET"],
  ])("redirection %s : pas de X-Powered-By", (_label, url, method) => {
    const response = proxy(new NextRequest(`${BASE}${url}`, { method }));
    expect([307, 200]).toContain(response.status);
    noPoweredBy(response, url);
  });

  it.each(["/api/medias", "/api/sante", "/api/medias/11111111-1111-4111-8111-111111111111/vignette"])(
    "%s passé au proxy (hors matcher) : pas de X-Powered-By",
    (url) => {
      const response = proxy(new NextRequest(`${BASE}${url}`));
      noPoweredBy(response, url);
    },
  );
});
