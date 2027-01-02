// T73 (QA) : envois refusés par les vrais adaptateurs HTTP de Next, sur un vrai
// serveur local : petits, gros, lents, abandonnés, sans taille annoncée,
// connexion gardée ouverte, et derrière un petit proxy qui relaie au fil de l'eau.
import { readdir } from "node:fs/promises";
import { Agent, createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import path from "node:path";
import { NodeNextRequest, NodeNextResponse } from "next/dist/server/base-http/node";
import { sendResponse } from "next/dist/server/send-response";
import { NextRequestAdapter, signalFromNodeResponse } from "next/dist/server/web/spec-extension/adapters/next-request";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { media } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { handleUploadRequest, SPACE_HEADER } from "./http";
import type { MediaServiceDeps } from "./import";
import { MAGIC, padded } from "./test-samples";

const KB = 1024;
const MB = KB * KB;
let b: Bench;
let deps: MediaServiceDeps;
let full = false;
let signedIn = true;
let server: Server;
let port = 0;
const unhandled: unknown[] = [];
const onUnhandled = (error: unknown) => void unhandled.push(error);

beforeEach(async () => {
  full = false;
  signedIn = true;
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
  vi.spyOn(console, "error").mockImplementation(() => {});
  b = await createBench();
  deps = {
    data: createDataAccess(b.handle.db),
    storageDir: b.deps.config.storageDir,
    tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }),
    diskReserve: { bytes: 1024 * MB, measure: async () => (full ? 0 : 5000 * MB) },
  };
  server = createServer(async (req, res) => {
    const nextReq = new NodeNextRequest(req);
    const nextRes = new NodeNextResponse(res);
    const request = NextRequestAdapter.fromNodeNextRequest(nextReq, signalFromNodeResponse(res));
    const session = { ctx: b.ctx.a, client: { id: b.ids.A }, user: { locale: "fr" } } as unknown as CurrentSession;
    await sendResponse(nextReq, nextRes, await handleUploadRequest(request, signedIn ? session : null, deps));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  process.off("unhandledRejection", onUnhandled);
  vi.restoreAllMocks();
  await b.close();
  expect(unhandled).toEqual([]);
});
afterAll(closeSharedDatabase);

const headers = (length?: number): Record<string, string> => ({
  host: "localhost:3000",
  origin: "http://localhost:3000",
  [SPACE_HEADER]: b.ids.A,
  ...(length === undefined ? {} : { "content-length": String(length) }),
});
interface Answer {
  status: number;
  error?: string;
  ms: number;
  socket: unknown;
  closes: boolean;
}
/** Envoie `body` par morceaux ; réponse lue en entier. */
function upload(body: Uint8Array, o: { agent?: Agent; length?: number | null; to?: number; pauseMs?: number; onSent?: (n: number) => void } = {}) {
  return new Promise<Answer>((resolve, reject) => {
    const start = Date.now();
    const req = httpRequest({
      port: o.to ?? port,
      host: "127.0.0.1",
      method: "POST",
      path: "/api/medias?nom=promo.mp4",
      agent: o.agent,
      headers: headers(o.length === null ? undefined : (o.length ?? body.length)),
    });
    req.setMaxListeners(0);
    let answered = false;
    req.on("response", (res: IncomingMessage) => {
      answered = true;
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (text += c));
      res.on("error", reject);
      res.on("end", () =>
        resolve({
          status: res.statusCode!,
          ...(JSON.parse(text) as { error?: string }),
          ms: Date.now() - start,
          socket: req.socket,
          closes: res.headers.connection === "close",
        }),
      );
    });
    req.on("error", (e) => (answered ? undefined : reject(e)));
    void (async () => {
      for (let at = 0; at < body.length && !answered && !req.destroyed; at += 256 * KB) {
        const ok = req.write(body.subarray(at, at + 256 * KB));
        o.onSent?.(at);
        if (o.pauseMs) await new Promise((r) => setTimeout(r, o.pauseMs));
        else if (!ok) await Promise.race([new Promise((r) => req.once("drain", r)), new Promise((r) => req.once("close", r)), new Promise((r) => setTimeout(r, 500))]);
      }
      if (!answered && (o.length === undefined || o.length === null || o.length <= body.length)) req.end();
    })();
  });
}
const storedFiles = async () =>
  (await readdir(b.deps.config.storageDir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name));
const nothingKept = async () => {
  expect(await b.handle.db.select().from(media)).toEqual([]);
  await vi.waitFor(async () => expect(await storedFiles()).toEqual([]));
};

describe("envois refusés, adaptateurs de Next", () => {
  it("connexion gardée : refus petit, envoi accepté, refus, envoi accepté sur la même connexion", async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const bad = padded(MAGIC.gif(), 700 * KB);
    const good = MAGIC.png();
    const answers: Answer[] = [];
    for (const body of [bad, good, bad, good]) answers.push(await upload(body, { agent }));
    expect(answers.map((a) => a.status)).toEqual([415, 201, 415, 201]);
    expect(new Set(answers.map((a) => a.socket)).size).toBe(1);
    expect(await b.handle.db.select().from(media)).toHaveLength(2);
    agent.destroy();
  }, 20_000);

  it("gros refus puis envoi normal avec le même agent : le second aboutit", async () => {
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const refused = await upload(padded(MAGIC.gif(), 30 * MB), { agent });
    expect(refused).toMatchObject({ status: 415, closes: true });
    expect(refused.ms).toBeLessThan(3000);
    expect((await upload(MAGIC.png(), { agent })).status).toBe(201);
    agent.destroy();
  }, 20_000);

  it.each([
    ["non connecté, petit", 50 * KB, 401],
    ["non connecté, gros", 20 * MB, 401],
    ["disque plein dès le début, petit", 900 * KB, 507],
    ["disque plein dès le début, gros", 20 * MB, 507],
    ["exactement 1 Mo", MB, 507],
    ["1 Mo et un octet", MB + 1, 507],
  ])("%s : message lu, vite", async (_l, size, status) => {
    signedIn = status !== 401;
    full = true;
    const answer = await upload(padded(MAGIC.mp4(), size));
    expect(answer.status).toBe(status);
    expect(answer.error).toBeTruthy();
    expect(answer.ms).toBeLessThan(3000);
    await nothingKept();
  }, 20_000);

  it("trop lourd annoncé (400 Mo) et taille non annoncée : message lu, vite", async () => {
    const tooBig = await upload(padded(MAGIC.mp4(), 8 * MB), { length: 400 * MB });
    expect(tooBig.status).toBe(413);
    expect(tooBig.ms).toBeLessThan(3000);
    const unknown = await upload(padded(MAGIC.gif(), 8 * MB), { length: null });
    expect(unknown.status).toBe(415);
    expect(unknown.ms).toBeLessThan(3000);
    await nothingKept();
  }, 20_000);

  it("envoi lent, ou arrêté net au milieu sans fermer : la réponse arrive quand même", async () => {
    full = true;
    const stalled = await upload(padded(MAGIC.mp4(), 100 * KB), { length: 900 * KB });
    expect(stalled.status).toBe(507);
    expect(stalled.ms).toBeLessThan(3500);
    const slow = await upload(padded(MAGIC.mp4(), 8 * MB), { pauseMs: 200 });
    expect(slow.status).toBe(507);
    expect(slow.ms).toBeLessThan(3000);
    await nothingKept();
  }, 20_000);

  it("envois abandonnés au milieu (avant, pendant et après le refus) : rien ne reste, le serveur répond toujours", async () => {
    for (const [content, size, sent, wait] of [
      [MAGIC.mp4(), 30 * MB, 3 * MB, 0],
      [MAGIC.gif(), 900 * KB, 300 * KB, 50],
      [MAGIC.gif(), 30 * MB, 3 * MB, 100],
      [MAGIC.mp4(), 900 * KB, 10, 20],
    ] as const) {
      await new Promise<void>((resolve) => {
        const socket = connect(port, "127.0.0.1");
        socket.on("error", () => {});
        socket.on("close", () => resolve());
        const head = Object.entries(headers(size)).map(([k, v]) => `${k}: ${v}\r\n`).join("");
        socket.write(`POST /api/medias?nom=x HTTP/1.1\r\n${head}\r\n`);
        socket.write(padded(content, sent < 1000 ? 1000 : sent), () => setTimeout(() => socket.destroy(), wait));
      });
    }
    await nothingKept();
    await new Promise((r) => setTimeout(r, 1800));
    expect((await upload(MAGIC.png())).status).toBe(201);
  }, 20_000);

  it("place épuisée en route, derrière un proxy qui relaie au fil de l'eau : 507 lisible, jamais 502", async () => {
    const proxy = createServer((req, res) => {
      const up = httpRequest({ host: "127.0.0.1", port, method: req.method, path: req.url, headers: req.headers });
      up.on("response", (r) => {
        res.writeHead(r.statusCode!, { "content-type": "application/json" });
        r.on("error", () => res.destroy());
        r.pipe(res);
      });
      up.on("error", () => {
        if (!res.headersSent) res.writeHead(502).end("{}");
      });
      req.pipe(up);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    for (let i = 0; i < 5; i++) {
      full = false;
      const answer = await upload(padded(MAGIC.mp4(), 100 * MB), { to: (proxy.address() as AddressInfo).port, onSent: (n) => n > 20 * MB && (full = true) });
      expect(answer.status).toBe(507);
      expect(answer.error).toContain("Votre fichier n'est pas en cause");
    }
    proxy.closeAllConnections();
    await new Promise((r) => proxy.close(r));
    await nothingKept();
  }, 40_000);
});
