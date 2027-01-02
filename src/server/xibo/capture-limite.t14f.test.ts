// T14f (reprise T05a) : la capture d'un écran est bornée PENDANT son
// téléchargement (`maxBytes`) : refus d'emblée si Content-Length annonce trop,
// lecture coupée dès la limite dépassée sinon, aucune nouvelle tentative.
import { describe, expect, it } from "vitest";
import { MAX_SCREENSHOT_BYTES } from "@/server/storage";
import { XiboResponseTooLargeError } from "./errors";
import { createXiboClient } from "./index";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const CHUNK = 64 * 1024;

interface FakeBody {
  /** Octets effectivement fournis par le flux (lus par le client). */
  pulled: number;
  /** Le client a abandonné le flux. */
  cancelled: boolean;
  /** Nombre de demandes de l'image. */
  calls: number;
}

/**
 * Faux `fetch` : token, puis l'image servie morceau par morceau (`total`
 * octets), avec ou sans Content-Length (éventuellement mensonger).
 */
function fakeXibo(total: number, contentLength: number | null): { fetch: typeof fetch; body: FakeBody } {
  const body: FakeBody = { pulled: 0, cancelled: false, calls: 0 };
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/authorize/access_token")) return Response.json({ access_token: "jeton-de-test", expires_in: 3600 });
    body.calls++;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= total) {
          controller.close();
          return;
        }
        const size = Math.min(CHUNK, total - sent);
        const chunk = new Uint8Array(size);
        if (sent === 0) chunk.set(PNG_SIGNATURE.slice(0, size));
        sent += size;
        body.pulled = sent;
        controller.enqueue(chunk);
      },
      cancel() {
        body.cancelled = true;
      },
    }, { highWaterMark: 0 });
    const headers = new Headers({ "Content-Type": "image/png" });
    if (contentLength !== null) headers.set("Content-Length", String(contentLength));
    return new Response(stream, { status: 200, headers });
  };
  return { fetch: fakeFetch, body };
}

function client(fetchImpl: typeof fetch) {
  return createXiboClient({ url: "http://localhost:4010", clientId: "a", clientSecret: "secret-de-test-t14f", fetch: fetchImpl, retries: 2, retryBaseDelayMs: 1 });
}

describe("getScreenshot avec maxBytes", () => {
  it("Content-Length annonce plus que la limite : refus d'emblée, rien lu, pas de nouvel essai", async () => {
    const fake = fakeXibo(MAX_SCREENSHOT_BYTES + 1, MAX_SCREENSHOT_BYTES + 1);
    const error = await client(fake.fetch)
      .getScreenshot(1, { maxBytes: MAX_SCREENSHOT_BYTES })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(fake.body.pulled).toBe(0);
    expect(fake.body.cancelled).toBe(true);
    expect(fake.body.calls).toBe(1);
  });

  it("sans Content-Length, corps bien plus long que la limite : lecture coupée juste après la limite", async () => {
    const total = MAX_SCREENSHOT_BYTES * 5;
    const fake = fakeXibo(total, null);
    const error = await client(fake.fetch)
      .getScreenshot(1, { maxBytes: MAX_SCREENSHOT_BYTES })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(fake.body.cancelled).toBe(true);
    // Au plus un morceau au-delà de la limite, jamais tout le corps.
    expect(fake.body.pulled).toBeGreaterThan(MAX_SCREENSHOT_BYTES);
    expect(fake.body.pulled).toBeLessThanOrEqual(MAX_SCREENSHOT_BYTES + CHUNK);
    expect(fake.body.pulled).toBeLessThan(total);
    expect(fake.body.calls).toBe(1);
  });

  it("Content-Length mensonger (annonce petit, envoie trop) : coupé aussi", async () => {
    const fake = fakeXibo(MAX_SCREENSHOT_BYTES * 3, 100);
    const error = await client(fake.fetch)
      .getScreenshot(1, { maxBytes: MAX_SCREENSHOT_BYTES })
      .catch((e: unknown) => e);
    // Selon l'implémentation de Response, la longueur incohérente peut aussi
    // être signalée comme une erreur de lecture : jamais l'image acceptée.
    expect(error).toBeInstanceOf(Error);
    expect(fake.body.pulled).toBeLessThanOrEqual(MAX_SCREENSHOT_BYTES + CHUNK);
  });

  it("corps juste à la limite (avec ou sans Content-Length) : accepté en entier", async () => {
    for (const contentLength of [MAX_SCREENSHOT_BYTES, null]) {
      const fake = fakeXibo(MAX_SCREENSHOT_BYTES, contentLength);
      const image = await client(fake.fetch).getScreenshot(1, { maxBytes: MAX_SCREENSHOT_BYTES });
      expect(image.data.length).toBe(MAX_SCREENSHOT_BYTES);
      expect([...image.data.slice(0, 8)]).toEqual(PNG_SIGNATURE);
      expect(image.contentType).toBe("image/png");
      expect(fake.body.cancelled).toBe(false);
    }
  });

  it("sans maxBytes : comportement inchangé (tout est lu)", async () => {
    const fake = fakeXibo(MAX_SCREENSHOT_BYTES + CHUNK, null);
    const image = await client(fake.fetch).getScreenshot(1);
    expect(image.data.length).toBe(MAX_SCREENSHOT_BYTES + CHUNK);
  });
});
