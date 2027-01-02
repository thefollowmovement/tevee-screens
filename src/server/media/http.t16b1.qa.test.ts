// QA T16b1 — `POST /api/medias` répond dans la langue de la personne
// connectée : chaque refus en anglais pour un compte anglais (jamais une
// phrase française, jamais de mot technique), français inchangé, réponse
// d'un envoi réussi inchangée (nom saisi jamais traduit), statuts HTTP
// identiques dans les deux langues.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Locale } from "@/i18n";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { createDataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from "./formats";
import { handleUploadRequest, SPACE_HEADER } from "./http";
import type { MediaServiceDeps } from "./import";
import { MAGIC, padded } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

let b: Bench;
let deps: MediaServiceDeps;

beforeEach(async () => {
  b = await createBench();
  deps = { data: createDataAccess(b.handle.db), storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

function session(locale: Locale, who: "a" | "admin" = "a"): CurrentSession {
  const user = { id: "u", email: "x@example.com", name: "X", role: "client" as const, locale };
  if (who === "admin") {
    return { sessionId: "s", user: { ...user, role: "admin" }, ctx: b.ctx.admin, client: null, actingAs: false } as CurrentSession;
  }
  return { sessionId: "s", user, ctx: b.ctx.a, client: { id: b.ids.A, name: "Le Comptoir" }, actingAs: false } as CurrentSession;
}

function upload(
  body: Uint8Array | null,
  options: { name?: string; space?: string | null; origin?: string | null; headers?: Record<string, string> } = {},
): Request {
  const headers = new Headers({ host: "app.example.com", "content-type": "application/octet-stream", ...options.headers });
  const origin = options.origin === undefined ? "http://app.example.com" : options.origin;
  if (origin) headers.set("origin", origin);
  const space = options.space === undefined ? b.ids.A : options.space;
  if (space) headers.set(SPACE_HEADER, space);
  const url = `http://app.example.com/api/medias?nom=${encodeURIComponent(options.name ?? "Promo.png")}`;
  return new Request(url, { method: "POST", body: body as BodyInit | null, headers, duplex: "half" } as RequestInit);
}

async function call(locale: Locale, request: () => Request, who: "a" | "admin" = "a") {
  const r = await handleUploadRequest(request(), session(locale, who), deps);
  return { status: r.status, type: r.headers.get("content-type"), body: (await r.json()) as { ok: boolean; error?: string; media?: { name: string } } };
}

const FRENCH = /[àâçéèêëîïôûùüÿœ«»]/i;
const TECH = /xibo|\/api\/|\bHTTP\b|ffmpeg|ffprobe|stack|Error:/i;

describe("QA T16b1 — POST /api/medias en anglais", () => {
  const CASES: [string, () => Request, keyof typeof en, number][] = [
    ["autre origine", () => upload(MAGIC.png(), { origin: "https://evil.example.com" }), "mediaError.notSameOrigin", 403],
    ["sans en-tête Origin", () => upload(MAGIC.png(), { origin: null }), "mediaError.notSameOrigin", 403],
    ["espace changé dans un autre onglet", () => upload(MAGIC.png(), { space: "autre" }), "error.otherTab", 409],
    ["sans en-tête d'espace", () => upload(MAGIC.png(), { space: null }), "error.otherTab", 409],
    [
      "taille annoncée trop grande",
      () => upload(MAGIC.png(), { headers: { "content-length": String(MAX_VIDEO_BYTES + 1) } }),
      "mediaError.tooLargeAny",
      413,
    ],
    ["fichier vide", () => upload(new Uint8Array(0)), "mediaError.emptyFile", 400],
    ["sans corps", () => upload(null), "mediaError.emptyFile", 400],
    ["programme Windows nommé .jpg", () => upload(MAGIC.exe(), { name: "photo.jpg" }), "mediaError.formatNotSupported", 415],
    ["GIF (animé possible) nommé .png", () => upload(MAGIC.gif(), { name: "promo.png" }), "mediaError.formatNotSupported", 415],
    ["image trop lourde", () => upload(padded(MAGIC.png(), MAX_IMAGE_BYTES + 1)), "mediaError.imageTooLarge", 413],
  ];

  it.each(CASES)("%s : message anglais exact, même statut qu'en français, français inchangé", async (_name, request, key, status) => {
    const english = await call("en", request);
    expect(english.status).toBe(status);
    expect(english.type).toContain("application/json");
    expect(english.body).toEqual({ ok: false, error: en[key] });
    expect(english.body.error).not.toMatch(FRENCH);
    expect(english.body.error).not.toMatch(TECH);
    const french = await call("fr", request);
    expect(french.status).toBe(status);
    expect(french.body).toEqual({ ok: false, error: fr[key] });
  });

  it("admin hors de l'espace d'un client : refus en anglais (message générique), jamais la phrase française", async () => {
    const r = await call("en", () => upload(MAGIC.png()), "admin");
    expect(r.status).toBe(403);
    expect(r.body.ok).toBe(false);
    expect(r.body.error).not.toMatch(FRENCH);
    expect(r.body.error).not.toMatch(TECH);
  });

  it("envoi réussi en anglais : réponse inchangée, nom saisi accentué jamais traduit", async () => {
    const r = await call("en", () => upload(MAGIC.png(), { name: "Menu été « spécial ».png" }));
    expect(r.status).toBe(201);
    expect(r.body.ok).toBe(true);
    expect(r.body.media?.name).toBe("Menu été « spécial ».png");
  });

  it("panne inattendue du serveur : message anglais, jamais le détail technique", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken: MediaServiceDeps = {
      ...deps,
      data: {
        ...deps.data,
        media: {
          ...deps.data.media,
          createWithUpload: async () => {
            throw new Error("Error: connect ECONNREFUSED 10.0.0.1:5432 (Xibo HTTP 500)");
          },
        },
      } as MediaServiceDeps["data"],
    };
    const r = await handleUploadRequest(upload(MAGIC.png()), session("en"), broken);
    const body = (await r.json()) as { ok: boolean; error: string };
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(body.ok).toBe(false);
    expect(body.error).not.toMatch(FRENCH);
    expect(body.error).not.toMatch(/ECONNREFUSED|5432|xibo|HTTP 500/i);
  });
});
