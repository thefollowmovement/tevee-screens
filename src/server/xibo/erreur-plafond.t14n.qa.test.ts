// QA T14n : cas limites du plafond par défaut (64 Kio) du corps d'une réponse
// d'ERREUR de Xibo, et bout en bout contre le Xibo simulé (pannes injectées).
// URL locales uniquement ; aucun vrai Xibo.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  XiboAuthError,
  XiboNotFoundError,
  XiboRedirectError,
  XiboResponseTooLargeError,
  XiboUnavailableError,
} from "./errors";
import { MAX_ERROR_BODY_BYTES, XiboHttp } from "./http";
import { demarrerBanc, SECRET_DE_TEST, type Banc } from "./test-utils";

const KIB = 1024;
const SECRET = "Qa7-secret-t14n-qa-Lm";
const URL_LOCALE = "http://localhost:4010";

type Err = Error & { status?: number; xiboMessage?: string; resultatIncertain?: boolean };
const fail = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e as Err,
  );

interface Probe {
  pulled: number[];
  cancelled: number;
  calls: number;
  tokens: number;
}

/** Flux d'octets : `bytes` découpé en morceaux de `chunk` octets, tirés un à un. */
function chunkedStream(bytes: Uint8Array, chunk: number, onPull: (sent: number) => void, onCancel: () => void) {
  let sent = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (sent >= bytes.length) {
          controller.close();
          return;
        }
        const part = bytes.slice(sent, Math.min(sent + chunk, bytes.length));
        sent += part.length;
        onPull(sent);
        controller.enqueue(part);
      },
      cancel() {
        onCancel();
      },
    },
    { highWaterMark: 0 },
  );
}

interface FakeResponse {
  status: number;
  body: Uint8Array | string;
  chunk?: number;
  contentLength?: string;
  headers?: Record<string, string>;
}

/** Faux Xibo : `token` (défaut : token valide) puis une réponse par appel (la dernière se répète). */
function fakeXibo(responses: FakeResponse[], token?: FakeResponse[]): { fetch: typeof fetch; probe: Probe } {
  const probe: Probe = { pulled: [], cancelled: 0, calls: 0, tokens: 0 };
  const build = (r: FakeResponse, index: number | undefined) => {
    const bytes = typeof r.body === "string" ? new TextEncoder().encode(r.body) : r.body;
    const headers = new Headers({ "Content-Type": "application/json", ...r.headers });
    if (r.contentLength !== undefined) headers.set("Content-Length", r.contentLength);
    const stream = chunkedStream(
      bytes,
      r.chunk ?? 16 * KIB,
      (sent) => {
        if (index !== undefined) probe.pulled[index] = sent;
      },
      () => probe.cancelled++,
    );
    return new Response(stream, { status: r.status, headers });
  };
  const fakeFetch: typeof fetch = async (input) => {
    if (String(input).endsWith("/authorize/access_token")) {
      probe.tokens++;
      if (token) return build(token[Math.min(probe.tokens - 1, token.length - 1)]!, undefined);
      return Response.json({ access_token: `jeton-${probe.tokens}`, expires_in: 3600 });
    }
    const r = responses[Math.min(probe.calls, responses.length - 1)]!;
    const index = probe.calls++;
    probe.pulled[index] = 0;
    return build(r, index);
  };
  return { fetch: fakeFetch, probe };
}

const http = (fetchImpl: typeof fetch, extra: { retries?: number; url?: string; timeoutMs?: number } = {}) =>
  new XiboHttp({
    url: extra.url ?? URL_LOCALE,
    clientId: "a",
    clientSecret: SECRET,
    fetch: fetchImpl,
    retries: extra.retries ?? 0,
    retryBaseDelayMs: 1,
    timeoutMs: extra.timeoutMs ?? 5_000,
  });

/** Corps d'erreur JSON valide d'exactement `size` octets. */
function exactErrorBody(size: number, message: string): string {
  const base = JSON.stringify({ error: { message }, pad: "" });
  return JSON.stringify({ error: { message }, pad: "p".repeat(size - Buffer.byteLength(base)) });
}

/** JSON d'erreur ouvert puis « x » à l'infini (tronqué à `size`). */
const heavyError = (size: number) => `{"error":{"message":"${"x".repeat(size)}`;

describe("QA T14n — corps d'erreur en morceaux, Content-Length absent ou mensonger", () => {
  it("morceaux de 3 octets qui franchissent 64 Kio : lecture abandonnée juste après la limite", async () => {
    const fake = fakeXibo([{ status: 500, body: heavyError(200 * KIB), chunk: 3 }]);
    const error = await fail(http(fake.fetch).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(500);
    expect(error?.message).toContain("Détail de Xibo trop long\u00a0: non lu.");
    expect(fake.probe.cancelled).toBe(1);
    expect(fake.probe.pulled[0]).toBeGreaterThan(MAX_ERROR_BODY_BYTES);
    expect(fake.probe.pulled[0]).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + 3);
  });

  it("exactement 64 Kio en morceaux de 7 octets (dernier plus court) : lu, message de Xibo repris", async () => {
    const body = exactErrorBody(MAX_ERROR_BODY_BYTES, "Layout locked");
    const fake = fakeXibo([{ status: 409, body, chunk: 7 }]);
    const error = await fail(http(fake.fetch).request("GET", "/layout"));
    expect(error?.status).toBe(409);
    expect(error?.xiboMessage).toBe("Layout locked");
    expect(fake.probe.cancelled).toBe(0);
  });

  it.each(["10", "0", "65536"])(
    "Content-Length mensonger (%s) plus petit que le vrai corps de 200 Kio : plafond appliqué quand même",
    async (announced) => {
      const fake = fakeXibo([{ status: 404, body: heavyError(200 * KIB), contentLength: announced }]);
      const error = await fail(http(fake.fetch).request("GET", "/display/1"));
      expect(error).toBeInstanceOf(XiboNotFoundError);
      expect(error?.message).toContain("Détail de Xibo trop long");
      expect(fake.probe.pulled[0]).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + 16 * KIB);
      expect(fake.probe.cancelled).toBe(1);
    },
  );

  it.each(["abc", "-5", "1e9", "70000, 70000", ""])(
    "Content-Length illisible (« %s ») sur un corps de 200 Kio : le flux reste plafonné",
    async (announced) => {
      const fake = fakeXibo([{ status: 500, body: heavyError(200 * KIB), contentLength: announced }]);
      const error = await fail(http(fake.fetch).request("GET", "/display"));
      expect(error).toBeInstanceOf(XiboUnavailableError);
      expect(error?.message).toContain("Détail de Xibo trop long");
      expect(fake.probe.pulled[0]).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + 16 * KIB);
    },
  );

  it("Content-Length annoncé énorme sur un petit corps d'erreur : refusé sans lecture, mais le code HTTP compte", async () => {
    const fake = fakeXibo([
      { status: 404, body: JSON.stringify({ error: { message: "Display not found" } }), contentLength: "999999999" },
    ]);
    const error = await fail(http(fake.fetch).request("GET", "/display/1"));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(error?.status).toBe(404);
    expect(error?.xiboMessage).toBeUndefined();
    expect(fake.probe.pulled[0]).toBe(0);
  });

  it("réponse réussie de 1 Mio en petits morceaux, sans maxBytes : lue en entier (jamais plafonnée)", async () => {
    const items = [{ displayId: 1, display: "y".repeat(1024 * KIB) }];
    const fake = fakeXibo([{ status: 200, body: JSON.stringify(items), chunk: 4 * KIB }]);
    const { data } = await http(fake.fetch).request<typeof items>("GET", "/display");
    expect(data[0]!.display.length).toBe(1024 * KIB);
    expect(fake.probe.cancelled).toBe(0);
  });

  it("réponse réussie de 100 Kio avec Content-Length annoncé, sans maxBytes : lue en entier", async () => {
    const body = JSON.stringify([{ displayId: 1, display: "z".repeat(100 * KIB) }]);
    const fake = fakeXibo([{ status: 200, body, contentLength: String(Buffer.byteLength(body)) }]);
    const { data } = await http(fake.fetch).request<{ display: string }[]>("GET", "/display");
    expect(data[0]!.display.length).toBe(100 * KIB);
  });

  it("maxBytes explicite sur une réponse réussie trop lourde : toujours « trop lourde » (inchangé)", async () => {
    const fake = fakeXibo([{ status: 200, body: "x".repeat(10 * KIB) }]);
    const error = await fail(http(fake.fetch).request("GET", "/display", { maxBytes: KIB }));
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
  });
});

describe("QA T14n — autres méthodes et codes avec un corps d'erreur lourd", () => {
  it("PUT en 503 lourd : nouveaux essais (idempotent), chaque corps plafonné", async () => {
    const fake = fakeXibo([{ status: 503, body: heavyError(200 * KIB) }]);
    const error = await fail(http(fake.fetch, { retries: 2 }).request("PUT", "/playlist/{id}", { path: { id: 1 }, form: { name: "x" } }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(503);
    expect(fake.probe.calls).toBe(3);
    for (const pulled of fake.probe.pulled) expect(pulled).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + 16 * KIB);
  });

  it("DELETE en 500 lourd : un seul essai, résultat incertain, corps plafonné", async () => {
    const fake = fakeXibo([{ status: 500, body: heavyError(200 * KIB) }]);
    const error = await fail(http(fake.fetch, { retries: 2 }).request("DELETE", "/playlist/{id}", { path: { id: 1 } }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.resultatIncertain).toBe(true);
    expect(error?.message).toContain("Détail de Xibo trop long");
    expect(fake.probe.calls).toBe(1);
    expect(fake.probe.pulled[0]).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + 16 * KIB);
  });

  it("redirection 302 au corps lourd : erreur de redirection, corps plafonné (3xx = hors 2xx)", async () => {
    const fake = fakeXibo([{ status: 302, body: heavyError(200 * KIB), headers: { Location: "http://localhost/ailleurs" } }]);
    const error = await fail(http(fake.fetch).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboRedirectError);
    expect(fake.probe.pulled[0]).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + 16 * KIB);
  });

  it("422 lourd puis appel suivant normal : le client reste utilisable", async () => {
    const fake = fakeXibo([
      { status: 422, body: heavyError(200 * KIB) },
      { status: 200, body: "[]" },
    ]);
    const client = http(fake.fetch);
    const error = await fail(client.request("POST", "/playlist", { form: { name: "x" } }));
    expect(error?.status).toBe(422);
    const { data } = await client.request<unknown[]>("GET", "/playlist");
    expect(data).toEqual([]);
    expect(fake.probe.tokens).toBe(1);
  });
});

describe("QA T14n — demande de token elle-même en erreur lourde", () => {
  it.each([400, 401, 403])("%i lourd sur la demande de token : « identifiants refusés », un seul essai, corps plafonné", async (status) => {
    let pulled = 0;
    let cancelled = 0;
    const tokenFetch: typeof fetch = async (input) => {
      if (!String(input).endsWith("/authorize/access_token")) throw new Error("ne doit pas être appelé");
      const bytes = new TextEncoder().encode(heavyError(500 * KIB));
      return new Response(
        chunkedStream(bytes, 16 * KIB, (s) => (pulled = s), () => cancelled++),
        { status, headers: { "Content-Type": "application/json" } },
      );
    };
    const error = await fail(http(tokenFetch, { retries: 2 }).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboAuthError);
    expect(error?.message).toContain("identifiants");
    expect(pulled).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + 16 * KIB);
    expect(cancelled).toBe(1);
  });

  it("503 lourd sur la demande de token : nouveaux essais (toujours réessayable), puis « indisponible »", async () => {
    const fake = fakeXibo([{ status: 200, body: "[]" }], [{ status: 503, body: heavyError(200 * KIB) }]);
    const error = await fail(http(fake.fetch, { retries: 2 }).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(503);
    expect(fake.probe.tokens).toBe(3);
    expect(fake.probe.calls).toBe(0);
  });

  it("token réussi au corps de 100 Kio (champ en plus) : lu en entier, le token marche", async () => {
    const body = JSON.stringify({ access_token: "jeton-lourd", expires_in: 3600, extra: "e".repeat(100 * KIB) });
    const seen: string[] = [];
    const tokenFetch: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/authorize/access_token")) {
        return new Response(chunkedStream(new TextEncoder().encode(body), 4 * KIB, () => undefined, () => undefined), { status: 200 });
      }
      seen.push(new Headers(init?.headers).get("Authorization") ?? "");
      return Response.json([]);
    };
    await http(tokenFetch).request("GET", "/display");
    expect(seen).toEqual(["Bearer jeton-lourd"]);
  });
});

// --- Vrai serveur HTTP local : corps compressé ---------------------------------

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function compressedServer(respond: (path: string) => { status: number; encoding: "gzip" | "br"; body: Buffer }) {
  server = createServer((req, res) => {
    if (req.url?.includes("/authorize/access_token")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "jeton", expires_in: 3600 }));
      return;
    }
    const { status, encoding, body } = respond(req.url ?? "");
    const packed = encoding === "gzip" ? gzipSync(body) : brotliCompressSync(body);
    res
      .writeHead(status, { "Content-Type": "application/json", "Content-Encoding": encoding, "Content-Length": String(packed.length) })
      .end(packed);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const { address, port } = server.address() as AddressInfo;
  const url = new URL("http://localhost/");
  url.hostname = address;
  url.port = String(port);
  return url.origin;
}

describe("QA T14n — corps d'erreur compressé (vrai fetch de Node)", () => {
  it.each(["gzip", "br"] as const)(
    "500 %s : quelques Kio compressés, 20 Mio une fois décompressés → plafond sur le décompressé",
    async (encoding) => {
      const url = await compressedServer(() => ({ status: 500, encoding, body: Buffer.from(heavyError(20 * 1024 * KIB)) }));
      const started = Date.now();
      const error = await fail(http(fetch, { url }).request("GET", "/display"));
      expect(error).toBeInstanceOf(XiboUnavailableError);
      expect(error?.status).toBe(500);
      expect(error?.message).toContain("Détail de Xibo trop long");
      expect(Date.now() - started).toBeLessThan(4_000);
    },
  );

  it("404 gzip court : message de Xibo lu après décompression", async () => {
    const url = await compressedServer(() => ({
      status: 404,
      encoding: "gzip",
      body: Buffer.from(JSON.stringify({ error: { message: "Display not found 🥐" } })),
    }));
    const error = await fail(http(fetch, { url }).request("GET", "/display/1"));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error?.xiboMessage).toBe("Display not found 🥐");
  });

  it("200 gzip de 2 Mio décompressés, sans maxBytes : lu en entier", async () => {
    const items = [{ displayId: 1, display: "y".repeat(2 * 1024 * KIB) }];
    const url = await compressedServer(() => ({ status: 200, encoding: "gzip", body: Buffer.from(JSON.stringify(items)) }));
    const { data } = await http(fetch, { url }).request<typeof items>("GET", "/display");
    expect(data[0]!.display.length).toBe(2 * 1024 * KIB);
  });
});

// --- Bout en bout contre le Xibo simulé (pannes injectées) ----------------------

describe("QA T14n — Xibo simulé : pannes au corps d'erreur lourd", () => {
  let banc: Banc;
  const HTML_LOURD = `<html><body>${"Fatal error ".repeat(10_000)}</body></html>`; // ~120 Kio

  beforeAll(async () => {
    banc = await demarrerBanc();
  });
  afterAll(async () => {
    await banc.mock.stop();
  });
  beforeEach(() => {
    banc.mock.reset();
    banc.mock.clearFaults();
  });

  it("GET /display en 500 avec page HTML de 120 Kio : « indisponible », détail non lu ; l'appel suivant marche", async () => {
    banc.mock.control({ type: "http", path: "/api/display", method: "GET", status: 500, body: HTML_LOURD, times: 1 });
    const error = await fail(banc.client.listDisplays());
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(500);
    expect(error?.message).toContain("Détail de Xibo trop long\u00a0: non lu.");
    expect(error?.message).not.toContain("Fatal error");
    expect(Array.isArray(await banc.client.listDisplays())).toBe(true);
  });

  it("GET /display en 503 lourd deux fois, 2 nouveaux essais autorisés : réussit au 3e essai", async () => {
    banc.mock.control({ type: "http", path: "/api/display", method: "GET", status: 503, body: HTML_LOURD, times: 2 });
    const client = banc.nouveauClient({ retries: 2 });
    const displays = await client.listDisplays();
    expect(Array.isArray(displays)).toBe(true);
    expect(banc.calls("/api/display", "GET")).toBeGreaterThanOrEqual(3);
  });

  it("401 au corps lourd (token révoqué) : nouveau token, nouvel essai, réussite", async () => {
    const client = banc.nouveauClient();
    await client.listDisplays();
    const avant = banc.tokenCalls();
    banc.mock.control({ type: "http", path: "/api/display", method: "GET", status: 401, body: HTML_LOURD, times: 1 });
    expect(Array.isArray(await client.listDisplays())).toBe(true);
    expect(banc.tokenCalls()).toBe(avant + 1);
  });

  it("demande de token en 401 lourd : « identifiants refusés », sans boucle", async () => {
    banc.mock.control({ type: "http", path: "/api/authorize/access_token", status: 401, body: HTML_LOURD });
    const error = await fail(banc.nouveauClient({ retries: 2 }).listDisplays());
    expect(error).toBeInstanceOf(XiboAuthError);
    expect(error?.message).toContain("identifiants");
    expect(banc.tokenCalls()).toBe(1);
    expect(banc.calls("/api/display")).toBe(0);
  });

  it("POST en 500 lourd : un seul essai, résultat incertain", async () => {
    banc.mock.control({ type: "http", path: "/api/playlist", method: "POST", status: 500, body: HTML_LOURD });
    const error = await fail(banc.nouveauClient({ retries: 2 }).createPlaylist({ name: "QA T14n" }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.resultatIncertain).toBe(true);
    expect(error?.message).toContain("Détail de Xibo trop long");
    expect(banc.calls("/api/playlist", "POST")).toBe(1);
  });

  it("erreur JSON courte avec secret et emoji à la frontière : secret masqué, message bien formé", async () => {
    const message = `${"x".repeat(497)}${SECRET_DE_TEST} \u{1F950}`;
    banc.mock.control({
      type: "http",
      path: "/api/display",
      method: "GET",
      status: 422,
      body: JSON.stringify({ error: { message, data: { property: `\u{1F950}${SECRET_DE_TEST}` } } }),
      contentType: "application/json",
      times: 1,
    });
    const error = await fail(banc.client.listDisplays());
    expect(error?.xiboMessage).toBe(`${"x".repeat(497)}***`);
    expect(error?.message).not.toContain(SECRET_DE_TEST);
    expect(error?.message.isWellFormed()).toBe(true);
    expect((error as Err & { property?: string }).property).toBe("\u{1F950}***");
  });
});
