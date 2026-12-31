// T102d2 : textes français des comptes et du démarrage (src/server/auth,
// scripts/create-admin.ts, « … impossible : CODE. » de
// src/server/db/errors-without-data.ts) écrits avec l'espace insécable avant
// « ; : ? ! », comme T100b et T102a à T102d1. Ces textes ne sont vus que par
// l'équipe Tevee (journal du serveur, terminal de create-admin, refus réservés
// à l'admin global). Aucun n'est écrit en base ni relu depuis la base : pas
// d'alerte à reconnaître. Les commandes à recopier, entre « », gardent des
// espaces ordinaires.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseProblems } from "@/server/db/compatibility";
import type { Database } from "@/server/db";
import { hideQueryData } from "@/server/db/errors-without-data";
import type { PostgresDatabaseState } from "@/server/db/migration-state";
import { clients, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { NBSP } from "@/test-utils/espaces";
import { checkAdminDatabase, upsertAdmin } from "./bootstrap";
import { authConfigWarnings, resolveBaseURL, resolveSecret } from "./config";
import { assertStrongPassword } from "./passwords";
import { hidingHash } from "./password-storage";
import { databaseCompatibilityRepository } from "./repositories/database-compatibility";
import { logBetterAuth, safeFailure } from "./safe-log";
import { exitOnInvalidConfig, exitOnOutdatedDatabase } from "./startup";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<PostgresDatabaseState>>());
vi.mock("@/server/db/migration-state", async (original) => {
  const real = await original<typeof import("@/server/db/migration-state")>();
  lireEtat.mockImplementation(real.readPostgresMigrationState);
  return { ...real, readPostgresMigrationState: lireEtat };
});

const ROOT = path.resolve(import.meta.dirname, "../../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/**
 * Aides aux tests de src/server/auth : leurs textes (« connexion de test
 * refusée : … », libellés de `crossClientLinks`) ne sont lus que dans les
 * rapports de Vitest et ne recopient aucun texte du code. Ils ne sont pas
 * balayés. Exclus par chemin complet depuis la racine (T143) : un fichier de
 * code du même nom dans un sous-dossier reste balayé.
 */
const TEST_HELPERS = new Set([
  "src/server/auth/auth-test-helpers.ts",
  "src/server/auth/qa-helpers.ts",
  "src/server/auth/horloge-test-helpers.ts",
  "src/server/auth/test-fixtures.ts",
]);

/**
 * Tous les fichiers de code de src/server/auth (sous-dossiers compris), hors
 * tests et aides aux tests. `root` : racine du dépôt (un dossier temporaire
 * dans le test du filtre).
 */
function authFiles(dir = "src/server/auth", root = ROOT): string[] {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return authFiles(file, root);
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name) || TEST_HELPERS.has(file)) return [];
    return [file];
  });
}

const FILES = [...authFiles(), "scripts/create-admin.ts", "src/server/db/errors-without-data.ts"];

/**
 * Morceaux de texte (hors `${…}`) des chaînes du source, commentaires et
 * expressions régulières exclus (même balayage que T102a à T102d1). Une chaîne
 * qui n'est pas fermée fait échouer clairement le balayage.
 */
function literalParts(source: string): string[] {
  const parts: string[] = [];
  const unclosed = (at: number): never => {
    throw new Error(`chaîne non fermée (position ${at})`);
  };
  const scan = (start: number, inExpression: boolean): number => {
    let i = start;
    let depth = 0;
    while (i < source.length) {
      if (source.startsWith("//", i)) {
        const end = source.indexOf("\n", i);
        i = end < 0 ? source.length : end;
        continue;
      }
      if (source.startsWith("/*", i)) {
        const end = source.indexOf("*/", i);
        i = end < 0 ? source.length : end + 2;
        continue;
      }
      const c = source[i]!;
      // Expression régulière : « / » après un signe qui ne peut pas finir une valeur.
      if (c === "/" && /(^|[(,=:[!&|?{};])\s*$/.test(source.slice(Math.max(0, i - 40), i))) {
        let j = i + 1;
        let inClass = false;
        while (j < source.length && source[j] !== "\n") {
          if (source[j] === "\\") {
            j += 2;
            continue;
          }
          if (source[j] === "[") inClass = true;
          else if (source[j] === "]") inClass = false;
          else if (source[j] === "/" && !inClass) break;
          j += 1;
        }
        i = j + 1;
        continue;
      }
      if (inExpression && c === "{") depth += 1;
      if (inExpression && c === "}") {
        if (depth === 0) return i + 1;
        depth -= 1;
      }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (j < source.length && source[j] !== c) j += source[j] === "\\" ? 2 : 1;
        if (j >= source.length) unclosed(i);
        parts.push(source.slice(i + 1, j));
        i = j + 1;
        continue;
      }
      if (c === "`") {
        let j = i + 1;
        let from = j;
        for (;;) {
          if (j >= source.length) unclosed(i);
          if (source[j] === "\\") {
            j += 2;
          } else if (source.startsWith("${", j)) {
            parts.push(source.slice(from, j));
            j = scan(j + 2, true);
            from = j;
          } else if (source[j] === "`") {
            parts.push(source.slice(from, j));
            break;
          } else {
            j += 1;
          }
        }
        i = j + 1;
        continue;
      }
      i += 1;
    }
    if (inExpression) unclosed(start);
    return i;
  };
  scan(0, false);
  return parts;
}

const BAD_SPACE = /[ \u202f](?=[;:?!])|\\u202f(?=[;:?!])/;
/** Ce qui est entre « » dans un morceau de texte (commande ou valeur à recopier). */
const QUOTED = /«([^»]*)»/g;

describe("sources du périmètre : insécable écrite \\u00a0 avant « ; : ? ! »", () => {
  it("la liste des fichiers balayés est complète (dépôts compris) et sans aide aux tests", () => {
    expect(FILES).toEqual(expect.arrayContaining([
      "src/server/auth/startup.ts",
      "src/server/auth/bootstrap.ts",
      "src/server/auth/passwords.ts",
      "src/server/auth/session.ts",
      "src/server/auth/safe-log.ts",
      "src/server/auth/config.ts",
      "src/server/auth/errors.ts",
      "src/server/auth/repositories/database-compatibility.ts",
      "src/server/auth/repositories/media.ts",
    ]));
    expect(FILES.length).toBeGreaterThan(40);
    expect(FILES.filter((file) => TEST_HELPERS.has(file) || /\.test\./.test(file))).toEqual([]);
    // Les aides exclues existent bien à ce chemin : une exclusion périmée ne cache rien.
    expect([...TEST_HELPERS].filter((file) => !existsSync(path.join(ROOT, file)))).toEqual([]);
  });

  it("un fichier de code nommé comme une aide aux tests, mais dans un sous-dossier, reste balayé", () => {
    // Faux dépôt dans un dossier temporaire, hors du dépôt : rien n'est créé dans src/.
    const racine = mkdtempSync(path.join(os.tmpdir(), "tevee-t190-auth-"));
    try {
      const noms = [...TEST_HELPERS].map((file) => path.posix.basename(file));
      expect(noms).toEqual(["auth-test-helpers.ts", "qa-helpers.ts", "horloge-test-helpers.ts", "test-fixtures.ts"]);
      for (const dir of ["src/server/auth", "src/server/auth/repositories", "src/server/auth/outils/profond"]) {
        mkdirSync(path.join(racine, dir), { recursive: true });
        for (const nom of [...noms, "vrai-code.ts", "vrai-code.test.ts"]) writeFileSync(path.join(racine, dir, nom), "export {};\n");
      }
      const sous = (dir: string) => [...noms, "vrai-code.ts"].map((nom) => `${dir}/${nom}`);
      expect(authFiles("src/server/auth", racine).sort()).toEqual(
        ["src/server/auth/vrai-code.ts", ...sous("src/server/auth/repositories"), ...sous("src/server/auth/outils/profond")].sort(),
      );
    } finally {
      rmSync(racine, { recursive: true, force: true });
    }
  });

  it.each(FILES)("%s : aucune espace ordinaire ni fine avant « ; : ? ! » dans les textes", (file) => {
    const source = read(file);
    // Jamais de caractère invisible brut dans le source : la forme échappée seulement.
    expect(source).not.toMatch(/[\u00a0\u202f\u200b]/);
    expect(literalParts(source).filter((p) => BAD_SPACE.test(p))).toEqual([]);
  });

  it("commandes et valeurs à recopier (entre « ») : aucune insécable dedans", () => {
    const quoted = FILES.flatMap((file) => literalParts(read(file)).flatMap((p) => [...p.matchAll(QUOTED)].map((m) => m[1]!)));
    expect(quoted).toEqual(expect.arrayContaining([" openssl rand -base64 32 ", " https://ecrans.example.com "]));
    expect(quoted.filter((q) => /\\u00a0|\\u202f/.test(q))).toEqual([]);
  });

  it("les textes changés sont bien écrits avec \\u00a0 (pas un fichier vidé)", () => {
    expect(read("src/server/auth/startup.ts")).toContain(String.raw`warn(${"`"}Attention\u00a0: ${"$"}{line}${"`"})`);
    expect(read("src/server/auth/safe-log.ts")).toContain(String.raw`${"$"}{what} impossible\u00a0: ${"$"}{safeErrorLabel(error)}.`);
    expect(read("src/server/db/errors-without-data.ts")).toContain(String.raw`${"$"}{start}\u00a0: ${"$"}{code ?? safeErrorLabel(failure)}.`);
    expect(read("scripts/create-admin.ts")).toContain(String.raw`console.error("Échec\u00a0:", `);
    expect(read("scripts/create-admin.ts")).toContain(String.raw`await ask("E-mail de l'admin\u00a0: ")`);
    expect(read("src/server/auth/session.ts")).toContain(String.raw`n'a pas pu être supprimée\u00a0; elle reste en base`);
  });
});

describe("messages au texte exact", () => {
  it("mot de passe refusé (create-admin)", () => {
    expect(() => assertStrongPassword("court")).toThrow(`Mot de passe trop faible${NBSP}: 12 caractères minimum.`);
    expect(() => assertStrongPassword("x".repeat(200))).toThrow(`Mot de passe trop long${NBSP}: 128 caractères maximum.`);
    expect(() => assertStrongPassword("aaaaaaaaaaaa")).toThrow(`Mot de passe trop faible${NBSP}: variez les caractères.`);
  });

  it("configuration refusée ou risquée : insécable, la commande « openssl … » garde ses espaces ordinaires", () => {
    expect(() => resolveSecret("court", "production")).toThrow(
      `BETTER_AUTH_SECRET manquant ou trop court (32 caractères minimum)${NBSP}: générez une valeur aléatoire, par exemple avec « openssl rand -base64 32 ».`,
    );
    expect(() => resolveBaseURL("", "production")).toThrow(
      `BETTER_AUTH_URL manquant ou invalide${NBSP}: indiquez l'adresse publique de l'app, par exemple « https://ecrans.example.com ».`,
    );
    expect(authConfigWarnings({ NODE_ENV: "production" })).toEqual([
      `TRUSTED_PROXY_HOPS=0${NBSP}: l'adresse IP des visiteurs est inconnue. La limite de tentatives de connexion ` +
        `par adresse IP est alors désactivée (seules restent les limites par compte${NBSP}: 5 échecs en 15 minutes bloquent ` +
        `ce compte pour tout le monde). Un attaquant peut aussi remplir la table des tentatives en essayant beaucoup de comptes${NBSP}: ` +
        "les nouvelles connexions sont alors refusées pendant 15 minutes. Derrière un proxy (cas normal en production), réglez TRUSTED_PROXY_HOPS=1.",
    ]);
  });

  it("erreur sans donnée : « <action> impossible\\u00a0: <code>. »", () => {
    expect(safeFailure("Création d'un compte", Object.assign(new Error("x"), { code: "ECONNREFUSED" })).message).toBe(
      `Création d'un compte impossible${NBSP}: ECONNREFUSED.`,
    );
  });

  it("enregistrement du mot de passe en panne : texte exact, code gardé", async () => {
    const error = await hidingHash(() => Promise.reject(Object.assign(new Error("valeurs de la requête"), { code: "57P01" }))).catch((e: unknown) => e);
    expect(error).toMatchObject({ message: `Enregistrement du mot de passe impossible${NBSP}: erreur de la base de données.`, code: "57P01" });
  });

  describe("journal de better-auth", () => {
    let lines: string[];
    beforeEach(() => {
      lines = [];
      for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation((m) => void lines.push(String(m)));
    });
    afterEach(() => vi.restoreAllMocks());

    it("texte connu avec sa cause : une seule sorte d'espace, l'insécable", () => {
      logBetterAuth("error", "INTERNAL_SERVER_ERROR", Object.assign(new Error("x"), { code: "ECONNREFUSED" }));
      logBetterAuth("warn", "Invalid password");
      expect(lines).toEqual([
        `Connexion (better-auth, error)${NBSP}: INTERNAL_SERVER_ERROR — cause${NBSP}: ECONNREFUSED`,
        `Connexion (better-auth, warn)${NBSP}: Invalid password`,
      ]);
    });
  });
});

describe("create-admin : refus au texte exact", () => {
  let handle: DatabaseHandle;
  beforeEach(async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
  });
  afterEach(async () => {
    await handle.close();
  });

  it("base PostgreSQL sans --force-postgres, compte client déjà là", async () => {
    await expect(checkAdminDatabase("postgres://qa:qa@127.0.0.1:1/tevee")).rejects.toThrow(
      `Refusé${NBSP}: DATABASE_URL ne désigne pas une base PGlite. Pour créer un admin dans une vraie base, ajoutez le drapeau --force-postgres.`,
    );
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    await handle.db.insert(users).values({ email: "lea@tevee.example.com", name: "Léa", role: "client", clientId: client!.id });
    await expect(upsertAdmin(handle.db, { email: "lea@tevee.example.com", password: "un-mot-de-passe-solide" })).rejects.toThrow(
      `Cet e-mail appartient déjà à un compte client${NBSP}: choisissez une autre adresse.`,
    );
  });

  it("requête refusée par la base : « Requête à la base (…) impossible\\u00a0: CODE. »", async () => {
    const { db } = hideQueryData(handle);
    await db.insert(users).values({ email: "zoe@tevee.example.com", name: "Zoé", role: "admin" });
    const error = await db
      .insert(users)
      .values({ email: "zoe@tevee.example.com", name: "Zoé", role: "admin" })
      .then(() => null, (e: unknown) => e);
    expect((error as Error).message).toBe(`Requête à la base (insert users) impossible${NBSP}: 23505.`);
  });

  it("npm run create-admin : « Échec\\u00a0: » suivi du refus, une seule sorte d'espace", () => {
    const result = spawnSync(
      path.join(ROOT, "node_modules/.bin/tsx"),
      ["--conditions=react-server", "scripts/create-admin.ts", "--email", "a@tevee.example.com", "--password", "un-mot-de-passe-solide"],
      { cwd: ROOT, env: { ...process.env, NODE_ENV: "development", DATABASE_URL: "postgres://qa:qa@127.0.0.1:1/tevee" }, encoding: "utf8", timeout: 120_000 },
    );
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(
      `Échec${NBSP}: Refusé${NBSP}: DATABASE_URL ne désigne pas une base PGlite. Pour créer un admin dans une vraie base, ajoutez le drapeau --force-postgres.`,
    );
  }, 150_000);
});

describe("journal du démarrage et de /admin : « Attention\\u00a0: » suivi d'un texte de la base n'a plus qu'une sorte d'espace", () => {
  const URL_PG = "postgres://gerant_base:Mdp-Factice@hote.example.com:5432/tevee";
  let lines: string[];
  beforeEach(() => {
    lines = [];
    vi.spyOn(console, "warn").mockImplementation((m) => void lines.push(String(m)));
    vi.spyOn(console, "error").mockImplementation((m) => void lines.push(String(m)));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const onlyNbsp = () => {
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatch(/\u00a0[:;?!]/);
      expect(line).not.toMatch(/[ \u202f][;:?!]/);
    }
  };

  it("app : base plus récente, trois problèmes, puis lecture en panne", async () => {
    vi.stubEnv("DATABASE_URL", URL_PG);
    const error = Object.assign(new Error("panne"), { code: "ECONNRESET" });
    lireEtat.mockResolvedValueOnce({
      status: "newer",
      compatibility: { ok: true, problems: databaseProblems({ version: "120000", encoding: "SQL_ASCII", ctype: "C" }) },
    });
    lireEtat.mockResolvedValueOnce({ status: "current", compatibility: { ok: false, error } });
    lireEtat.mockRejectedValueOnce(Object.assign(new Error("refus"), { code: "28P01" }));
    const exit = vi.fn();
    for (let run = 0; run < 3; run++) await exitOnOutdatedDatabase(exit, undefined, { totalMs: 200, attemptMs: 50, pauseMs: 20 });
    expect(exit).not.toHaveBeenCalled();
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(new RegExp(`^Attention${NBSP}: La base de données est plus récente que cette version de l'application`));
    expect(lines[1]).toBe(`Attention${NBSP}: PostgreSQL 12${NBSP}: la recherche de la médiathèque ne marchera pas, passez à PostgreSQL 13 ou plus.`);
    expect(lines[4]).toMatch(new RegExp(`^Attention${NBSP}: impossible de vérifier que la base convient à la recherche de la médiathèque${NBSP}: `));
    expect(lines[5]).toMatch(new RegExp(`^Attention${NBSP}: impossible de vérifier que la base est à jour, .* Le serveur démarre quand même\\.$`));
    onlyNbsp();
  });

  it("app : configuration risquée (avertissement) et refusée (arrêt)", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(40));
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    vi.stubEnv("DATABASE_URL", URL_PG);
    vi.stubEnv("TRUSTED_PROXY_HOPS", "");
    vi.stubEnv("XIBO_CLIENT_SECRET", "");
    vi.stubEnv("FFMPEG_PATH", "");
    vi.stubEnv("FFPROBE_PATH", "");
    const exit = vi.fn();
    expect(exitOnInvalidConfig(exit)).toBe(true);
    expect(lines).toEqual([expect.stringMatching(new RegExp(`^Attention${NBSP}: TRUSTED_PROXY_HOPS=0${NBSP}: l'adresse IP`))]);
    vi.stubEnv("DATABASE_URL", "");
    expect(exitOnInvalidConfig(exit)).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines[1]).toMatch(new RegExp(`^Configuration invalide, le serveur ne démarre pas${NBSP}: DATABASE_URL manquant${NBSP}: `));
    onlyNbsp();
  });

  it("/admin : « Vue d'ensemble admin\\u00a0: » suivi du texte de la base", async () => {
    const db = { execute: vi.fn(() => Promise.reject(Object.assign(new Error("refus"), { code: "ECONNREFUSED" }))) } as unknown as Database;
    expect(await databaseCompatibilityRepository(db).problems({ userId: "admin-1", role: "admin", clientId: null })).toEqual([]);
    expect(lines).toEqual([
      `Vue d'ensemble admin${NBSP}: impossible de vérifier que la base convient à la recherche de la médiathèque${NBSP}: la base de données ne répond pas (code ECONNREFUSED). ` +
        "Vérifiez que PostgreSQL est démarré et que l'hôte et le port de DATABASE_URL sont justes.",
    ]);
    onlyNbsp();
  });
});
