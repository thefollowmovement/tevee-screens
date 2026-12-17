// T14c — QA tour 1 : XIBO_CLIENT_SECRET, cas limites (15/16 caractères,
// espaces autour, unicode, caractères spéciaux) ; le secret n'est jamais
// affiché, ni par la vérification seule, ni par la lecture de l'environnement,
// ni au démarrage du serveur.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readXiboConfigFromEnv } from "./config";
import { XiboConfigError } from "./errors";
import { assertXiboClientSecret, XIBO_SECRET_MIN_LENGTH } from "./secret";

// T63 : au démarrage, l'app vérifie aussi que la base PostgreSQL est à jour
// (testé dans migration-etat.t63.test.ts). Ici aucune base n'écoute : réponse
// « à jour », pour ne pas attendre les essais de connexion.
vi.mock("@/server/db/migration-state", async (original) => ({
  ...(await original<typeof import("@/server/db/migration-state")>()),
  readPostgresMigrationState: async () => ({ status: "current" }),
}));


afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function erreurDe(fn: () => unknown): Error {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error("aucune erreur levée");
}

const env = (secret: string) => ({
  XIBO_URL: "http://localhost:4010",
  XIBO_CLIENT_ID: "exemple",
  XIBO_CLIENT_SECRET: secret,
});

describe("QA T14c — XIBO_CLIENT_SECRET : seuil exact", () => {
  it("15 caractères : refusé ; 16 : accepté (seuil = 16)", () => {
    expect(XIBO_SECRET_MIN_LENGTH).toBe(16);
    const quinze = "Ab3$Ab3$Ab3$Ab3"; // 15
    const seize = "Ab3$Ab3$Ab3$Ab3$"; // 16
    expect(quinze).toHaveLength(15);
    expect(seize).toHaveLength(16);
    const e = erreurDe(() => assertXiboClientSecret(quinze));
    expect(e).toBeInstanceOf(XiboConfigError);
    expect(e.message).not.toContain(quinze);
    expect(() => assertXiboClientSecret(seize)).not.toThrow();
    expect(() => readXiboConfigFromEnv(env(quinze))).toThrow(XiboConfigError);
    expect(readXiboConfigFromEnv(env(seize)).clientSecret).toBe(seize);
  });

  it("espaces autour : ne comptent pas (15 + espaces refusé ; 16 + espaces accepté)", () => {
    expect(() => assertXiboClientSecret(`   ${"q".repeat(15)}\t\n`)).toThrow(XiboConfigError);
    expect(() => assertXiboClientSecret(`   ${"q".repeat(16)}\t\n`)).not.toThrow();
    expect(() => assertXiboClientSecret(" ".repeat(40))).toThrow(XiboConfigError);
  });

  it("espaces À L'INTÉRIEUR comptent comme des caractères", () => {
    expect(() => assertXiboClientSecret("abcd efgh ijkl m")).not.toThrow(); // 16
  });

  it("unicode courant (accents) : 15 refusé, 16 accepté", () => {
    expect(() => assertXiboClientSecret("é".repeat(15))).toThrow(XiboConfigError);
    expect(() => assertXiboClientSecret("é".repeat(16))).not.toThrow();
  });

  it("le message ne contient ni le secret, ni sa longueur exacte, ni un morceau", () => {
    for (const secret of ["Tr0p$Court!", "a.b*c+d?e(f)", "  Espace-Court  ", "密码密码密码", "Zq9"]) {
      const e = erreurDe(() => readXiboConfigFromEnv(env(secret)));
      expect(e).toBeInstanceOf(XiboConfigError);
      expect(e.message).toMatch(/XIBO_CLIENT_SECRET est trop court/);
      expect(e.message).not.toContain(secret.trim());
      expect(e.message).not.toContain(secret.trim().slice(0, 4));
      // Seul nombre affiché : le seuil (16).
      expect(e.message.match(/\d+/g)).toEqual(["16"]);
    }
  });

  it("secret vide ou fait d'espaces : toujours « variable manquante » (pas « trop court »)", () => {
    expect(() => readXiboConfigFromEnv(env(""))).toThrow(/variable\(s\) manquante\(s\) XIBO_CLIENT_SECRET/);
    expect(() => readXiboConfigFromEnv(env("    "))).toThrow(/variable\(s\) manquante\(s\) XIBO_CLIENT_SECRET/);
  });
});

describe("QA T14c — XIBO_CLIENT_SECRET au démarrage du serveur", () => {
  async function demarrer(secret: string) {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(32));
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    vi.stubEnv("DATABASE_URL", "postgres://tevee@localhost:5432/tevee");
    vi.stubEnv("XIBO_CLIENT_SECRET", secret);
    const logs: string[] = [];
    for (const m of ["log", "warn", "error", "info"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        logs.push(a.map(String).join(" "));
      });
    }
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    await register(exit);
    return { exit, logs: logs.join("\n") };
  }

  it("15 caractères avec espaces autour : arrêt, secret absent des journaux", async () => {
    const secret = "  Quinze-Chars!!!  ".trim();
    expect(secret).toHaveLength(15);
    const { exit, logs } = await demarrer(`  ${secret}  `);
    expect(exit).toHaveBeenCalledWith(1);
    expect(logs).toMatch(/XIBO_CLIENT_SECRET est trop court/);
    expect(logs).not.toContain(secret);
  });

  it("16 caractères : démarre", async () => {
    const { exit } = await demarrer("Seize-Caracteres");
    expect(exit).not.toHaveBeenCalled();
  });

  it("fait uniquement d'espaces : traité comme absent, le serveur démarre (vérifié au premier appel Xibo)", async () => {
    const { exit } = await demarrer("     ");
    expect(exit).not.toHaveBeenCalled();
  });
});
