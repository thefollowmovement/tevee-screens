// QA T14f — capture bornée pendant le téléchargement : cas limites que les
// tests du développeur ne couvrent pas.
// - Content-Length non numérique / démesuré / avec signe ;
// - flux qui casse en cours de lecture (sous la limite) : nouvel essai, puis
//   erreur réseau classique (jamais « trop lourd ») ;
// - vrai serveur HTTP local (fetch réel) : flux sans fin coupé et connexion
//   libérée côté serveur ; corps qui n'arrive jamais : délai respecté.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_SCREENSHOT_BYTES } from "@/server/storage";
import {
  XiboResponseTooLargeError,
  XiboTimeoutError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
} from "./errors";
import { createXiboClient } from "./index";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CHUNK = 64 * 1024;
const LIMIT = 256 * 1024; // limite réduite pour les faux flux (même code)

interface Probe {
  pulled: number;
  cancelled: boolean;
  calls: number;
}

/** Faux Xibo : token puis image servie par morceaux, en-têtes au choix, panne éventuelle. */
function fakeXibo(opts: {
  total: number;
  contentLength?: string;
  /** Lève une erreur après ce nombre d'octets, pour les `failCalls` premiers appels. */
  failAfter?: number;
  failCalls?: number;
}): { fetch: typeof fetch; probe: Probe } {
  const probe: Probe = { pulled: 0, cancelled: false, calls: 0 };
  const fakeFetch: typeof fetch = async (input) => {
    if (String(input).endsWith("/authorize/access_token")) return Response.json({ access_token: "jeton", expires_in: 3600 });
    probe.calls++;
    const call = probe.calls;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (opts.failAfter !== undefined && call <= (opts.failCalls ?? Infinity) && sent >= opts.failAfter) {
            controller.error(new TypeError("terminated"));
            return;
          }
          if (sent >= opts.total) {
            controller.close();
            return;
          }
          const size = Math.min(CHUNK, opts.total - sent);
          const chunk = new Uint8Array(size);
          if (sent === 0) chunk.set(PNG_SIGNATURE.slice(0, size));
          sent += size;
          probe.pulled = sent;
          controller.enqueue(chunk);
        },
        cancel() {
          probe.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const headers = new Headers({ "Content-Type": "image/png" });
    if (opts.contentLength !== undefined) headers.set("Content-Length", opts.contentLength);
    return new Response(stream, { status: 200, headers });
  };
  return { fetch: fakeFetch, probe };
}

const client = (fetchImpl: typeof fetch, extra: { retries?: number; timeoutMs?: number; url?: string } = {}) =>
  createXiboClient({
    url: extra.url ?? "http://localhost:4010",
    clientId: "a",
    clientSecret: "secret-de-test-t14f-qa",
    fetch: fetchImpl,
    retries: extra.retries ?? 2,
    retryBaseDelayMs: 1,
    ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
  });

describe("QA T14f — Content-Length inhabituel", () => {
  it.each([
    ["non numérique", "abc"],
    ["notation scientifique", "1e9"],
    ["négatif", "-5"],
    ["avec signe +", `+${LIMIT * 10}`],
    ["hexadécimal", "0x10"],
    ["deux valeurs", `${LIMIT * 10}, ${LIMIT * 10}`],
    ["vide", ""],
  ])("%s, corps trop lourd : ignoré, lecture coupée juste après la limite", async (_label, contentLength) => {
    const fake = fakeXibo({ total: LIMIT * 10, contentLength });
    const error = await client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(fake.probe.cancelled).toBe(true);
    expect(fake.probe.pulled).toBeLessThanOrEqual(LIMIT + CHUNK);
    expect(fake.probe.calls).toBe(1);
  });

  it.each([["non numérique", "abc"], ["négatif", "-5"], ["notation scientifique", "1e9"]])(
    "%s, corps sous la limite : image acceptée en entier",
    async (_label, contentLength) => {
      const fake = fakeXibo({ total: LIMIT - 10, contentLength });
      const image = await client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT });
      expect(image.data.length).toBe(LIMIT - 10);
      expect([...image.data.slice(0, 8)]).toEqual(PNG_SIGNATURE);
    },
  );

  it("Content-Length démesuré (plus grand que Number.MAX_SAFE_INTEGER) : refus d'emblée, rien lu", async () => {
    const fake = fakeXibo({ total: LIMIT * 2, contentLength: "99999999999999999999999999" });
    const error = await client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(fake.probe.pulled).toBe(0);
    expect(fake.probe.calls).toBe(1);
  });

  it("Content-Length avec espaces autour (« 20000000 ») : refus d'emblée", async () => {
    const fake = fakeXibo({ total: LIMIT * 2, contentLength: ` ${LIMIT + 1} ` });
    const error = await client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(fake.probe.pulled).toBe(0);
  });

  it("l'erreur « trop lourd » est une réponse inattendue (même famille qu'avant), sans le contenu", async () => {
    const fake = fakeXibo({ total: LIMIT * 3 });
    const error = (await client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }).catch((e: unknown) => e)) as Error;
    expect(error).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(error.message).not.toContain("jeton");
    expect(error.message).not.toContain("secret-de-test");
  });
});

describe("QA T14f — flux qui casse pendant la lecture (sous la limite)", () => {
  it("coupure au 1er essai : nouvel essai (GET), image du 2e essai acceptée", async () => {
    const fake = fakeXibo({ total: LIMIT - 1, failAfter: CHUNK, failCalls: 1 });
    const image = await client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT });
    expect(image.data.length).toBe(LIMIT - 1);
    expect(fake.probe.calls).toBe(2);
  });

  it("coupure à chaque essai : erreur « injoignable » après les essais prévus, jamais « trop lourd »", async () => {
    const fake = fakeXibo({ total: LIMIT - 1, failAfter: CHUNK });
    const error = await client(fake.fetch, { retries: 2 }).getScreenshot(1, { maxBytes: LIMIT }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(fake.probe.calls).toBe(3);
  });

  it("trop lourd n'est jamais réessayé, même avec beaucoup d'essais autorisés", async () => {
    const fake = fakeXibo({ total: LIMIT * 4 });
    const error = await client(fake.fetch, { retries: 5 }).getScreenshot(1, { maxBytes: LIMIT }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(fake.probe.calls).toBe(1);
  });
});

// --- Vrai serveur HTTP local (fetch réel de Node) ------------------------------

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

interface ServerProbe {
  written: number;
  closed: boolean;
  closedAt: number;
}

/** Serveur local : token, puis image « sans fin » en morceaux (chunked) ou en-têtes puis silence. */
async function localXibo(mode: "endless" | "stall" | "announcedTooBig"): Promise<{ url: string; probe: ServerProbe }> {
  const probe: ServerProbe = { written: 0, closed: false, closedAt: 0 };
  server = createServer((req, res) => {
    if (req.url?.includes("/authorize/access_token")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "jeton", expires_in: 3600 }));
      return;
    }
    res.on("close", () => {
      probe.closed = true;
      probe.closedAt = Date.now();
    });
    if (mode === "announcedTooBig") {
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(MAX_SCREENSHOT_BYTES + 1) });
      res.write(Buffer.from(PNG_SIGNATURE));
      probe.written += 8;
      return; // le reste n'arrive jamais : le client doit refuser sans attendre
    }
    res.writeHead(200, { "Content-Type": "image/png" });
    if (mode === "stall") {
      res.write(Buffer.from(PNG_SIGNATURE));
      return; // plus rien : seul le délai maximal peut libérer l'appel
    }
    const chunk = Buffer.alloc(CHUNK, 1);
    const pump = () => {
      while (!res.destroyed && probe.written < MAX_SCREENSHOT_BYTES * 20) {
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
  // Adresse réellement annoncée par le serveur (port choisi par le système).
  const { address, port } = server.address() as AddressInfo;
  const url = new URL("http://localhost/");
  url.hostname = address;
  url.port = String(port);
  return { url: url.origin, probe };
}

describe("QA T14f — vrai serveur HTTP local", () => {
  it("flux sans fin (sans Content-Length) : coupé, connexion fermée, le serveur n'a pas tout envoyé", async () => {
    const { url, probe } = await localXibo("endless");
    const started = Date.now();
    const error = await client(fetch, { url, retries: 2, timeoutMs: 10_000 })
      .getScreenshot(1, { maxBytes: MAX_SCREENSHOT_BYTES })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(Date.now() - started).toBeLessThan(8_000);
    // La connexion est libérée (le serveur voit la fermeture) et il n'a pas pu
    // pousser les 200 Mo prévus (seulement ce que les tampons ont absorbé).
    await new Promise((r) => setTimeout(r, 200));
    expect(probe.closed).toBe(true);
    expect(probe.written).toBeLessThan(MAX_SCREENSHOT_BYTES * 5);
  });

  it("Content-Length trop grand, corps jamais envoyé : refus immédiat (pas d'attente du délai)", async () => {
    const { url, probe } = await localXibo("announcedTooBig");
    const started = Date.now();
    const error = await client(fetch, { url, timeoutMs: 10_000 })
      .getScreenshot(1, { maxBytes: MAX_SCREENSHOT_BYTES })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(Date.now() - started).toBeLessThan(3_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(probe.closed).toBe(true);
  });

  it("en-têtes puis silence : délai maximal respecté pendant la lecture bornée (pas de blocage)", async () => {
    const { url } = await localXibo("stall");
    const started = Date.now();
    const error = await client(fetch, { url, retries: 0, timeoutMs: 400 })
      .getScreenshot(1, { maxBytes: MAX_SCREENSHOT_BYTES })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboTimeoutError);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
