// T14k (reprise T14f) : la limite `maxBytes` s'applique aussi au corps des
// réponses d'erreur. Un corps d'erreur trop lourd n'est jamais lu en entier
// (lecture abandonnée, flux annulé) ; l'appel échoue quand même avec l'erreur
// typée du code HTTP d'origine (introuvable, refusé, indisponible…).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  XiboAuthError,
  XiboNotFoundError,
  XiboResponseTooLargeError,
  XiboUnavailableError,
  XiboValidationError,
} from "./errors";
import { createXiboClient } from "./index";

const CHUNK = 64 * 1024;
const LIMIT = 256 * 1024;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

interface Probe {
  /** Octets du corps d'erreur réellement tirés du flux, par appel. */
  pulled: number[];
  cancelled: number;
  calls: number;
  tokens: number;
}

interface Step {
  status: number;
  /** Taille du corps d'erreur (rempli de « x », commence par un JSON qui ne se ferme jamais). */
  total?: number;
  contentLength?: string;
  /** Corps court (réponse normale). */
  body?: BodyInit;
  contentType?: string;
}

/** Faux Xibo : token, puis une réponse par appel selon `steps` (la dernière se répète). */
function fakeXibo(steps: Step[]): { fetch: typeof fetch; probe: Probe } {
  const probe: Probe = { pulled: [], cancelled: 0, calls: 0, tokens: 0 };
  const fakeFetch: typeof fetch = async (input) => {
    if (String(input).endsWith("/authorize/access_token")) {
      probe.tokens++;
      return Response.json({ access_token: `jeton-${probe.tokens}`, expires_in: 3600 });
    }
    const step = steps[Math.min(probe.calls, steps.length - 1)]!;
    const index = probe.calls++;
    probe.pulled[index] = 0;
    const headers = new Headers({ "Content-Type": step.contentType ?? "application/json" });
    if (step.contentLength !== undefined) headers.set("Content-Length", step.contentLength);
    if (step.total === undefined) return new Response(step.body ?? null, { status: step.status, headers });
    const prefix = new TextEncoder().encode('{"error":{"message":"');
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (sent >= step.total!) {
            controller.close();
            return;
          }
          const chunk = new Uint8Array(Math.min(CHUNK, step.total! - sent)).fill(0x78);
          if (sent === 0) chunk.set(prefix.slice(0, chunk.length));
          sent += chunk.length;
          probe.pulled[index] = sent;
          controller.enqueue(chunk);
        },
        cancel() {
          probe.cancelled++;
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(stream, { status: step.status, headers });
  };
  return { fetch: fakeFetch, probe };
}

const client = (fetchImpl: typeof fetch, extra: { retries?: number; url?: string; timeoutMs?: number } = {}) =>
  createXiboClient({
    url: extra.url ?? "http://localhost:4010",
    clientId: "a",
    clientSecret: "secret-de-test-t14k",
    fetch: fetchImpl,
    retries: extra.retries ?? 2,
    retryBaseDelayMs: 1,
    ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
  });

const fail = (promise: Promise<unknown>) => promise.then(() => undefined, (e: unknown) => e as Error & { status?: number });

describe("maxBytes et réponses d'erreur", () => {
  it.each([
    [404, XiboNotFoundError],
    [400, XiboValidationError],
    [403, XiboAuthError],
  ])("%i avec un corps sans fin : lecture coupée juste après la limite, erreur du code HTTP", async (status, ErrorType) => {
    const fake = fakeXibo([{ status, total: LIMIT * 20 }]);
    const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(ErrorType);
    expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(error?.status).toBe(status);
    expect(error?.message).toContain("Détail de Xibo trop long");
    expect(fake.probe.cancelled).toBe(1);
    expect(fake.probe.pulled[0]).toBeLessThanOrEqual(LIMIT + CHUNK);
    expect(fake.probe.calls).toBe(1);
  });

  it("Content-Length d'erreur trop grand : refus d'emblée, rien lu, erreur du code HTTP", async () => {
    const fake = fakeXibo([{ status: 404, total: LIMIT * 4, contentLength: String(LIMIT * 4) }]);
    const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error?.status).toBe(404);
    expect(fake.probe.pulled[0]).toBe(0);
    expect(fake.probe.cancelled).toBe(1);
  });

  it("5xx trop lourd à chaque essai : nouveaux essais comme avant, puis « indisponible » avec le code, jamais tout lu", async () => {
    const fake = fakeXibo([{ status: 503, total: LIMIT * 20 }]);
    const error = await fail(client(fake.fetch, { retries: 2 }).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(error?.status).toBe(503);
    expect(error?.message).toContain("503");
    expect(fake.probe.calls).toBe(3);
    for (const pulled of fake.probe.pulled) expect(pulled).toBeLessThanOrEqual(LIMIT + CHUNK);
  });

  it("401 avec un corps trop lourd : un nouveau token est demandé, puis l'image arrive", async () => {
    const fake = fakeXibo([
      { status: 401, total: LIMIT * 20 },
      { status: 200, body: PNG, contentType: "image/png" },
    ]);
    const image = await client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT });
    expect([...image.data]).toEqual([...PNG]);
    expect(fake.probe.tokens).toBe(2);
    expect(fake.probe.pulled[0]).toBeLessThanOrEqual(LIMIT + CHUNK);
  });

  it("corps d'erreur sous la limite : le message de Xibo est toujours lu (comportement inchangé)", async () => {
    const fake = fakeXibo([{ status: 404, body: JSON.stringify({ error: { message: "Display not found" } }) }]);
    const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error).toMatchObject({ xiboMessage: "Display not found" });
    expect(error?.message).not.toContain("trop long");
  });

  it("réponse réussie trop lourde : toujours « trop lourd » (inchangé)", async () => {
    const fake = fakeXibo([{ status: 200, total: LIMIT * 4, contentType: "image/png" }]);
    const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
  });
});

// --- Vrai serveur HTTP local (fetch réel de Node) ------------------------------

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

/** Serveur local : token, puis une erreur 404 dont le corps ne s'arrête jamais. */
async function endlessErrorServer(): Promise<{ url: string; probe: { written: number; closed: boolean } }> {
  const probe = { written: 0, closed: false };
  server = createServer((req, res) => {
    if (req.url?.includes("/authorize/access_token")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "jeton", expires_in: 3600 }));
      return;
    }
    res.on("close", () => {
      probe.closed = true;
    });
    res.writeHead(404, { "Content-Type": "text/html" });
    const chunk = Buffer.alloc(CHUNK, 0x78);
    const pump = () => {
      while (!res.destroyed && probe.written < LIMIT * 2000) {
        probe.written += chunk.length;
        if (!res.write(chunk)) {
          res.once("drain", pump);
          return;
        }
      }
      if (!res.destroyed) res.end();
    };
    pump();
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const { address, port } = server.address() as AddressInfo;
  const url = new URL("http://localhost/");
  url.hostname = address;
  url.port = String(port);
  return { url: url.origin, probe };
}

describe("maxBytes et réponses d'erreur — vrai serveur HTTP local", () => {
  it("404 au corps sans fin : erreur « introuvable » rapide, connexion fermée, le serveur n'a pas tout envoyé", async () => {
    const { url, probe } = await endlessErrorServer();
    const started = Date.now();
    const error = await fail(client(fetch, { url, timeoutMs: 10_000 }).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error?.status).toBe(404);
    expect(Date.now() - started).toBeLessThan(8_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(probe.closed).toBe(true);
    expect(probe.written).toBeLessThan(LIMIT * 200);
  });
});
