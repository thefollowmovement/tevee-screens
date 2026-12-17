// QA T66 : envoi d'un fichier, disque plein — vraie connexion HTTP, isolation,
// ordre des refus. La mesure est injectée : le vrai disque n'est jamais rempli.
import { readdir } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { media } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { handleUploadRequest, SPACE_HEADER } from "./http";
import type { MediaServiceDeps } from "./import";
import { chunkedStream, MAGIC, padded } from "./test-samples";

const MB = 1024 * 1024;
let b: Bench;
let deps: MediaServiceDeps;
let free: number;
const measure = vi.fn(async () => free);
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  measure.mockClear();
  b = await createBench();
  free = 5000 * MB;
  deps = {
    data: createDataAccess(b.handle.db),
    storageDir: b.deps.config.storageDir,
    tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }),
    diskReserve: { bytes: 1024 * MB, measure },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b.close();
});
afterAll(closeSharedDatabase);

const session = (who: "a" | "b") =>
  ({ ctx: b.ctx[who], client: { id: who === "a" ? b.ids.A : b.ids.B }, user: { locale: "fr" } }) as unknown as CurrentSession;

function post(body: Uint8Array, options: { who?: "a" | "b" | null; space?: string; origin?: string; length?: number } = {}) {
  const who = options.who === undefined ? "a" : options.who;
  const request = new Request("http://localhost:3000/api/medias?nom=menu.png", {
    method: "POST",
    headers: {
      host: "localhost:3000",
      origin: options.origin ?? "http://localhost:3000",
      [SPACE_HEADER]: options.space ?? (who === "b" ? b.ids.B : b.ids.A),
      "content-length": String(options.length ?? body.length),
    },
    body: chunkedStream(body, MB).stream,
    duplex: "half",
  } as RequestInit);
  return handleUploadRequest(request, who ? session(who) : null, deps);
}

describe("QA : ordre des refus et isolation", () => {
  it("disque plein : un inconnu, un autre site ou l'espace d'un autre client n'apprennent rien de l'état du disque", async () => {
    free = 0;
    expect((await post(MAGIC.png(), { who: null })).status).toBe(401);
    expect((await post(MAGIC.png(), { origin: "https://autre.example.com" })).status).toBe(403);
    expect((await post(MAGIC.png(), { space: b.ids.B })).status).toBe(409);
    expect(measure).not.toHaveBeenCalled();
    // Trop lourd de toute façon : c'est bien ce motif-là qui est donné.
    expect((await post(MAGIC.png(), { length: 400 * MB })).status).toBe(413);
  });

  it("refus pour un client : ses fichiers déjà là et ceux de l'autre client restent ; l'envoi repart quand la place revient", async () => {
    expect((await post(padded(MAGIC.png(), 100))).status).toBe(201);
    expect((await post(padded(MAGIC.png(), 100), { who: "b" })).status).toBe(201);
    const folder = path.join(deps.storageDir, "media");
    const before = (await readdir(folder)).sort();
    free = 10 * MB;
    expect((await post(padded(MAGIC.png(), 200))).status).toBe(507);
    expect((await readdir(folder)).sort()).toEqual(before);
    expect((await b.handle.db.select().from(media)).map((m) => m.clientId).sort()).toEqual([b.ids.A, b.ids.B].sort());
    free = 5000 * MB;
    expect((await post(padded(MAGIC.png(), 200))).status).toBe(201);
  });

  it("taille annoncée mensongère (10 octets, 40 Mo reçus) : la réserve reste gardée", async () => {
    free = 1030 * MB;
    measure.mockImplementationOnce(async () => free).mockImplementation(async () => 1000 * MB);
    expect((await post(padded(MAGIC.mp4(), 40 * MB), { length: 10 })).status).toBe(507);
    expect(await readdir(path.join(deps.storageDir, "media", "incoming"))).toEqual([]);
  });
});

describe("QA : vraie connexion HTTP", () => {
  let server: Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? (server.closeAllConnections(), server.close(() => r())) : r())));

  it("40 Mo refusés avant lecture : la réponse 507 arrive entière au client qui envoie encore", async () => {
    free = 0;
    server = createServer(async (req, res) => {
      const request = new Request(new URL(req.url ?? "/", "http://localhost:3000"), {
        method: "POST",
        headers: { ...(req.headers as Record<string, string>), host: "localhost:3000", origin: "http://localhost:3000", [SPACE_HEADER]: b.ids.A },
        body: Readable.toWeb(req) as ReadableStream,
        duplex: "half",
      } as RequestInit);
      const response = await handleUploadRequest(request, session("a"), deps);
      res.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    const url = new URL("/api/medias?nom=promo.mp4", "http://127.0.0.1");
    url.port = String(port);
    const response = await fetch(url, { method: "POST", body: padded(MAGIC.mp4(), 40 * MB) as BodyInit });
    expect(response.status).toBe(507);
    expect(((await response.json()) as { error: string }).error).toContain("Votre fichier n'est pas en cause");
  }, 30_000);
});
