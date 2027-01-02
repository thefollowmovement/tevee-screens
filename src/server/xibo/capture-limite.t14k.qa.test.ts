// QA T14k — option `maxBytes` du client Xibo appliquée aux réponses d'erreur.
// Cas limites non couverts par le développeur : 401 trop lourd deux fois de
// suite, 401 annoncé trop lourd par Content-Length, corps d'erreur pile à la
// limite / une octet au-dessus, un seul morceau énorme, Content-Length
// invalide, 5xx dont seul le dernier essai est lu, POST non rejouable, codes
// rares (3xx, 409, 429), secret jamais recopié ; puis les mêmes pannes jouées
// par le Xibo simulé (corps avec Content-Length et corps par morceaux).
import { afterEach, describe, expect, it } from "vitest";
import {
  XiboAuthError,
  XiboConflictError,
  XiboNotFoundError,
  XiboRedirectError,
  XiboResponseTooLargeError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
  XiboValidationError,
} from "./errors";
import { XiboHttp } from "./http";
import { createXiboClient } from "./index";
import { demarrerBanc, SECRET_DE_TEST, type Banc } from "./test-utils";

const CHUNK = 16 * 1024;
const LIMIT = 64 * 1024;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const SECRET = "secret-qa-t14k-tres-reconnaissable";

interface Step {
  status: number;
  /** Corps d'erreur fabriqué en flux (JSON qui commence bien), de cette taille. */
  total?: number;
  /** Taille de chaque morceau du flux (défaut CHUNK). */
  chunk?: number;
  contentLength?: string;
  body?: BodyInit;
  contentType?: string;
  headers?: Record<string, string>;
}

interface Probe {
  pulled: number[];
  cancelled: number;
  calls: number;
  tokens: number;
  methods: string[];
}

function fakeXibo(steps: Step[]): { fetch: typeof fetch; probe: Probe } {
  const probe: Probe = { pulled: [], cancelled: 0, calls: 0, tokens: 0, methods: [] };
  const fakeFetch: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/authorize/access_token")) {
      probe.tokens++;
      return Response.json({ access_token: `jeton-${probe.tokens}`, expires_in: 3600 });
    }
    probe.methods.push(init?.method ?? "GET");
    const step = steps[Math.min(probe.calls, steps.length - 1)]!;
    const index = probe.calls++;
    probe.pulled[index] = 0;
    const headers = new Headers({ "Content-Type": step.contentType ?? "application/json", ...step.headers });
    if (step.contentLength !== undefined) headers.set("Content-Length", step.contentLength);
    if (step.total === undefined) return new Response(step.body ?? null, { status: step.status, headers });
    // Le corps commence par un message JSON contenant le secret : s'il était lu
    // et analysé, le message apparaîtrait (expurgé) dans l'erreur.
    const prefix = new TextEncoder().encode(`{"error":{"message":"${SECRET} `);
    const size = step.chunk ?? CHUNK;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (sent >= step.total!) {
            controller.close();
            return;
          }
          const chunk = new Uint8Array(Math.min(size, step.total! - sent)).fill(0x78);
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

const client = (fetchImpl: typeof fetch, retries = 2) =>
  createXiboClient({
    url: "http://localhost:4010",
    clientId: "a",
    clientSecret: SECRET,
    fetch: fetchImpl,
    retries,
    retryBaseDelayMs: 1,
  });

const fail = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e as Error & { status?: number; xiboMessage?: string; resultatIncertain?: boolean },
  );

/** Corps JSON d'erreur Xibo d'exactement `size` octets. */
function xiboErrorBody(size: number, message = "Display not found"): string {
  const base = JSON.stringify({ error: { message, pad: "" } });
  return JSON.stringify({ error: { message, pad: "p".repeat(size - base.length) } });
}

describe("QA T14k — maxBytes et réponses d'erreur (faux Xibo)", () => {
  it("401 trop lourd deux fois de suite : un seul renouvellement, puis « refusé » avec le code 401, jamais lu en entier", async () => {
    const fake = fakeXibo([{ status: 401, total: LIMIT * 50 }]);
    const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboAuthError);
    expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(error?.status).toBe(401);
    expect(error?.message).toContain("renouvellement du token");
    expect(fake.probe.tokens).toBe(2);
    expect(fake.probe.calls).toBe(2);
    expect(fake.probe.cancelled).toBe(2);
    for (const pulled of fake.probe.pulled) expect(pulled).toBeLessThanOrEqual(LIMIT + CHUNK);
  });

  it("401 dont le Content-Length annonce un corps trop lourd : rien lu, nouveau token, l'image arrive", async () => {
    const fake = fakeXibo([
      { status: 401, total: LIMIT * 4, contentLength: String(LIMIT * 4) },
      { status: 200, body: PNG, contentType: "image/png" },
    ]);
    const image = await client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT });
    expect([...image.data]).toEqual([...PNG]);
    expect(fake.probe.tokens).toBe(2);
    expect(fake.probe.pulled[0]).toBe(0);
    expect(fake.probe.cancelled).toBe(1);
  });

  it("corps d'erreur pile à la limite : lu, le message de Xibo est gardé ; un octet de plus : abandonné, même erreur typée", async () => {
    const atLimit = xiboErrorBody(LIMIT);
    expect(new TextEncoder().encode(atLimit).byteLength).toBe(LIMIT);
    const fakeOk = fakeXibo([{ status: 404, body: atLimit }]);
    const e1 = await fail(client(fakeOk.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(e1).toBeInstanceOf(XiboNotFoundError);
    expect(e1?.xiboMessage).toBe("Display not found");

    const fakeOver = fakeXibo([{ status: 404, body: xiboErrorBody(LIMIT + 1) }]);
    const e2 = await fail(client(fakeOver.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(e2).toBeInstanceOf(XiboNotFoundError);
    expect(e2?.status).toBe(404);
    expect(e2?.xiboMessage).toBeUndefined();
    expect(e2?.message).toContain("Détail de Xibo trop long");
  });

  it("corps d'erreur envoyé en UN seul morceau énorme : abandonné au premier morceau, erreur du code HTTP", async () => {
    const fake = fakeXibo([{ status: 404, total: LIMIT * 8, chunk: LIMIT * 8 }]);
    const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error?.status).toBe(404);
    expect(fake.probe.cancelled).toBe(1);
  });

  it.each(["12abc", "-5", "1e9", ""])(
    "Content-Length invalide (« %s ») : lecture en flux, coupée à la limite, erreur du code HTTP",
    async (contentLength) => {
      const fake = fakeXibo([{ status: 400, total: LIMIT * 20, contentLength }]);
      const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
      expect(error).toBeInstanceOf(XiboValidationError);
      expect(error?.status).toBe(400);
      expect(fake.probe.pulled[0]).toBeLessThanOrEqual(LIMIT + CHUNK);
    },
  );

  it("5xx : les essais intermédiaires ne lisent rien ; le dernier, annoncé trop lourd, donne « indisponible » avec son code", async () => {
    const fake = fakeXibo([
      { status: 503, total: LIMIT * 20 },
      { status: 502, total: LIMIT * 20 },
      { status: 500, total: LIMIT * 20, contentLength: String(LIMIT * 20) },
    ]);
    const error = await fail(client(fake.fetch, 2).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(500);
    expect(error?.message).toContain("3 essai(s)");
    expect(fake.probe.calls).toBe(3);
    expect(fake.probe.pulled.slice(0, 2)).toEqual([0, 0]);
    expect(fake.probe.pulled[2]).toBe(0);
  });

  it("5xx trop lourd puis réussite : le nouvel essai a bien lieu (comportement d'avant conservé)", async () => {
    const fake = fakeXibo([
      { status: 503, total: LIMIT * 20 },
      { status: 200, body: PNG, contentType: "image/png" },
    ]);
    const image = await client(fake.fetch, 1).getScreenshot(1, { maxBytes: LIMIT });
    expect([...image.data]).toEqual([...PNG]);
    expect(fake.probe.calls).toBe(2);
  });

  it("5xx trop lourd sans nouvel essai possible (retries = 0) : « indisponible » 502, pas « trop lourd »", async () => {
    const fake = fakeXibo([{ status: 502, total: LIMIT * 20 }]);
    const error = await fail(client(fake.fetch, 0).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(error?.status).toBe(502);
    expect(fake.probe.pulled[0]).toBeLessThanOrEqual(LIMIT + CHUNK);
  });

  it("POST (non rejouable) en 500 avec un corps trop lourd : un seul envoi, résultat incertain, code 500", async () => {
    const fake = fakeXibo([{ status: 500, total: LIMIT * 20 }]);
    const http = new XiboHttp({ url: "http://localhost:4010", clientId: "a", clientSecret: SECRET, fetch: fake.fetch, retries: 2, retryBaseDelayMs: 1 });
    const error = await fail(http.request("POST", "/display/defaultlayout/{displayId}", { path: { displayId: 1 }, maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(500);
    expect(error?.resultatIncertain).toBe(true);
    expect(fake.probe.calls).toBe(1);
    expect(fake.probe.methods).toEqual(["POST"]);
  });

  it.each([
    [302, XiboRedirectError],
    [409, XiboConflictError],
    [429, XiboUnexpectedResponseError],
    [422, XiboValidationError],
  ])("code %i avec un corps trop lourd : erreur typée de ce code, pas « trop lourd »", async (status, ErrorType) => {
    const fake = fakeXibo([{ status, total: LIMIT * 20, headers: status === 302 ? { Location: "http://localhost/ailleurs" } : {} }]);
    const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(ErrorType);
    expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
    expect(error?.status).toBe(status);
    expect(fake.probe.pulled[0]).toBeLessThanOrEqual(LIMIT + CHUNK);
  });

  it("corps d'erreur trop lourd qui contient le secret : jamais recopié dans l'erreur (ni message, ni détail)", async () => {
    const fake = fakeXibo([{ status: 404, total: LIMIT * 20 }]);
    const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(JSON.stringify({ m: error?.message, x: error?.xiboMessage })).not.toContain(SECRET);
  });

  it("réponse réussie annoncée trop lourde : toujours « trop lourd », sans nouvel essai ni nouveau token", async () => {
    const fake = fakeXibo([{ status: 200, total: LIMIT * 4, contentLength: String(LIMIT * 4), contentType: "image/png" }]);
    const error = await fail(client(fake.fetch).getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(fake.probe.calls).toBe(1);
    expect(fake.probe.tokens).toBe(1);
  });
});

// --- Contre le Xibo simulé (panne pilotée, vraie connexion HTTP) -------------

let banc: Banc | undefined;
afterEach(async () => {
  await banc?.mock.stop();
  banc = undefined;
});

const SCREENSHOT_PATH = "/api/display/screenshot/1";
const BIG = LIMIT * 40;

async function screenshotReady(b: Banc): Promise<void> {
  await b.client.requestScreenshot(1);
  // Le mock rend l'image disponible après collectDelayMs.
  await new Promise((r) => setTimeout(r, 120));
}

describe("QA T14k — maxBytes et réponses d'erreur (Xibo simulé)", () => {
  it("401 au corps énorme annoncé par Content-Length, une fois : nouveau token, l'image arrive", async () => {
    banc = await demarrerBanc();
    await screenshotReady(banc);
    const before = banc.tokenCalls();
    banc.mock.control({
      type: "http",
      path: SCREENSHOT_PATH,
      status: 401,
      body: "x".repeat(BIG),
      contentType: "text/html",
      headers: { "Content-Length": String(BIG) },
      times: 1,
    });
    const image = await banc.client.getScreenshot(1, { maxBytes: LIMIT });
    expect([...image.data.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
    expect(banc.tokenCalls()).toBe(before + 1);
    expect(banc.calls(SCREENSHOT_PATH)).toBe(2);
  });

  it("404 au corps énorme envoyé par morceaux (sans Content-Length) : « introuvable » 404", async () => {
    banc = await demarrerBanc();
    banc.mock.control({ type: "http", path: SCREENSHOT_PATH, status: 404, body: "x".repeat(BIG), contentType: "text/html", times: 1 });
    const error = await fail(banc.client.getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error?.status).toBe(404);
    expect(error?.message).toContain("Détail de Xibo trop long");
    expect(error?.message).not.toContain(SECRET_DE_TEST);
  });

  it("500 au corps énorme à chaque essai (avec nouveaux essais) : « indisponible » 500 après 3 essais", async () => {
    banc = await demarrerBanc({ retries: 2, retryBaseDelayMs: 1 });
    banc.mock.control({ type: "http", path: SCREENSHOT_PATH, status: 500, body: "x".repeat(BIG), contentType: "text/html" });
    const error = await fail(banc.client.getScreenshot(1, { maxBytes: LIMIT }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(500);
    expect(banc.calls(SCREENSHOT_PATH)).toBe(3);
  });

  it("jeton expiré côté Xibo (vrai 401 du mock) avec maxBytes : renouvelé une fois, image reçue", async () => {
    banc = await demarrerBanc();
    await screenshotReady(banc);
    const before = banc.tokenCalls();
    banc.mock.control({ type: "expireTokens" });
    const image = await banc.client.getScreenshot(1, { maxBytes: LIMIT });
    expect(image.data.length).toBeGreaterThan(0);
    expect(banc.tokenCalls()).toBe(before + 1);
  });
});
