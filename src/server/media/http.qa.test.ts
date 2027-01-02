// QA T07b — routes HTTP de la médiathèque : cas limites de l'envoi (fichiers
// falsifiés, tailles à l'octet près, taille annoncée mensongère, flux coupé,
// noms piégés, envois simultanés, en-têtes Origin / X-Espace-Client) et
// fichiers servis.
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { FORMAT_NOT_SUPPORTED, MAX_DISPLAY_NAME_LENGTH, MAX_IMAGE_BYTES, MB, TOO_LARGE_IMAGE } from "./formats";
import { handleFileRequest, handleUploadRequest, NOT_SAME_ORIGIN, SPACE_HEADER } from "./http";
import type { MediaServiceDeps } from "./import";
import { ascii, concat, MAGIC, padded } from "./test-samples";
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
  vi.restoreAllMocks();
  await b?.close();
});
afterAll(closeSharedDatabase);

type Who = "a" | "b" | "adminInA" | "adminInB";
function session(who: Who): CurrentSession {
  const base = { sessionId: "s", user: { id: "u", email: "x@example.com", name: "X", role: "client" as const } };
  const admin = { ...base.user, role: "admin" as const };
  switch (who) {
    case "a":
      return { ...base, ctx: b.ctx.a, client: { id: b.ids.A, name: "Le Comptoir" }, actingAs: false };
    case "b":
      return { ...base, ctx: b.ctx.b, client: { id: b.ids.B, name: "Boulangerie Martin" }, actingAs: false };
    case "adminInA":
      return { ...base, user: admin, ctx: { ...b.ctx.admin, actingAsClientId: b.ids.A }, client: { id: b.ids.A, name: "Le Comptoir" }, actingAs: true };
    case "adminInB":
      return { ...base, user: admin, ctx: { ...b.ctx.admin, actingAsClientId: b.ids.B }, client: { id: b.ids.B, name: "Boulangerie Martin" }, actingAs: true };
  }
}

function upload(
  body: Uint8Array | ReadableStream<Uint8Array>,
  options: { query?: string; space?: string | null; origin?: string | null; headers?: Record<string, string>; signal?: AbortSignal } = {},
): Request {
  const headers = new Headers({ host: "app.example.com", "content-type": "application/octet-stream", ...options.headers });
  const origin = options.origin === undefined ? "http://app.example.com" : options.origin;
  if (origin) headers.set("origin", origin);
  const space = options.space === undefined ? b.ids.A : options.space;
  if (space) headers.set(SPACE_HEADER, space);
  const url = `http://app.example.com/api/medias${options.query ?? "?nom=Promo.png"}`;
  return new Request(url, { method: "POST", body: body as BodyInit, headers, duplex: "half", signal: options.signal } as RequestInit);
}

async function result(response: Response) {
  return { status: response.status, body: (await response.json()) as { ok: boolean; error?: string; media?: { id: string; name: string } } };
}

const allMedia = () => b.handle.db.select().from(mediaTable);
const allJobs = () => b.handle.db.select().from(jobs);
const stored = async () => (await readdir(path.join(b.deps.config.storageDir, "media")).catch(() => [])).filter((f) => f !== "incoming");
const incoming = () => readdir(path.join(b.deps.config.storageDir, "media", "incoming")).catch(() => []);

async function expectNothingCreated() {
  expect(await allMedia()).toHaveLength(0);
  expect(await allJobs()).toHaveLength(0);
  expect(await stored()).toEqual([]);
  expect(await incoming()).toEqual([]);
}

/** Flux qui envoie `parts` puis échoue (connexion coupée en plein envoi). */
function brokenStream(parts: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < parts.length) controller.enqueue(parts[i++]!);
      else controller.error(new Error("socket hang up"));
    },
    cancel: onCancel,
  });
}

describe("QA envoi : contenus falsifiés", () => {
  it.each([
    ["SVG avec script nommé .png", ascii('<svg xmlns="http://svg.example.com/2000/svg"><script>alert(document.cookie)</script></svg>'), "logo.png"],
    ["SVG avec BOM et déclaration XML nommé .svg", concat(Uint8Array.from([0xef, 0xbb, 0xbf]), ascii('<?xml version="1.0"?><svg onload="alert(1)"/>')), "logo.svg"],
    ["page HTML nommée .jpg", ascii("<!doctype html><html><script>fetch('/api/medias')</script></html>"), "photo.jpg"],
    ["programme Windows nommé .jpg", MAGIC.exe(), "photo.jpg"],
    ["programme Linux (ELF) nommé .mp4", concat(ascii("\u007fELF"), new Uint8Array(60)), "video.mp4"],
    ["GIF nommé .png", MAGIC.gif(), "promo.png"],
    ["HEIC (iPhone) nommé .jpg", MAGIC.heic(), "IMG_0001.jpg"],
    ["PNG tronqué à 7 octets (moins que la zone d'identification)", MAGIC.png().subarray(0, 7), "court.png"],
    ["un seul octet", Uint8Array.from([0xff]), "x.jpg"],
  ])("%s : 415 « format non pris en charge », rien n'est créé", async (_label, bytes, nom) => {
    const r = await result(await handleUploadRequest(upload(bytes, { query: `?nom=${encodeURIComponent(nom)}` }), session("a"), deps));
    expect(r).toEqual({ status: 415, body: { ok: false, error: FORMAT_NOT_SUPPORTED } });
    await expectNothingCreated();
  });

  it("corps vide (flux qui se termine sans aucun octet, ou avec des morceaux vides) : 400 « vide »", async () => {
    for (const body of [new Uint8Array(0), new ReadableStream<Uint8Array>({ start: (c) => { c.enqueue(new Uint8Array(0)); c.enqueue(new Uint8Array(0)); c.close(); } })]) {
      const r = await result(await handleUploadRequest(upload(body), session("a"), deps));
      expect(r.status).toBe(400);
      expect(r.body.error).toBe("Le fichier est vide\u00a0: choisissez un autre fichier.");
    }
    await expectNothingCreated();
  });
});

describe("QA envoi : tailles", () => {
  it("image d'exactement 20 Mo : acceptée ; 20 Mo + 1 octet : 413 et rien n'est gardé", async () => {
    const ok = await result(await handleUploadRequest(upload(padded(MAGIC.png(), MAX_IMAGE_BYTES)), session("a"), deps));
    expect(ok.status).toBe(201);
    const [row] = await allMedia();
    expect(row!.sizeBytes).toBe(MAX_IMAGE_BYTES);
    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    const { rm } = await import("node:fs/promises");
    await rm(path.join(b.deps.config.storageDir, "media"), { recursive: true, force: true });

    const tooBig = await result(await handleUploadRequest(upload(padded(MAGIC.png(), MAX_IMAGE_BYTES + 1)), session("a"), deps));
    expect(tooBig).toEqual({ status: 413, body: { ok: false, error: TOO_LARGE_IMAGE } });
    await expectNothingCreated();
  });

  it("20 Mo + 1 octet en petits morceaux (dernier morceau = 1 octet) : 413", async () => {
    const parts: Uint8Array[] = [padded(MAGIC.jpg(), MB)];
    for (let i = 1; i < 20; i++) parts.push(new Uint8Array(MB));
    parts.push(new Uint8Array(1));
    let i = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        if (i < parts.length) c.enqueue(parts[i++]!);
        else c.close();
      },
    });
    const r = await result(await handleUploadRequest(upload(stream), session("a"), deps));
    expect(r).toEqual({ status: 413, body: { ok: false, error: TOO_LARGE_IMAGE } });
    await expectNothingCreated();
  });

  it("Content-Length mensonger (1 Ko annoncé, 25 Mo envoyés) : la limite réelle s'applique pendant la lecture", async () => {
    const big = padded(MAGIC.png(), 25 * MB);
    const r = await result(await handleUploadRequest(upload(big, { headers: { "content-length": "1024" } }), session("a"), deps));
    expect(r).toEqual({ status: 413, body: { ok: false, error: TOO_LARGE_IMAGE } });
    await expectNothingCreated();
  });

  it("Content-Length illisible, négatif ou énorme en notation exponentielle : pas d'erreur serveur", async () => {
    for (const value of ["abc", "-5", "1e3"]) {
      const r = await handleUploadRequest(upload(MAGIC.png(), { headers: { "content-length": value } }), session("a"), deps);
      expect(r.status).toBe(201);
    }
    const huge = await handleUploadRequest(upload(MAGIC.png(), { headers: { "content-length": "1e12" } }), session("a"), deps);
    expect(huge.status).toBe(413);
  });
});

describe("QA envoi : flux coupé en plein milieu", () => {
  it("coupure avant l'identification du format (8 octets reçus) : ni fichier temporaire, ni ligne, ni tâche", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await handleUploadRequest(upload(brokenStream([MAGIC.png().subarray(0, 8)])), session("a"), deps);
    expect(r.status).toBeGreaterThanOrEqual(400);
    const body = (await r.json()) as { error: string };
    expect(body.error).not.toMatch(/socket|hang|Error|stack/i);
    await expectNothingCreated();
    error.mockRestore();
  });

  it("coupure après 5 Mo déjà écrits sur le disque : ni fichier temporaire, ni ligne, ni tâche, lecture annulée", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await handleUploadRequest(
      upload(brokenStream([padded(MAGIC.png(), MB), new Uint8Array(MB), new Uint8Array(MB), new Uint8Array(MB), new Uint8Array(MB)])),
      session("a"),
      deps,
    );
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect(r.status).not.toBe(201);
    await expectNothingCreated();
  });

  it("navigateur qui abandonne (signal de la requête) : « Envoi interrompu. », rien n'est gardé", async () => {
    const controller = new AbortController();
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(c) {
        sent += 1;
        if (sent === 1) return c.enqueue(padded(MAGIC.jpg(), MB));
        if (sent === 3) {
          controller.abort();
          return c.error(new DOMException("aborted", "AbortError"));
        }
        c.enqueue(new Uint8Array(MB));
      },
    });
    const r = await result(await handleUploadRequest(upload(stream, { signal: controller.signal }), session("a"), deps));
    expect(r.status).toBe(400);
    expect(r.body.error).toBe("Envoi interrompu.");
    await expectNothingCreated();
  });
});

describe("QA envoi : noms de fichier piégés (affichage seulement, jamais un chemin)", () => {
  it.each([
    ["traversée ../", "?nom=" + encodeURIComponent("../../../etc/cron.d/x.png"), "x.png"],
    ["traversée Windows ..\\", "?nom=" + encodeURIComponent("..\\..\\boot.ini.png"), "boot.ini.png"],
    ["NUL au milieu", "?nom=promo%00.php.png", "promo.php.png"],
    ["que des points", "?nom=..", "Sans nom"],
    ["paramètre absent", "", "Sans nom"],
    ["paramètre vide", "?nom=", "Sans nom"],
    ["encodage cassé", "?nom=%E0%A4%A", undefined],
    // « / » est un séparateur de chemin : seul ce qui suit est gardé.
    ["balise script", "?nom=" + encodeURIComponent("<script>alert(1)</script>.png"), "script>.png"],
    ["balise img sans /", "?nom=" + encodeURIComponent("<img src=x onerror=alert(1)>.png"), "<img src=x onerror=alert(1)>.png"],
    ["emoji", "?nom=" + encodeURIComponent("Promo 🍔🍟 été.png"), "Promo 🍔🍟 été.png"],
    ["inversion droite-gauche (U+202E)", "?nom=" + encodeURIComponent("facture‮gnp.exe"), "facturegnp.exe"],
    ["retours à la ligne", "?nom=" + encodeURIComponent("ligne1\r\nligne2.png"), "ligne1ligne2.png"],
  ])("%s", async (_label, query, expected) => {
    const r = await result(await handleUploadRequest(upload(MAGIC.png(), { query }), session("a"), deps));
    expect(r.status).toBe(201);
    const [row] = await allMedia();
    if (expected !== undefined) expect(row!.name).toBe(expected);
    expect(row!.name).not.toMatch(/[\u0000-\u001f‮/\\]/);
    // Le fichier rangé porte l'identifiant, jamais le nom envoyé.
    expect(await stored()).toEqual([`${row!.id}.png`]);
    expect(await incoming()).toEqual([]);
  });

  it("nom de 300 caractères (dont des emoji) : coupé à 120 caractères sans casser un emoji", async () => {
    const nom = "🍔".repeat(150) + "a".repeat(150) + ".png";
    const r = await result(await handleUploadRequest(upload(MAGIC.png(), { query: `?nom=${encodeURIComponent(nom)}` }), session("a"), deps));
    expect(r.status).toBe(201);
    const [row] = await allMedia();
    expect(Array.from(row!.name)).toHaveLength(MAX_DISPLAY_NAME_LENGTH);
    expect(row!.name).toBe("🍔".repeat(120));
    expect(row!.name).not.toMatch(/[\uD800-\uDFFF](?![\uDC00-\uDFFF])/u);
  });

  it("nom de 100 000 caractères dans l'URL : accepté (coupé), pas d'erreur serveur", async () => {
    const r = await result(await handleUploadRequest(upload(MAGIC.png(), { query: `?nom=${"b".repeat(100_000)}` }), session("a"), deps));
    expect(r.status).toBe(201);
    expect((await allMedia())[0]!.name).toHaveLength(MAX_DISPLAY_NAME_LENGTH);
  });

  it("paramètre nom répété : le premier est pris, aucun effet sur le chemin", async () => {
    const r = await result(await handleUploadRequest(upload(MAGIC.png(), { query: "?nom=a.png&nom=../../b.png" }), session("a"), deps));
    expect(r.status).toBe(201);
    expect((await allMedia())[0]!.name).toBe("a.png");
  });
});

describe("QA envoi : simultanés", () => {
  it("le même fichier envoyé deux fois en même temps : deux médias distincts, deux fichiers intacts, aucun temporaire", async () => {
    const png = padded(MAGIC.png(), 2 * MB);
    png[2 * MB - 1] = 0x42;
    const [r1, r2] = await Promise.all([
      handleUploadRequest(upload(png), session("a"), deps).then(result),
      handleUploadRequest(upload(png), session("a"), deps).then(result),
    ]);
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect(r1.body.media!.id).not.toBe(r2.body.media!.id);
    const rows = await allMedia();
    expect(rows).toHaveLength(2);
    expect(await allJobs()).toHaveLength(2);
    expect((await stored()).sort()).toEqual(rows.map((r) => `${r.id}.png`).sort());
    for (const row of rows) {
      const content = await readFile(path.join(b.deps.config.storageDir, "media", `${row.id}.png`));
      expect(content.length).toBe(2 * MB);
      expect(content[2 * MB - 1]).toBe(0x42);
    }
    expect(await incoming()).toEqual([]);
  });

  it("A et B envoient en même temps : chacun reçoit son média, rien n'est mélangé", async () => {
    const [ra, rb] = await Promise.all([
      handleUploadRequest(upload(MAGIC.png(), { query: "?nom=A.png" }), session("a"), deps).then(result),
      handleUploadRequest(upload(MAGIC.jpg(), { query: "?nom=B.jpg", space: b.ids.B }), session("b"), deps).then(result),
    ]);
    expect([ra.status, rb.status]).toEqual([201, 201]);
    const rows = await allMedia();
    expect(rows.find((r) => r.name === "A.png")!.clientId).toBe(b.ids.A);
    expect(rows.find((r) => r.name === "B.jpg")!.clientId).toBe(b.ids.B);
  });
});

describe("QA envoi : Origin et X-Espace-Client", () => {
  it("Origin manquante, étrangère, même hôte autre port, sous-domaine piège, schéma bizarre : 403, rien n'est lu", async () => {
    for (const origin of [
      null,
      "https://pirate.example.com",
      "http://app.example.com:8080",
      "http://app.example.com.pirate.example.net",
      "http://pirate.example.net/app.example.com",
      "file://",
      "javascript:alert(1)",
    ]) {
      let pulled = false;
      const stream = new ReadableStream<Uint8Array>({ pull: (c) => { pulled = true; c.enqueue(MAGIC.png()); c.close(); } }, { highWaterMark: 0 });
      const r = await result(await handleUploadRequest(upload(stream, { origin }), session("a"), deps));
      expect({ origin, ...r }).toEqual({ origin, status: 403, body: { ok: false, error: NOT_SAME_ORIGIN } });
      expect(pulled).toBe(false);
    }
    await expectNothingCreated();
  });

  it("client A avec l'en-tête de B, en majuscules, répété ou rallongé : 409", async () => {
    for (const space of [b.ids.B, b.ids.A.toUpperCase(), `${b.ids.A}, ${b.ids.B}`, `${b.ids.A}x`]) {
      const r = await result(await handleUploadRequest(upload(MAGIC.png(), { space }), session("a"), deps));
      expect(r.status).toBe(409);
    }
    await expectNothingCreated();
  });

  it("admin dans l'espace de A qui envoie avec l'en-tête de B : 409, rien chez A ni chez B", async () => {
    const r = await result(await handleUploadRequest(upload(MAGIC.png(), { space: b.ids.B }), session("adminInA"), deps));
    expect(r.status).toBe(409);
    await expectNothingCreated();
  });

  it("admin dans l'espace de B, avec l'en-tête de B : le média va chez B (jamais chez A)", async () => {
    const r = await result(await handleUploadRequest(upload(MAGIC.png(), { space: b.ids.B }), session("adminInB"), deps));
    expect(r.status).toBe(201);
    expect((await allMedia())[0]!.clientId).toBe(b.ids.B);
  });

  it("aucun message d'erreur de l'envoi ne contient de jargon ni de détail technique", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const bodies: string[] = [];
    const cases: [Request, CurrentSession | null][] = [
      [upload(MAGIC.exe()), session("a")],
      [upload(MAGIC.png(), { origin: null }), session("a")],
      [upload(MAGIC.png(), { space: b.ids.B }), session("a")],
      [upload(MAGIC.png()), null],
      [upload(brokenStream([padded(MAGIC.png(), MB)])), session("a")],
      [upload(padded(MAGIC.png(), MAX_IMAGE_BYTES + 1)), session("a")],
    ];
    for (const [request, s] of cases) bodies.push(await (await handleUploadRequest(request, s, deps)).text());
    for (const text of bodies) expect(text).not.toMatch(/xibo|\/api\/|HTTP|stack|Error:|undefined|null/i);
  });
});

describe("QA fichiers servis", () => {
  it("B, l'admin dans l'espace de B et un id inventé : même réponse 404 « Introuvable. » (on ne devine pas l'existence)", async () => {
    const r = await result(await handleUploadRequest(upload(MAGIC.png()), session("a"), deps));
    const id = r.body.media!.id;
    const answers = [];
    for (const [ctx, mediaId] of [
      [b.ctx.b, id],
      [{ ...b.ctx.admin, actingAsClientId: b.ids.B }, id],
      [b.ctx.b, "00000000-0000-4000-8000-0000000000ff"],
    ] as const) {
      for (const kind of ["original", "thumbnail"] as const) {
        const response = await handleFileRequest({ ctx }, mediaId, kind, deps);
        answers.push([response.status, await response.text(), response.headers.get("content-type")]);
      }
    }
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0]![0]).toBe(404);
  });

  it("fichier servi : Content-Length = taille réelle, CSP sandbox, jamais de type HTML même si le contenu en contient", async () => {
    // PNG valide en tête, suivi de HTML : servi en image/png, nosniff, sandbox.
    const polyglot = concat(MAGIC.png(), ascii("<html><script>alert(1)</script></html>"));
    const r = await result(await handleUploadRequest(upload(polyglot), session("a"), deps));
    expect(r.status).toBe(201);
    const response = await handleFileRequest({ ctx: b.ctx.a }, r.body.media!.id, "original", deps);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toMatch(/default-src 'none'.*sandbox/);
    expect(Number(response.headers.get("content-length"))).toBe(polyglot.length);
    expect((await response.arrayBuffer()).byteLength).toBe(polyglot.length);
  });
});
