// T14c — QA tour 1 : les vrais points d'entrée (worker, `npm run db:seed`,
// `npm run create-admin`), lancés avec tsx, s'arrêtent tout de suite sur une
// DATABASE_URL refusée ou absente en production (code 1), avec le message
// clair, sans jamais afficher le mot de passe ; le worker refuse aussi un
// XIBO_CLIENT_SECRET trop court sans l'afficher.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const TIMEOUT = 240_000;
const MDP = "Proc-Secret%40-77";

function lancer(fichier: string, args: string[], env: Record<string, string>) {
  const r = spawnSync(TSX, ["--conditions=react-server", fichier, ...args], {
    cwd: ROOT,
    env: {
      ...process.env,
      XIBO_URL: "http://localhost:4010",
      XIBO_CLIENT_ID: "exemple",
      XIBO_CLIENT_SECRET: "secret-factice-01",
      ...env,
    },
    encoding: "utf8",
    timeout: TIMEOUT,
    input: "",
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe("QA T14c — démarrage des processus", () => {
  it(
    "worker, adresse mysql : arrêt code 1, message clair, mot de passe absent",
    () => {
      const { code, out } = lancer("src/worker/index.ts", [], {
        NODE_ENV: "development",
        DATABASE_URL: `mysql://tevee:${MDP}@base.interne/tevee`,
      });
      expect(code).toBe(1);
      expect(out).toMatch(/n'est pas une adresse de base acceptée/);
      expect(out).not.toContain("Proc-Secret");
      expect(out).not.toContain("base.interne");
    },
    TIMEOUT,
  );

  it(
    "worker en production sans DATABASE_URL : arrêt code 1 (pas de base en mémoire)",
    () => {
      const { code, out } = lancer("src/worker/index.ts", [], { NODE_ENV: "production", DATABASE_URL: "" });
      expect(code).toBe(1);
      expect(out).toMatch(/DATABASE_URL manquant/);
    },
    TIMEOUT,
  );

  it(
    "worker, XIBO_CLIENT_SECRET de 15 caractères : arrêt code 1 sans afficher le secret",
    () => {
      const secret = "Quinze-Chars!!!";
      const { code, out } = lancer("src/worker/index.ts", [], {
        NODE_ENV: "development",
        DATABASE_URL: "pglite:memory",
        XIBO_CLIENT_SECRET: secret,
      });
      expect(code).toBe(1);
      expect(out).toMatch(/XIBO_CLIENT_SECRET est trop court/);
      expect(out).not.toContain(secret);
    },
    TIMEOUT,
  );

  it(
    "seed (--force-postgres), adresse en majuscules POSTGRES:// : arrêt code 1, mot de passe absent",
    () => {
      const { code, out } = lancer("scripts/seed.ts", ["--force-postgres"], {
        NODE_ENV: "development",
        DATABASE_URL: `POSTGRES://tevee:${MDP}@base.interne/tevee`,
      });
      expect(code).toBe(1);
      expect(out).toMatch(/n'est pas une adresse de base acceptée/);
      expect(out).not.toContain("Proc-Secret");
      expect(out).not.toContain("base.interne");
    },
    TIMEOUT,
  );

  it(
    "create-admin (--force-postgres), adresse postgres: sans // : arrêt code 1, mot de passe absent",
    () => {
      const { code, out } = lancer(
        "scripts/create-admin.ts",
        ["--email", "admin@tevee.example.com", "--password", "mot-de-passe-solide-2026", "--force-postgres"],
        { NODE_ENV: "development", DATABASE_URL: `postgres:tevee:${MDP}@base.interne/tevee` },
      );
      expect(code).toBe(1);
      expect(out).toMatch(/n'est pas une adresse de base acceptée/);
      expect(out).not.toContain("Proc-Secret");
      expect(out).not.toContain("base.interne");
    },
    TIMEOUT,
  );
});
