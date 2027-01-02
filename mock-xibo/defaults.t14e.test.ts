// T14e : le Xibo simulé, `npm run mock:xibo` et `.env.example` partagent les
// mêmes identifiants factices, et le secret par défaut est accepté par la
// vérification de T14c (l'ancien secret « exemple » est refusé partout).
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertXiboClientSecret } from "../src/server/xibo/secret";
import { MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET } from "./defaults";
import { startMockXibo, type MockXibo } from "./server";

const racine = path.resolve(import.meta.dirname, "..");
const lire = (fichier: string) => readFileSync(path.join(racine, fichier), "utf8");

function valeurEnv(nom: string): string | undefined {
  return new RegExp(`^${nom}=(.*)$`, "m").exec(lire(".env.example"))?.[1]?.trim();
}

let mock: MockXibo | undefined;
afterEach(async () => {
  await mock?.stop();
  mock = undefined;
});

async function token(m: MockXibo, clientId: string, clientSecret: string): Promise<number> {
  const r = await fetch(`${m.url}/api/authorize/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
  });
  await r.arrayBuffer();
  return r.status;
}

describe("T14e — identifiants par défaut du Xibo simulé", () => {
  it("mêmes valeurs que .env.example", () => {
    expect(valeurEnv("XIBO_CLIENT_ID")).toBe(MOCK_XIBO_CLIENT_ID);
    expect(valeurEnv("XIBO_CLIENT_SECRET")).toBe(MOCK_XIBO_CLIENT_SECRET);
  });

  it("le secret par défaut passe la vérification de longueur (T14c)", () => {
    expect(() => assertXiboClientSecret(MOCK_XIBO_CLIENT_SECRET)).not.toThrow();
    expect(() => assertXiboClientSecret("exemple")).toThrow(/trop court/);
  });

  it("startMockXibo() sans option accepte le secret partagé et refuse l'ancien « exemple »", async () => {
    mock = await startMockXibo({ port: 0 });
    expect(await token(mock, MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET)).toBe(200);
    expect(await token(mock, MOCK_XIBO_CLIENT_ID, "exemple")).toBe(401);
  });

  it("server.ts et index.ts n'écrivent plus les identifiants en dur (une seule constante)", () => {
    for (const fichier of ["mock-xibo/server.ts", "mock-xibo/index.ts"]) {
      const source = lire(fichier);
      expect(source).toContain('from "./defaults"');
      expect(source).not.toMatch(/\?\?\s*"(exemple|secret-factice-01)"/);
    }
  });
});
