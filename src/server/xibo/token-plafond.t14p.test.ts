// T14p : la réponse RÉUSSIE de la demande de token OAuth2 a un plafond de
// taille (`MAX_TOKEN_BODY_BYTES`). Au-delà : erreur typée claire, lecture
// abandonnée (connexion fermée, corps jamais lu en entier), pas de nouvel
// essai, et jamais le secret dans le message. Testé contre un vrai serveur
// HTTP local.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { XiboResponseTooLargeError } from "./errors";
import { MAX_ERROR_BODY_BYTES, MAX_TOKEN_BODY_BYTES, XiboHttp } from "./http";

const KIB = 1024;
const CHUNK = 16 * KIB;
const SECRET = "Zq9-secret-t14p-Kp";

interface Probe {
  tokens: number;
  api: string[];
  written: number;
  closed: boolean;
}

type TokenReply =
  | { kind: "json"; body: string }
  /** Corps 200 qui ne s'arrête jamais (ou s'arrête à `total`), `Content-Length` annoncé ou non. */
  | { kind: "heavy"; total: number; announce: boolean };

let server: Server | undefined;
afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
  }
  server = undefined;
});

async function tokenServer(reply: TokenReply): Promise<{ url: string; probe: Probe }> {
  const probe: Probe = { tokens: 0, api: [], written: 0, closed: false };
  server = createServer((req, res) => {
    if (req.url?.includes("/authorize/access_token")) {
      probe.tokens++;
      req.resume();
      if (reply.kind === "json") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(reply.body);
        return;
      }
      res.on("close", () => {
        probe.closed = true;
      });
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (reply.announce) headers["Content-Length"] = String(reply.total);
      res.writeHead(200, headers);
      // Corps : le secret (pour vérifier qu'il ne ressort pas), puis du remplissage.
      const debut = Buffer.from(`{"access_token":"jeton","note":"${SECRET}`);
      const chunk = Buffer.alloc(CHUNK, 0x78);
      let premier = true;
      const pump = () => {
        while (!res.destroyed && probe.written < reply.total) {
          const morceau = premier ? Buffer.concat([debut, chunk]).subarray(0, CHUNK) : chunk;
          premier = false;
          const reste = reply.total - probe.written;
          const envoi = morceau.subarray(0, Math.min(morceau.length, reste));
          probe.written += envoi.length;
          if (!res.write(envoi)) {
            res.once("drain", pump);
            return;
          }
        }
        if (!res.destroyed) res.end();
      };
      pump();
      return;
    }
    probe.api.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "Content-Type": "application/json", "X-Total-Count": "0" }).end("[]");
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const { address, port } = server.address() as AddressInfo;
  const url = new URL("http://localhost/");
  url.hostname = address;
  url.port = String(port);
  return { url: url.origin, probe };
}

const http = (url: string, retries = 2) =>
  new XiboHttp({ url, clientId: "a", clientSecret: SECRET, retries, retryBaseDelayMs: 1, timeoutMs: 10_000 });

const fail = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e as Error,
  );

/** Réponse de token JSON valide d'exactement `size` octets. */
function exactTokenBody(size: number): string {
  const base = JSON.stringify({ access_token: "jeton-exact", expires_in: 3600, pad: "" });
  return JSON.stringify({ access_token: "jeton-exact", expires_in: 3600, pad: "p".repeat(size - Buffer.byteLength(base)) });
}

describe("plafond de la réponse réussie de la demande de token (T14p)", () => {
  it("vaut 128 Kio, au-dessus du plafond des réponses d'erreur", () => {
    expect(MAX_TOKEN_BODY_BYTES).toBe(128 * KIB);
    expect(MAX_TOKEN_BODY_BYTES).toBeGreaterThanOrEqual(MAX_ERROR_BODY_BYTES);
  });

  it("réponse normale : acceptée, le token sert à l'appel", async () => {
    const { url, probe } = await tokenServer({
      kind: "json",
      body: JSON.stringify({ access_token: "jeton-normal", token_type: "Bearer", expires_in: 3600 }),
    });
    const reponse = await http(url).request<unknown[]>("GET", "/display");
    expect(reponse.data).toEqual([]);
    expect(probe.tokens).toBe(1);
    expect(probe.api).toEqual([expect.stringMatching(/^GET \/api\/display/)]);
  });

  it("réponse d'exactement 128 Kio : acceptée (limite incluse)", async () => {
    const body = exactTokenBody(MAX_TOKEN_BODY_BYTES);
    expect(Buffer.byteLength(body)).toBe(MAX_TOKEN_BODY_BYTES);
    const { url, probe } = await tokenServer({ kind: "json", body });
    await http(url).request("GET", "/display");
    expect(probe.tokens).toBe(1);
    expect(probe.api).toHaveLength(1);
  });

  it("réponse d'un octet de trop : refusée", async () => {
    const { url, probe } = await tokenServer({ kind: "json", body: exactTokenBody(MAX_TOKEN_BODY_BYTES + 1) });
    const error = await fail(http(url, 0).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(probe.api).toEqual([]);
  });

  it.each([
    ["Content-Length annoncé (10 Mio)", { total: 10 * 1024 * KIB, announce: true }],
    ["sans Content-Length, corps de 1 Gio", { total: 1024 * 1024 * KIB, announce: false }],
  ])("réponse énorme, %s : erreur typée claire, lecture abandonnée, sans secret ni nouvel essai", async (_nom, heavy) => {
    const { url, probe } = await tokenServer({ kind: "heavy", ...heavy });
    const client = http(url, 2);
    const started = Date.now();
    const error = await fail(client.request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(error?.message).toContain("demande de token");
    expect(error?.message).toContain(String(MAX_TOKEN_BODY_BYTES));
    expect(error?.message).not.toContain(SECRET);
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect((error as XiboResponseTooLargeError).operation).toBe("POST /authorize/access_token");
    expect(Date.now() - started).toBeLessThan(8_000);
    // Pas de nouvel essai : relire donnerait le même résultat. Aucun appel à l'API sans token.
    expect(probe.tokens).toBe(1);
    expect(probe.api).toEqual([]);
    // Connexion fermée bien avant d'avoir tout envoyé.
    await new Promise((r) => setTimeout(r, 200));
    expect(probe.closed).toBe(true);
    expect(probe.written).toBeLessThan(heavy.total);
  });

  it("après un refus, aucun token n'est gardé : l'appel suivant en redemande un", async () => {
    const { url, probe } = await tokenServer({ kind: "json", body: exactTokenBody(MAX_TOKEN_BODY_BYTES + 1) });
    const client = http(url, 0);
    expect(await fail(client.request("GET", "/display"))).toBeInstanceOf(XiboResponseTooLargeError);
    expect(await fail(client.request("GET", "/display"))).toBeInstanceOf(XiboResponseTooLargeError);
    expect(probe.tokens).toBe(2);
    expect(probe.api).toEqual([]);
  });
});
