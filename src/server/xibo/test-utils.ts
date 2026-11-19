// Outils partagés par les tests du client Xibo (non utilisés par l'application).
import { createServer } from "node:net";
import { startMockXibo, type MockXibo, type MockXiboOptions } from "../../../mock-xibo/server";
import { XiboClient } from "./client";
import type { XiboConfig, XiboRequestTrace } from "./config";

export const SECRET_DE_TEST = "secret-de-test-tres-reconnaissable";

export interface Banc {
  mock: MockXibo;
  client: XiboClient;
  traces: XiboRequestTrace[];
  /** Nombre de demandes de token reçues par le mock. */
  tokenCalls(): number;
  /** Requêtes reçues par le mock sur un chemin donné. */
  calls(path: string, method?: string): number;
  nouveauClient(config?: Partial<XiboConfig>): XiboClient;
}

export async function demarrerBanc(
  config: Partial<XiboConfig> = {},
  mockOptions: MockXiboOptions = {},
): Promise<Banc> {
  const mock = await startMockXibo({ collectDelayMs: 30, clientSecret: SECRET_DE_TEST, ...mockOptions });
  const traces: XiboRequestTrace[] = [];
  const nouveauClient = (surcharge: Partial<XiboConfig> = {}) =>
    new XiboClient({
      url: mock.url,
      clientId: "exemple",
      clientSecret: SECRET_DE_TEST,
      retries: 0,
      retryBaseDelayMs: 0,
      timeoutMs: 2000,
      onRequest: (t) => traces.push(t),
      ...config,
      ...surcharge,
    });
  return {
    mock,
    client: nouveauClient(),
    traces,
    tokenCalls: () => mock.requests().filter((r) => r.path === "/api/authorize/access_token").length,
    calls: (path, method) => mock.requests().filter((r) => r.path === path && (!method || r.method === method)).length,
    nouveauClient,
  };
}

/** Attend qu'une condition devienne vraie (sondage court). */
export async function attendre(condition: () => Promise<boolean> | boolean, delaiMs = 2000): Promise<void> {
  const fin = Date.now() + delaiMs;
  while (Date.now() < fin) {
    if (await condition()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("Condition non remplie dans le délai");
}

export const PNG_1PX = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

export const imageDeTest = () => new Blob([PNG_1PX], { type: "image/png" });
export const videoDeTest = () => new Blob([new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])], { type: "video/mp4" });

/** Un port local libre puis refermé : une connexion y est refusée (ECONNREFUSED). */
export async function portFerme(): Promise<number> {
  const serveur = createServer();
  await new Promise<void>((resolve) => serveur.listen(0, "127.0.0.1", resolve));
  const adresse = serveur.address();
  const port = typeof adresse === "object" && adresse ? adresse.port : 0;
  await new Promise<void>((resolve) => serveur.close(() => resolve()));
  return port;
}

/** Adresse locale (127.0.0.1) sur un port donné. */
export function urlLocale(port: number): string {
  const adresse = new URL("http://127.0.0.1");
  adresse.port = String(port);
  return adresse.origin;
}
