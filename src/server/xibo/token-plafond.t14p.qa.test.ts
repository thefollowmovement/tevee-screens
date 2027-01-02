// T14p — QA : plafond de la réponse RÉUSSIE à la demande de token (128 Kio),
// cas limites contre de vrais serveurs HTTP locaux (et le Xibo simulé) :
// Content-Length menteur, corps en petits morceaux, corps compressé (gzip
// « bombe »), octets ≠ caractères, demandes simultanées, 401 puis token
// énorme (pas de boucle), retour à la normale, `maxBytes` de l'appel sans
// effet sur le token, réponses d'ERREUR du token (plafond T14n inchangé).
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../../mock-xibo/defaults";
import { startMockXibo, type MockXibo } from "../../../mock-xibo/server";
import { XiboAuthError, XiboResponseTooLargeError } from "./errors";
import { MAX_TOKEN_BODY_BYTES, XiboHttp } from "./http";

const KIB = 1024;
const SECRET = "Zq9-secret-t14p-qa-Kp";

let servers: (Server | TcpServer)[] = [];
let sockets: Socket[] = [];
let mock: MockXibo | undefined;
afterEach(async () => {
  for (const s of sockets) s.destroy();
  sockets = [];
  for (const s of servers) {
    if ("closeAllConnections" in s) s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  servers = [];
  await mock?.stop();
  mock = undefined;
});

interface Probe {
  tokens: number;
  api: string[];
}

type TokenHandler = (n: number, res: import("node:http").ServerResponse) => void;

/** Serveur HTTP : `onToken(n)` répond à la n-ième demande de token ; l'API répond `[]` (ou 401 si `apiStatus`). */
async function server(onToken: TokenHandler, apiStatus: (n: number) => number = () => 200) {
  const probe: Probe = { tokens: 0, api: [] };
  const s = createHttpServer((req, res) => {
    req.resume();
    if (req.url?.includes("/authorize/access_token")) {
      probe.tokens++;
      onToken(probe.tokens, res);
      return;
    }
    probe.api.push(`${req.method} ${req.url}`);
    const status = apiStatus(probe.api.length);
    res.writeHead(status, { "Content-Type": "application/json", "X-Total-Count": "0" }).end(status === 200 ? "[]" : '{"error":"expired"}');
  });
  servers.push(s);
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", () => resolve()));
  return { url: localOrigin(s.address() as AddressInfo), probe };
}

/** Adresse du serveur local construite sans gabarit d'URL (règle d'hygiène du dépôt). */
function localOrigin({ address, port }: AddressInfo): string {
  const url = new URL("http://localhost/");
  url.hostname = address;
  url.port = String(port);
  return url.origin;
}

const client = (url: string, retries = 2, secret = SECRET) =>
  new XiboHttp({ url, clientId: "a", clientSecret: secret, retries, retryBaseDelayMs: 1, timeoutMs: 10_000 });

const fail = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e as Error,
  );

const json = (res: import("node:http").ServerResponse, body: string | Buffer, headers: Record<string, string> = {}) =>
  res.writeHead(200, { "Content-Type": "application/json", ...headers }).end(body);

/** JSON de token valide d'exactement `size` octets (remplissage par espaces finaux, JSON valide). */
const tokenOfBytes = (size: number, token = "jeton-qa") => {
  const base = JSON.stringify({ access_token: token, expires_in: 3600 });
  return base + " ".repeat(size - Buffer.byteLength(base));
};

/** Écrit `body` en morceaux de `chunk` octets, sans Content-Length (transfert « chunked »). */
function writeChunked(res: import("node:http").ServerResponse, body: Buffer, chunk: number) {
  res.writeHead(200, { "Content-Type": "application/json" });
  let pos = 0;
  const pump = () => {
    while (!res.destroyed && pos < body.length) {
      const part = body.subarray(pos, pos + chunk);
      pos += part.length;
      if (!res.write(part)) {
        res.once("drain", pump);
        return;
      }
    }
    if (!res.destroyed) res.end();
  };
  pump();
}

function expectTokenTooLarge(error: Error | undefined) {
  expect(error).toBeInstanceOf(XiboResponseTooLargeError);
  expect(error?.message).toContain("demande de token");
  expect(error?.message).toContain(String(MAX_TOKEN_BODY_BYTES));
  expect(error?.message).not.toContain(SECRET);
  expect(JSON.stringify(error)).not.toContain(SECRET);
  expect(String((error as Error & { cause?: unknown }).cause ?? "")).not.toContain(SECRET);
}

describe("T14p QA — plafond du token : formes de corps", () => {
  it("corps compressé (gzip) : quelques Kio sur le réseau, 10 Mio une fois décompressé → refusé (on compte les octets décompressés)", async () => {
    const plain = Buffer.from(tokenOfBytes(10 * 1024 * KIB));
    const gz = gzipSync(plain);
    expect(gz.length).toBeLessThan(MAX_TOKEN_BODY_BYTES);
    const { url, probe } = await server((_n, res) => json(res, gz, { "Content-Encoding": "gzip", "Content-Length": String(gz.length) }));
    const started = Date.now();
    const error = await fail(client(url).request("GET", "/display"));
    expectTokenTooLarge(error);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(probe.tokens).toBe(1);
    expect(probe.api).toEqual([]);
  });

  it("corps compressé (gzip) de taille normale : accepté", async () => {
    const gz = gzipSync(Buffer.from(JSON.stringify({ access_token: "jeton-gz", expires_in: 3600 })));
    const { url, probe } = await server((_n, res) => json(res, gz, { "Content-Encoding": "gzip", "Content-Length": String(gz.length) }));
    expect((await client(url).request<unknown[]>("GET", "/display")).data).toEqual([]);
    expect(probe.tokens).toBe(1);
  });

  it("sans Content-Length, 1 Kio par morceau : 127 Kio acceptés, exactement 128 Kio acceptés, 128 Kio + 1 refusés", async () => {
    for (const [size, ok] of [
      [127 * KIB, true],
      [MAX_TOKEN_BODY_BYTES, true],
      [MAX_TOKEN_BODY_BYTES + 1, false],
    ] as const) {
      const { url, probe } = await server((_n, res) => writeChunked(res, Buffer.from(tokenOfBytes(size)), KIB));
      const error = await fail(client(url, 0).request("GET", "/display"));
      if (ok) {
        expect({ size, error }).toEqual({ size, error: undefined });
        expect(probe.api).toHaveLength(1);
      } else {
        expectTokenTooLarge(error);
        expect(probe.api).toEqual([]);
      }
      expect(probe.tokens).toBe(1);
    }
  });

  it("limite en OCTETS, pas en caractères : 70 000 « é » (≈ 137 Kio) refusés, 60 000 « é » (≈ 117 Kio) acceptés", async () => {
    const body = (n: number) => JSON.stringify({ access_token: "jeton-é", expires_in: 3600, note: "é".repeat(n) });
    expect(body(70_000).length).toBeLessThan(MAX_TOKEN_BODY_BYTES);
    expect(Buffer.byteLength(body(70_000))).toBeGreaterThan(MAX_TOKEN_BODY_BYTES);
    const big = await server((_n, res) => writeChunked(res, Buffer.from(body(70_000)), 4 * KIB));
    expectTokenTooLarge(await fail(client(big.url, 0).request("GET", "/display")));
    const ok = await server((_n, res) => json(res, body(60_000)));
    expect((await client(ok.url, 0).request<unknown[]>("GET", "/display")).data).toEqual([]);
  });

  it("Content-Length menteur (annonce 1 Gio, envoie un petit token puis garde la connexion) : refusé tout de suite, sans attendre ni réessayer", async () => {
    let tokens = 0;
    const tcp = createTcpServer((socket) => {
      sockets.push(socket);
      socket.once("data", () => {
        tokens++;
        socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 1073741824\r\n\r\n{"access_token":"jeton","expires_in":3600}',
        );
        // Connexion laissée ouverte : lire « jusqu'au bout » bloquerait jusqu'au délai.
      });
    });
    servers.push(tcp);
    await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", () => resolve()));
    const url = localOrigin(tcp.address() as AddressInfo);
    const started = Date.now();
    const error = await fail(client(url, 2).request("GET", "/display"));
    expectTokenTooLarge(error);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(tokens).toBe(1);
  });

  it("Content-Length qui annonce exactement 128 Kio : accepté", async () => {
    const body = tokenOfBytes(MAX_TOKEN_BODY_BYTES);
    const { url } = await server((_n, res) => json(res, body, { "Content-Length": String(Buffer.byteLength(body)) }));
    expect((await client(url, 0).request<unknown[]>("GET", "/display")).data).toEqual([]);
  });
});

describe("T14p QA — plafond du token : enchaînements", () => {
  it("trois appels simultanés : une seule demande de token, les trois reçoivent la même erreur claire", async () => {
    const { url, probe } = await server((_n, res) => writeChunked(res, Buffer.from(tokenOfBytes(300 * KIB)), 8 * KIB));
    const http = client(url, 2);
    const errors = await Promise.all([1, 2, 3].map(() => fail(http.request("GET", "/display"))));
    for (const e of errors) expectTokenTooLarge(e);
    expect(probe.tokens).toBe(1);
    expect(probe.api).toEqual([]);
  });

  it("token expiré côté Xibo (401) puis nouveau token énorme : erreur claire, pas de boucle (2 demandes de token, 1 appel API)", async () => {
    const { url, probe } = await server(
      (n, res) => (n === 1 ? json(res, JSON.stringify({ access_token: "jeton-1", expires_in: 3600 })) : json(res, tokenOfBytes(200 * KIB))),
      (n) => (n === 1 ? 401 : 200),
    );
    const error = await fail(client(url, 2).request("GET", "/display"));
    expectTokenTooLarge(error);
    expect(probe.tokens).toBe(2);
    expect(probe.api).toHaveLength(1);
  });

  it("Xibo revient à la normale : l'appel suivant obtient un token et réussit", async () => {
    const { url, probe } = await server((n, res) =>
      n === 1 ? json(res, tokenOfBytes(200 * KIB)) : json(res, JSON.stringify({ access_token: "jeton-ok", expires_in: 3600 })),
    );
    const http = client(url, 0);
    expectTokenTooLarge(await fail(http.request("GET", "/display")));
    expect((await http.request<unknown[]>("GET", "/display")).data).toEqual([]);
    expect((await http.request<unknown[]>("GET", "/display")).data).toEqual([]);
    expect(probe.tokens).toBe(2); // le bon token est gardé ensuite
  });

  it("le `maxBytes` de l'appel ne s'applique pas au token : grand `maxBytes` ne lève pas le plafond, petit `maxBytes` ne refuse pas un token normal", async () => {
    const big = await server((_n, res) => json(res, tokenOfBytes(200 * KIB)));
    expectTokenTooLarge(await fail(client(big.url, 0).request("GET", "/display", { maxBytes: 50 * 1024 * KIB })));
    const small = await server((_n, res) => json(res, tokenOfBytes(500)));
    expect((await client(small.url, 0).request<unknown[]>("GET", "/display", { maxBytes: 10 })).data).toEqual([]);
  });
});

describe("T14p QA — réponses d'ERREUR à la demande de token (plafond T14n inchangé)", () => {
  it("401 avec un corps de 1 Mio : identifiants refusés (pas « réponse trop lourde »), une seule demande", async () => {
    const { url, probe } = await server((_n, res) => res.writeHead(401, { "Content-Type": "text/html" }).end("x".repeat(1024 * KIB)));
    const error = await fail(client(url, 2).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboAuthError);
    expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(probe.tokens).toBe(1);
  });

  it("500 avec un corps de 1 Mio : nouveaux essais comme avant, l'erreur finale n'est pas celle du plafond du token", async () => {
    const { url, probe } = await server((_n, res) => res.writeHead(500, { "Content-Type": "text/html" }).end("y".repeat(1024 * KIB)));
    const error = await fail(client(url, 2).request("GET", "/display"));
    expect(error).toBeDefined();
    expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(error?.message).not.toContain(SECRET);
    expect(probe.tokens).toBe(3);
  });
});

describe("T14p QA — contre le Xibo simulé (panne pilotée sur la route du token)", () => {
  it("token de 200 Kio une fois : erreur claire ; panne consommée : l'appel suivant réussit", async () => {
    mock = await startMockXibo({ port: 0 });
    const r = await fetch(`${mock.url}/__control/fault`, {
      method: "POST",
      body: JSON.stringify({
        type: "http",
        path: "/api/authorize/access_token",
        status: 200,
        contentType: "application/json",
        body: tokenOfBytes(200 * KIB),
        times: 1,
      }),
    });
    expect(r.ok).toBe(true);
    const http = new XiboHttp({ url: mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 2, retryBaseDelayMs: 1, timeoutMs: 5000 });
    const error = await fail(http.request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(error?.message).not.toContain(MOCK_XIBO_CLIENT_SECRET);
    const ok = await http.request<unknown[]>("GET", "/display");
    expect(Array.isArray(ok.data)).toBe(true);
    expect(ok.data.length).toBeGreaterThan(0);
  });
});
