// T73 : refus pendant l'envoi d'un fichier. Vraie connexion HTTP et client qui,
// comme un navigateur, ne lit la réponse qu'une fois son envoi fini ou coupé.
// Puis : message juste quand la base, pleine elle aussi, garde la ligne.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as NodeWebStream } from "node:stream/web";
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
let full = false;
beforeEach(async () => {
  full = false;
  vi.spyOn(console, "error").mockImplementation(() => {});
  b = await createBench();
  deps = {
    data: createDataAccess(b.handle.db),
    storageDir: b.deps.config.storageDir,
    tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }),
    diskReserve: { bytes: 1024 * MB, measure: async () => (full ? 0 : 5000 * MB) },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b.close();
});
afterAll(closeSharedDatabase);

const session = (locale = "fr") =>
  ({ ctx: b.ctx.a, client: { id: b.ids.A }, user: { locale } }) as unknown as CurrentSession;
const request = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost:3000/api/medias?nom=promo.mp4", {
    method: "POST",
    headers: { ...headers, host: "localhost:3000", origin: "http://localhost:3000", [SPACE_HEADER]: b.ids.A },
    body,
    duplex: "half",
  } as RequestInit);

describe("refus en cours d'envoi", () => {
  let server: Server;
  let port = 0;
  beforeEach(async () => {
    server = createServer(async (req: IncomingMessage, res) => {
      // Comme Next : corps = la requête Node, en-têtes recopiés, réponse écrite au fil de l'eau.
      const response = await handleUploadRequest(request(req, req.headers as Record<string, string>), session(), deps);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      Readable.fromWeb(response.body as NodeWebStream).pipe(res);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });
  afterEach(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));

  /** Envoie tout ; ne lit qu'après la fin de l'envoi ou la fermeture par le serveur. */
  function slowReader(body: Uint8Array, onSent?: (bytes: number) => void) {
    return new Promise<{ ms: number; text: string; sentAll: boolean }>((resolve) => {
      const start = Date.now();
      const socket = connect(port, "127.0.0.1");
      let text = "";
      let sent = 0;
      let sentAll = false;
      // Lue au fur et à mesure par Node : on retient seulement QUAND la connexion est rendue.
      socket.on("data", (chunk) => {
        text += chunk.toString();
        if (sentAll && text.includes("}")) socket.destroy();
      });
      socket.on("error", () => {});
      socket.on("close", () => resolve({ ms: Date.now() - start, text, sentAll }));
      socket.write(`POST /x HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n`);
      const push = () => {
        if (socket.destroyed) return;
        if (sent >= body.length) {
          sentAll = true;
          return;
        }
        const part = body.subarray(sent, sent + 256 * 1024);
        sent += part.length;
        onSent?.(sent);
        if (socket.write(part)) setImmediate(push);
        else socket.once("drain", push);
      };
      push();
    });
  }

  it("place épuisée en route (gros fichier) : réponse entière, connexion rendue en moins de 3 s (6 s avant)", async () => {
    const { ms, text, sentAll } = await slowReader(padded(MAGIC.mp4(), 120 * MB), () => (full = true));
    expect(text).toMatch(/^HTTP\/1\.1 507 /);
    expect(text).toContain("Votre fichier n'est pas en cause");
    expect(sentAll).toBe(false);
    expect(ms).toBeLessThan(3000);
    expect(await b.handle.db.select().from(media)).toEqual([]);
  }, 20_000);

  it("petit fichier refusé : envoi reçu jusqu'au bout, réponse lue normalement, connexion gardée", async () => {
    const { text, sentAll } = await slowReader(padded(MAGIC.gif(), 900 * 1024));
    expect(text).toMatch(/^HTTP\/1\.1 415 /);
    expect(text).not.toMatch(/connection: close/i);
    expect(sentAll).toBe(true);
  }, 20_000);
});

it("refus : réponse complète tout de suite, fin 0,5 s plus tard (un proxy a le temps de la lire), même en anglais", async () => {
  full = true;
  const big = { "content-length": String(40 * MB) };
  const response = await handleUploadRequest(request(chunkedStream(padded(MAGIC.mp4(), 40 * MB), MB).stream, big), session("en"), deps);
  expect(response.status).toBe(507);
  expect(response.headers.get("connection")).toBe("close");
  const reader = response.body!.getReader();
  const start = Date.now();
  const first = JSON.parse(new TextDecoder().decode((await reader.read()).value)) as { error: string };
  expect(first.error).toContain("Your file isn't the problem");
  expect((await reader.read()).done).toBe(true);
  expect(Date.now() - start).toBeGreaterThanOrEqual(400);
});

describe("base pleine juste après la création de la ligne", () => {
  const noSpace = () => Object.assign(new Error("could not extend file"), { code: "53100" });

  it.each([
    ["la ligne est effacée", false, noSpace, 507],
    ["la ligne ne peut pas être effacée", true, noSpace, 507],
    ["la base s'arrête", true, () => Object.assign(new Error("connexion fermée"), { code: "ECONNRESET" }), 500],
  ] as const)("%s : le message ne dit jamais que rien n'a été enregistré", async (_label, rowStays, failure, status) => {
    const { data } = deps;
    deps.data = {
      ...data,
      jobs: { ...data.jobs, create: async () => Promise.reject(failure()) },
      media: rowStays ? { ...data.media, delete: async () => Promise.reject(failure()) } : data.media,
    };
    for (const locale of ["fr", "en"]) {
      const response = await handleUploadRequest(request(MAGIC.png()), session(locale), deps);
      expect(response.status).toBe(status);
      const { error } = (await response.json()) as { error: string };
      expect(error).toContain(locale === "fr" ? "l'envoi n'a pas abouti" : "the upload didn't go through");
      expect(error).not.toMatch(/enregistré|saved|53100|base/i);
    }
    expect(await b.handle.db.select().from(media)).toHaveLength(rowStays ? 2 : 0);
  });
});
