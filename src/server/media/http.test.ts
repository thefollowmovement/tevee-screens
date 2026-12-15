// Routes HTTP de la médiathèque (T07b) : envoi en flux (refus clairs, arrêt
// de la lecture dès la limite), espace, origine, fichiers servis (en-têtes,
// isolation, liens symboliques).
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { EMPTY_FILE, FORMAT_NOT_SUPPORTED, MAX_IMAGE_BYTES, MB, TOO_LARGE_IMAGE } from "./formats";
import { translate } from "@/i18n";
import { handleFileRequest, handleUploadRequest, NOT_SAME_ORIGIN, SPACE_HEADER, TOO_LARGE_ANY } from "./http";
import { importMedia, type MediaServiceDeps } from "./import";
import { concat, MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

function session(who: "a" | "b" | "admin" | "adminInA"): CurrentSession {
  const base = { sessionId: "s", user: { id: "u", email: "x@example.com", name: "X", role: "client" as const } };
  switch (who) {
    case "a":
      return { ...base, ctx: b.ctx.a, client: { id: b.ids.A, name: "Le Comptoir" }, actingAs: false };
    case "b":
      return { ...base, ctx: b.ctx.b, client: { id: b.ids.B, name: "Boulangerie Martin" }, actingAs: false };
    case "admin":
      return { ...base, user: { ...base.user, role: "admin" }, ctx: b.ctx.admin, client: null, actingAs: false };
    case "adminInA":
      return {
        ...base,
        user: { ...base.user, role: "admin" },
        ctx: { ...b.ctx.admin, actingAsClientId: b.ids.A },
        client: { id: b.ids.A, name: "Le Comptoir" },
        actingAs: true,
      };
  }
}

function upload(
  body: Uint8Array | ReadableStream<Uint8Array>,
  options: { name?: string; space?: string | null; origin?: string | null; headers?: Record<string, string> } = {},
): Request {
  const headers = new Headers({ host: "app.example.com", "content-type": "application/octet-stream", ...options.headers });
  const origin = options.origin === undefined ? "http://app.example.com" : options.origin;
  if (origin) headers.set("origin", origin);
  const space = options.space === undefined ? b.ids.A : options.space;
  if (space) headers.set(SPACE_HEADER, space);
  const url = `http://app.example.com/api/medias?nom=${encodeURIComponent(options.name ?? "Promo.png")}`;
  return new Request(url, { method: "POST", body: body as BodyInit, headers, duplex: "half" } as RequestInit);
}

async function result(response: Response) {
  return { status: response.status, body: (await response.json()) as { ok: boolean; error?: string; media?: { id: string; name: string } } };
}

const allMedia = () => b.handle.db.select().from(mediaTable);
const allJobs = () => b.handle.db.select().from(jobs);
const stored = async () => (await readdir(path.join(b.deps.config.storageDir, "media")).catch(() => [])).filter((f) => f !== "incoming");
const incoming = () => readdir(path.join(b.deps.config.storageDir, "media", "incoming")).catch(() => []);

describe("POST /api/medias : envoi", () => {
  it("fichier accepté : média + tâche d'envoi créés pour le client de la session, fichier rangé", async () => {
    const { status, body } = await result(await handleUploadRequest(upload(MAGIC.png(), { name: "Menu du midi.png" }), session("a"), deps));
    expect(status).toBe(201);
    expect(body).toMatchObject({ ok: true, media: { name: "Menu du midi.png" } });
    const [row] = await allMedia();
    expect(row).toMatchObject({ clientId: b.ids.A, mimeType: "image/png", type: "image" });
    const [job] = await allJobs();
    expect(job).toMatchObject({ type: "upload_media", clientId: b.ids.A, payload: { mediaId: row!.id } });
    expect(await stored()).toEqual([`${row!.id}.png`]);
  });

  it("admin dans l'espace de A : le média va chez A", async () => {
    const { status } = await result(await handleUploadRequest(upload(MAGIC.jpg()), session("adminInA"), deps));
    expect(status).toBe(201);
    expect((await allMedia())[0]!.clientId).toBe(b.ids.A);
  });

  it.each([
    ["type non accepté (PDF)", MAGIC.pdf(), "doc.pdf", 415, FORMAT_NOT_SUPPORTED],
    ["contenu falsifié (programme nommé .jpg)", MAGIC.exe(), "photo.jpg", 415, FORMAT_NOT_SUPPORTED],
    ["contenu falsifié (GIF nommé .png)", MAGIC.gif(), "promo.png", 415, FORMAT_NOT_SUPPORTED],
    ["fichier vide", new Uint8Array(0), "vide.png", 400, EMPTY_FILE],
  ])("refus : %s → message clair, rien n'est créé", async (_label, bytes, name, expectedStatus, message) => {
    const { status, body } = await result(await handleUploadRequest(upload(bytes, { name }), session("a"), deps));
    expect(status).toBe(expectedStatus);
    expect(body).toEqual({ ok: false, error: message });
    expect(await allMedia()).toHaveLength(0);
    expect(await allJobs()).toHaveLength(0);
    expect(await incoming()).toEqual([]);
  });

  it("image de plus de 20 Mo : refus, et la lecture du flux s'arrête dès la limite (flux sans fin)", async () => {
    const counter = { read: 0, cancelled: false };
    const chunk = new Uint8Array(MB);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(concat(MAGIC.png(), new Uint8Array(MB - MAGIC.png().length)));
        counter.read += MB;
      },
      pull(controller) {
        // Ne s'arrête jamais de lui-même : seule la limite peut arrêter la lecture.
        counter.read += chunk.length;
        controller.enqueue(chunk);
      },
      cancel() {
        counter.cancelled = true;
      },
    });
    const { status, body } = await result(await handleUploadRequest(upload(stream), session("a"), deps));
    expect(status).toBe(413);
    expect(body).toEqual({ ok: false, error: TOO_LARGE_IMAGE });
    expect(counter.read).toBeLessThanOrEqual(MAX_IMAGE_BYTES + 3 * MB);
    expect(counter.cancelled).toBe(true);
    expect(await allMedia()).toHaveLength(0);
    expect(await incoming()).toEqual([]);
  });

  it("taille annoncée au-delà de 300 Mo : refus immédiat, sans lire le corps", async () => {
    let pulled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled = true;
        controller.enqueue(MAGIC.mp4());
      },
    }, { highWaterMark: 0 });
    const request = upload(stream, { headers: { "content-length": String(301 * MB) } });
    const { status, body } = await result(await handleUploadRequest(request, session("a"), deps));
    expect(status).toBe(413);
    expect(body.error).toBe(TOO_LARGE_ANY);
    expect(pulled).toBe(false);
  });

  it("non connecté : 401 ; admin hors d'un espace : refus ; rien n'est créé", async () => {
    expect((await handleUploadRequest(upload(MAGIC.png()), null, deps)).status).toBe(401);
    const admin = await result(await handleUploadRequest(upload(MAGIC.png(), { space: null }), session("admin"), deps));
    expect(admin.status).toBe(403);
    // Espace quitté dans un autre onglet : dit tel quel, dans la langue de la personne (T39).
    expect(admin.body.error).toBe(translate("fr", "error.otherTab"));
    const english = session("admin");
    english.user.locale = "en";
    const inEnglish = await result(await handleUploadRequest(upload(MAGIC.png(), { space: null }), english, deps));
    expect(inEnglish).toEqual({ status: 403, body: { ok: false, error: translate("en", "error.otherTab") } });
    expect(await allMedia()).toHaveLength(0);
  });

  it("espace changé dans un autre onglet (en-tête d'espace ≠ session) : 409, rien chez personne", async () => {
    for (const space of [b.ids.B, null, ""]) {
      const r = await result(await handleUploadRequest(upload(MAGIC.png(), { space }), session("a"), deps));
      expect(r.status).toBe(409);
    }
    // B ne peut pas viser l'espace de A.
    const r = await result(await handleUploadRequest(upload(MAGIC.png(), { space: b.ids.A }), session("b"), deps));
    expect(r.status).toBe(409);
    expect(await allMedia()).toHaveLength(0);
  });

  it("origine absente ou d'un autre site : 403 (protection CSRF)", async () => {
    for (const origin of [null, "https://pirate.example.com", "null", "pas une url"]) {
      const r = await result(await handleUploadRequest(upload(MAGIC.png(), { origin }), session("a"), deps));
      expect(r).toEqual({ status: 403, body: { ok: false, error: NOT_SAME_ORIGIN } });
    }
    // Derrière un proxy de confiance (TRUSTED_PROXY_HOPS > 0, T14f) : X-Forwarded-Host fait foi.
    const proxied = () =>
      upload(MAGIC.png(), {
        origin: "https://ecrans.example.com",
        headers: { "x-forwarded-host": "ecrans.example.com" },
      });
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    try {
      expect((await handleUploadRequest(proxied(), session("a"), deps)).status).toBe(201);
    } finally {
      vi.unstubAllEnvs();
    }
    // Sans proxy de confiance (défaut) : l'en-tête est ignoré, seul Host compte.
    vi.stubEnv("TRUSTED_PROXY_HOPS", "");
    try {
      expect((await handleUploadRequest(proxied(), session("a"), deps)).status).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("GET /api/medias/<id>/vignette|fichier", () => {
  async function mediaOfA() {
    const { media } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, deps);
    return media;
  }

  it("fichier : type tiré de la base, nosniff, cache privé, CSP", async () => {
    const media = await mediaOfA();
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toMatch(/^private/);
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(MAGIC.png());
  });

  it("vignette : 404 tant qu'elle n'existe pas ; servie en JPEG ensuite", async () => {
    const media = await mediaOfA();
    expect((await handleFileRequest({ ctx: b.ctx.a }, media.id, "thumbnail", deps)).status).toBe(404);
    const relative = "thumbnails/11111111-1111-4111-8111-111111111111.jpg";
    await mkdir(path.join(b.deps.config.storageDir, "thumbnails"), { recursive: true });
    await writeFile(path.join(b.deps.config.storageDir, relative), MAGIC.jpg());
    await b.handle.db.update(mediaTable).set({ thumbnailPath: relative }).where(eq(mediaTable.id, media.id));
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "thumbnail", deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("isolation : B et l'admin dans l'espace de B reçoivent 404 ; non connecté : 401", async () => {
    const media = await mediaOfA();
    const adminInB: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.B };
    for (const ctx of [b.ctx.b, adminInB]) {
      for (const kind of ["original", "thumbnail"] as const) {
        const response = await handleFileRequest({ ctx }, media.id, kind, deps);
        expect(response.status).toBe(404);
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      }
    }
    expect((await handleFileRequest(null, media.id, "original", deps)).status).toBe(401);
    expect((await handleFileRequest({ ctx: { ...b.ctx.admin, actingAsClientId: b.ids.A } }, media.id, "original", deps)).status).toBe(200);
  });

  it("traversée de chemin et identifiants piégés : 404", async () => {
    await mediaOfA();
    for (const id of ["../../etc/passwd", "..%2f..%2fetc", "a\u0000b", "", "x".repeat(3000)]) {
      expect((await handleFileRequest({ ctx: b.ctx.a }, id, "original", deps)).status).toBe(404);
    }
  });

  it("fichier remplacé par un lien symbolique (vers un fichier hors du stockage) : 404", async () => {
    const media = await mediaOfA();
    const target = path.join(b.deps.config.storageDir, "..", `secret-${media.id}.txt`);
    await writeFile(target, "secret");
    const file = path.join(b.deps.config.storageDir, "media", `${media.id}.png`);
    const { rm } = await import("node:fs/promises");
    await rm(file);
    await symlink(target, file);
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    expect(response.status).toBe(404);
    await rm(target);
  });

  it("dossier « media » remplacé par un lien vers l'extérieur : 404", async () => {
    const media = await mediaOfA();
    const { rename, rm } = await import("node:fs/promises");
    const outside = path.join(b.deps.config.storageDir, "..", `dehors-${media.id}`);
    await rename(path.join(b.deps.config.storageDir, "media"), outside);
    await symlink(outside, path.join(b.deps.config.storageDir, "media"));
    const response = await handleFileRequest({ ctx: b.ctx.a }, media.id, "original", deps);
    expect(response.status).toBe(404);
    await rm(outside, { recursive: true, force: true });
  });
});
