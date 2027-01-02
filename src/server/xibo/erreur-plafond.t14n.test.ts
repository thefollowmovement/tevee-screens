// T14n : corps d'une réponse d'ERREUR de Xibo plafonné par défaut (64 Kio)
// même quand l'appel ne fixe pas `maxBytes`, et texte de Xibo repris dans nos
// messages (`redact`) coupé sans casser un emoji, secrets masqués avant la coupe.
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
import { MAX_ERROR_BODY_BYTES, XiboHttp } from "./http";
import { createXiboClient } from "./index";

const KIB = 1024;
const CHUNK = 16 * KIB;
const HEAVY = 100 * KIB;
const SECRET = "Zq9-secret-t14n-Kp";
const URL_LOCALE = "http://localhost:4010";

interface Probe {
  /** Octets du corps réellement tirés du flux, par appel (hors token). */
  pulled: number[];
  cancelled: number;
  calls: number;
  tokens: number;
}

interface Step {
  status: number;
  /** Corps lourd de cette taille (JSON qui commence par un message et ne se ferme jamais). */
  total?: number;
  /** Annoncer `Content-Length` pour le corps lourd. */
  announce?: boolean;
  /** Corps court. */
  body?: string;
}

/** Faux Xibo : token, puis une réponse par appel selon `steps` (la dernière se répète). */
function fakeXibo(steps: Step[], tokenStep?: Step): { fetch: typeof fetch; probe: Probe } {
  const probe: Probe = { pulled: [], cancelled: 0, calls: 0, tokens: 0 };
  const heavy = (step: Step, index: number): Response => {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (step.announce) headers.set("Content-Length", String(step.total));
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
          if (index >= 0) probe.pulled[index] = sent;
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
  const fakeFetch: typeof fetch = async (input) => {
    if (String(input).endsWith("/authorize/access_token")) {
      probe.tokens++;
      if (tokenStep) return heavy(tokenStep, -1);
      return Response.json({ access_token: `jeton-${probe.tokens}`, expires_in: 3600 });
    }
    const step = steps[Math.min(probe.calls, steps.length - 1)]!;
    const index = probe.calls++;
    probe.pulled[index] = 0;
    if (step.total !== undefined) return heavy(step, index);
    return new Response(step.body ?? null, { status: step.status, headers: { "Content-Type": "application/json" } });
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
    ...(extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {}),
  });

const fail = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e as Error & { status?: number; xiboMessage?: string; resultatIncertain?: boolean },
  );

/** Corps d'erreur JSON valide d'exactement `size` octets, message de Xibo compris. */
function exactErrorBody(size: number, message: string): string {
  const base = JSON.stringify({ error: { message }, pad: "" });
  return JSON.stringify({ error: { message }, pad: "p".repeat(size - Buffer.byteLength(base)) });
}

describe("plafond par défaut du corps d'une réponse d'erreur (sans maxBytes)", () => {
  it("la constante vaut 64 Kio", () => {
    expect(MAX_ERROR_BODY_BYTES).toBe(64 * KIB);
  });

  it.each([
    [500, XiboUnavailableError, false],
    [500, XiboUnavailableError, true],
    [404, XiboNotFoundError, false],
    [404, XiboNotFoundError, true],
    [422, XiboValidationError, false],
  ])(
    "%i avec un corps de 100 Kio (Content-Length annoncé : %s) : jamais lu en entier, erreur du code HTTP",
    async (status, ErrorType, announce) => {
      const fake = fakeXibo([{ status, total: HEAVY, announce: announce as boolean }]);
      const error = await fail(http(fake.fetch).request("GET", "/display"));
      expect(error).toBeInstanceOf(ErrorType);
      expect(error).not.toBeInstanceOf(XiboResponseTooLargeError);
      expect(error?.status).toBe(status);
      expect(error?.message).toContain("Détail de Xibo trop long\u00a0: non lu.");
      expect(error?.xiboMessage).toBeUndefined();
      expect(fake.probe.cancelled).toBe(1);
      if (announce) expect(fake.probe.pulled[0]).toBe(0);
      else expect(fake.probe.pulled[0]).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + CHUNK);
      expect(fake.probe.calls).toBe(1);
    },
  );

  it("GET en 5xx lourd à chaque essai : nouveaux essais comme avant, chaque corps plafonné", async () => {
    const fake = fakeXibo([{ status: 503, total: HEAVY }]);
    const error = await fail(http(fake.fetch, { retries: 2 }).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(503);
    expect(error?.message).toContain("après 3 essai(s)");
    expect(fake.probe.calls).toBe(3);
    // Les essais intermédiaires ne lisent rien (flux annulé) ; le dernier est plafonné.
    for (const pulled of fake.probe.pulled) expect(pulled).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + CHUNK);
  });

  it("POST en 500 lourd : pas de nouvel essai, résultat incertain, corps plafonné", async () => {
    const fake = fakeXibo([{ status: 500, total: HEAVY }]);
    const error = await fail(http(fake.fetch, { retries: 2 }).request("POST", "/playlist", { form: { name: "x" } }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.resultatIncertain).toBe(true);
    expect(error?.message).toContain("Détail de Xibo trop long");
    expect(fake.probe.calls).toBe(1);
    expect(fake.probe.pulled[0]).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + CHUNK);
  });

  it("401 lourd : un nouveau token est demandé, puis l'appel réussit", async () => {
    const fake = fakeXibo([
      { status: 401, total: HEAVY },
      { status: 200, body: JSON.stringify([{ displayId: 1, display: "Vitrine" }]) },
    ]);
    const client = createXiboClient({ url: URL_LOCALE, clientId: "a", clientSecret: SECRET, fetch: fake.fetch, retries: 0 });
    const displays = await client.listDisplays();
    expect(displays).toEqual([expect.objectContaining({ displayId: 1, display: "Vitrine" })]);
    expect(fake.probe.tokens).toBe(2);
    expect(fake.probe.pulled[0]).toBeLessThanOrEqual(MAX_ERROR_BODY_BYTES + CHUNK);
  });

  it("401 lourd deux fois : un seul renouvellement, puis « refusé » avec le code 401", async () => {
    const fake = fakeXibo([{ status: 401, total: HEAVY }]);
    const error = await fail(http(fake.fetch).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboAuthError);
    expect(error?.status).toBe(401);
    expect(fake.probe.tokens).toBe(2);
    expect(fake.probe.calls).toBe(2);
  });

  it("erreur légère : le message de Xibo est toujours repris", async () => {
    const fake = fakeXibo([{ status: 404, body: JSON.stringify({ error: { message: "Display not found" } }) }]);
    const error = await fail(http(fake.fetch).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error?.xiboMessage).toBe("Display not found");
    expect(error?.message).toContain("« Display not found »");
    expect(error?.message).not.toContain("trop long");
  });

  it("corps d'erreur d'exactement 64 Kio : lu (limite incluse) ; 1 octet de plus : non lu", async () => {
    const pile = exactErrorBody(MAX_ERROR_BODY_BYTES, "Layout locked");
    expect(Buffer.byteLength(pile)).toBe(MAX_ERROR_BODY_BYTES);
    const ok = await fail(http(fakeXibo([{ status: 409, body: pile }]).fetch).request("GET", "/layout"));
    expect(ok?.xiboMessage).toBe("Layout locked");

    const plus = exactErrorBody(MAX_ERROR_BODY_BYTES + 1, "Layout locked");
    const ko = await fail(http(fakeXibo([{ status: 409, body: plus }]).fetch).request("GET", "/layout"));
    expect(ko?.status).toBe(409);
    expect(ko?.xiboMessage).toBeUndefined();
    expect(ko?.message).toContain("Détail de Xibo trop long");
  });

  it("maxBytes explicite plus grand que 64 Kio : prioritaire, le message d'un corps de 100 Kio est lu", async () => {
    const fake = fakeXibo([{ status: 404, body: exactErrorBody(HEAVY, "Display not found") }]);
    const error = await fail(http(fake.fetch).request("GET", "/display", { maxBytes: 256 * KIB }));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error?.xiboMessage).toBe("Display not found");
  });

  it("maxBytes explicite plus petit que 64 Kio : prioritaire, un corps de 2 Kio n'est pas lu", async () => {
    const fake = fakeXibo([{ status: 404, body: exactErrorBody(2 * KIB, "Display not found") }]);
    const error = await fail(http(fake.fetch).request("GET", "/display", { maxBytes: KIB }));
    expect(error).toBeInstanceOf(XiboNotFoundError);
    expect(error?.xiboMessage).toBeUndefined();
    expect(error?.message).toContain("Détail de Xibo trop long");
  });

  it("réponse réussie de 100 Kio sans maxBytes : toujours lue en entier (inchangé)", async () => {
    const items = Array.from({ length: 1 }, () => ({ displayId: 1, display: "y".repeat(HEAVY) }));
    const fake = fakeXibo([{ status: 200, body: JSON.stringify(items) }]);
    const { data } = await http(fake.fetch).request<typeof items>("GET", "/display");
    expect(data[0]!.display.length).toBe(HEAVY);
  });

  it("demande de token en 500 lourd : erreur « indisponible » avec le code, corps plafonné", async () => {
    const fake = fakeXibo([{ status: 200, body: "[]" }], { status: 500, total: HEAVY });
    const error = await fail(http(fake.fetch).request("GET", "/display"));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(500);
    expect(error?.message).toContain("Détail de Xibo trop long");
    expect(fake.probe.cancelled).toBe(1);
    expect(fake.probe.calls).toBe(0);
  });
});

// --- Vrai serveur HTTP local (fetch réel de Node) ------------------------------

let server: Server | undefined;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

/** Serveur local : token, puis une erreur 500 dont le corps ne s'arrête jamais. */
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
    res.writeHead(500, { "Content-Type": "text/html" });
    const chunk = Buffer.alloc(CHUNK, 0x78);
    const pump = () => {
      while (!res.destroyed && probe.written < 1024 * 1024 * 1024) {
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

describe("plafond par défaut — vrai serveur HTTP local", () => {
  it("500 au corps sans fin, sans maxBytes : erreur rapide, connexion fermée, loin d'avoir tout envoyé", async () => {
    const { url, probe } = await endlessErrorServer();
    const started = Date.now();
    const error = await fail(http(fetch, { url, timeoutMs: 10_000 }).request("POST", "/playlist", { form: { name: "x" } }));
    expect(error).toBeInstanceOf(XiboUnavailableError);
    expect(error?.status).toBe(500);
    expect(Date.now() - started).toBeLessThan(8_000);
    await new Promise((r) => setTimeout(r, 200));
    expect(probe.closed).toBe(true);
    expect(probe.written).toBeLessThan(1024 * 1024 * 1024);
  });
});

// --- redact : coupe à 500 sans casser un emoji ---------------------------------

const wellFormed = (s: string) => s.isWellFormed() && !s.includes("�");

describe("redact : coupe à 500 unités par graphèmes, secrets masqués avant", () => {
  const r = () => http(fakeXibo([{ status: 200 }]).fetch);

  it("texte court : inchangé", () => {
    expect(r().redact("Display not found 🥐")).toBe("Display not found 🥐");
  });

  it("emoji à cheval sur la 500e unité : retiré entier, jamais de moitié", () => {
    const out = r().redact(`${"x".repeat(499)}\u{1F950}suite`);
    expect(out).toBe("x".repeat(499));
    expect(wellFormed(out)).toBe(true);
  });

  it("emoji qui finit exactement à la 500e unité : gardé", () => {
    const out = r().redact(`${"x".repeat(498)}\u{1F950}suite`);
    expect(out).toBe(`${"x".repeat(498)}\u{1F950}`);
    expect(out.length).toBe(500);
  });

  it("drapeau et emoji composé à la frontière : retirés entiers", () => {
    const drapeau = r().redact(`${"x".repeat(497)}\u{1F1EB}\u{1F1F7}`);
    expect(drapeau).toBe("x".repeat(497));
    const famille = "\u{1F468}‍\u{1F469}‍\u{1F467}";
    const out = r().redact(`${"x".repeat(495)}${famille}`);
    expect(out).toBe("x".repeat(495));
    expect(wellFormed(out)).toBe(true);
  });

  it("moitié d'emoji isolée venue de Xibo : retirée", () => {
    const out = r().redact("Erreur \ud83e fin");
    expect(out).toBe("Erreur  fin");
    expect(wellFormed(out)).toBe(true);
  });

  it("jamais plus de 500 unités", () => {
    for (let n = 490; n <= 510; n++) {
      const out = r().redact(`${"é".repeat(n)}\u{1F950}\u{1F1EB}\u{1F1F7}`);
      expect(out.length).toBeLessThanOrEqual(500);
      expect(wellFormed(out)).toBe(true);
    }
  });

  it.each([480, 490, 495, 497, 499, 500, 501])(
    "secret placé à l'unité %i (à cheval sur la limite) : aucun morceau en clair",
    (start) => {
      const token = "Tk7-jeton-t14n-Wv";
      for (const sensible of [SECRET, token]) {
        const out = r().redact(`${"a".repeat(start)}${sensible}${"b".repeat(200)}`, token);
        expect(out.length).toBeLessThanOrEqual(500);
        for (let k = 3; k <= sensible.length; k++) expect(out).not.toContain(sensible.slice(0, k));
        if (start <= 497) expect(out).toContain("***");
      }
    },
  );

  it.each([3, 9, 15])("secret avec une moitié d'emoji isolée glissée à l'unité %i : aucun morceau en clair (tour 2)", (cut) => {
    const token = "Tk7-jeton-t14n-Wv";
    for (const sensible of [SECRET, token]) {
      const piege = `${sensible.slice(0, cut)}\ud800${sensible.slice(cut)}`;
      for (const texte of [`avant ${piege} après`, `${"a".repeat(490)}${piege}${"b".repeat(50)}`]) {
        const out = r().redact(texte, token);
        for (let k = 3; k <= sensible.length; k++) expect(out).not.toContain(sensible.slice(0, k));
        expect(wellFormed(out)).toBe(true);
      }
    }
  });

  it("message de Xibo dans une vraie erreur : coupé par graphèmes, sans secret", async () => {
    const message = `${"x".repeat(499)}\u{1F950} ${SECRET}`;
    const fake = fakeXibo([{ status: 404, body: JSON.stringify({ error: { message } }) }]);
    const error = await fail(http(fake.fetch).request("GET", "/display"));
    expect(error?.xiboMessage).toBe("x".repeat(499));
    expect(wellFormed(error!.message)).toBe(true);
    expect(error?.message).not.toContain(SECRET);
  });
});
