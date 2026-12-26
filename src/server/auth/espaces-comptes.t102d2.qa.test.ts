// T102d2 — tests QA (cas limites) : espaces insécables des comptes et du
// démarrage. Textes vus seulement par l'équipe Tevee (journal du serveur,
// terminal de create-admin). On vérifie au texte exact, avec une seule sorte
// d'espace avant « ; : ? ! », et que les commandes à recopier entre « »
// gardent leurs espaces ordinaires. Le masquage des journaux de connexion
// (safe-log) reste sûr même quand la cause contient elle-même des insécables.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@/server/db";
import { databaseProblemMessage, databaseProblems } from "@/server/db/compatibility";
import { hideQueryData } from "@/server/db/errors-without-data";
import type { PostgresDatabaseState } from "@/server/db/migration-state";
import { users } from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { databaseCompatibilityRepository } from "./repositories/database-compatibility";
import { logBetterAuth, safeErrorLabel, safeFailure } from "./safe-log";
import { exitOnInvalidConfig, exitOnOutdatedDatabase } from "./startup";

const lireEtat = vi.hoisted(() => vi.fn<(url: string, timeoutMs?: number) => Promise<PostgresDatabaseState>>());
vi.mock("@/server/db/migration-state", async (original) => {
  const real = await original<typeof import("@/server/db/migration-state")>();
  lireEtat.mockImplementation(real.readPostgresMigrationState);
  return { ...real, readPostgresMigrationState: lireEtat };
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const SECRET_VALUE = "Mdp-Factice-QA-42";
const STRONG = "mot-de-passe-solide-2026";

/** Une seule sorte d'espace avant « ; : ? ! » : l'insécable (jamais l'ordinaire ni la fine). */
function expectNbspOnlyBeforeSigns(text: string): void {
  expect(text, text).not.toMatch(/[ \u202f][;:?!]/);
}

/** Ce qui est entre « » : une commande ou une valeur à recopier, sans insécable. */
function expectQuotedWithoutNbsp(text: string): void {
  for (const match of text.matchAll(/«([^»]*)»/g)) expect(match[1], text).not.toMatch(/[\u00a0\u202f]/);
}

/** Message de l'erreur d'une promesse qui DOIT échouer. */
async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  let error: unknown;
  try {
    await promise;
  } catch (e) {
    error = e;
  }
  expect(error, "la promesse aurait dû échouer").toBeInstanceOf(Error);
  return (error as Error).message;
}

function captureConsole(): string[] {
  const lines: string[] = [];
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...parts: unknown[]) => void lines.push(parts.map(String).join(" ")));
  }
  return lines;
}

describe("safe-log : masquage sûr avec les nouveaux textes et des causes pleines d'insécables", () => {
  let lines: string[];
  beforeEach(() => {
    lines = captureConsole();
  });
  afterEach(() => vi.restoreAllMocks());

  it("texte inconnu avec insécables et e-mail : masqué, ligne au texte exact", () => {
    logBetterAuth("error", `Utilisateur introuvable${NBSP}: lea@tevee.example.com${NNBSP}; mot de passe${NBSP}: ${SECRET_VALUE}`);
    expect(lines).toEqual([`Connexion (better-auth, error)${NBSP}: message masqué (texte non prévu, il peut contenir une donnée)`]);
  });

  it("texte connu recopié avec une insécable à la place d'une espace : il n'est plus reconnu, donc masqué", () => {
    logBetterAuth("warn", `Invalid${NBSP}password`);
    logBetterAuth("warn", "Invalid password ");
    expect(lines).toEqual([
      `Connexion (better-auth, warn)${NBSP}: message masqué (texte non prévu, il peut contenir une donnée)`,
      `Connexion (better-auth, warn)${NBSP}: message masqué (texte non prévu, il peut contenir une donnée)`,
    ]);
  });

  it("cause dont le message contient insécables et secret : seul le code est écrit", () => {
    const cause = Object.assign(new Error(`connexion refusée${NBSP}: postgres://qa:${SECRET_VALUE}@hote.example.com/tevee`), { code: "28P01" });
    logBetterAuth("error", "Failed to create session", cause);
    expect(lines).toEqual([`Connexion (better-auth, error)${NBSP}: Failed to create session — cause${NBSP}: 28P01`]);
    expect(lines.join("\n")).not.toContain(SECRET_VALUE);
  });

  it("l'erreur passée comme message (better-auth le fait) : texte masqué, cause par son code", () => {
    const error = Object.assign(new Error(`valeurs${NBSP}: ${SECRET_VALUE}`), { code: "ECONNREFUSED" });
    logBetterAuth("error", error);
    expect(lines).toEqual([
      `Connexion (better-auth, error)${NBSP}: message masqué (texte non prévu, il peut contenir une donnée) — cause${NBSP}: ECONNREFUSED`,
    ]);
  });

  it("code avec une insécable dedans : refusé comme code, on retombe sur le nom de la cause", () => {
    const cause = Object.assign(new Error(SECRET_VALUE), { code: `ECONN${NBSP}REFUSED` });
    expect(safeErrorLabel(cause)).toMatch(/^Error( \(src\/[^)]+\))?$/);
    const named = Object.assign(new Error(SECRET_VALUE), { name: `Type${NBSP}Error` });
    expect(safeErrorLabel(named)).toMatch(/^inconnue( \(src\/[^)]+\))?$/);
    for (const label of [safeErrorLabel(cause), safeErrorLabel(named)]) {
      expect(label).not.toContain(SECRET_VALUE);
      expect(label).not.toMatch(/[\u00a0\u202f]/);
    }
  });

  it("message qui imite un appel de notre code après une insécable : l'endroit faux n'est jamais repris", () => {
    const error = new TypeError(`boom${NBSP}: ${SECRET_VALUE}\n    at piege (/app/src/server/auth/piege.ts:1:1)`);
    const label = safeErrorLabel(error);
    expect(label).toMatch(/^TypeError \(src\/server\/auth\/espaces-comptes\.t102d2\.qa\.test\.ts:\d+\)$/);
    expect(label).not.toContain("piege");
    logBetterAuth("error", "INTERNAL_SERVER_ERROR", error);
    expect(lines).toEqual([`Connexion (better-auth, error)${NBSP}: INTERNAL_SERVER_ERROR — cause${NBSP}: ${label}`]);
    expect(lines.join("\n")).not.toContain(SECRET_VALUE);
  });

  it("pile dont l'en-tête ne correspond pas au message (message changé après coup) : aucun endroit lu", () => {
    const error = new TypeError("avant");
    // La pile est mise en forme à sa première lecture : on la lit avant de changer le message.
    expect(error.stack).toMatch(/^TypeError: avant\n/);
    error.message = `après${NBSP}: ${SECRET_VALUE}`;
    expect(safeErrorLabel(error)).toBe("TypeError");
  });

  it("safeFailure : « <action> impossible\\u00a0: <étiquette>. », une seule sorte d'espace, rien du message d'origine", () => {
    const withCode = safeFailure("Changement de mot de passe", Object.assign(new Error(`a${NBSP}: ${SECRET_VALUE}`), { code: "57P01" }));
    expect(withCode.message).toBe(`Changement de mot de passe impossible${NBSP}: 57P01.`);
    expect(withCode.cause).toBeUndefined();
    const withoutCode = safeFailure("Connexion", new RangeError(`b${NNBSP}; ${SECRET_VALUE}`));
    expect(withoutCode.message).toMatch(
      new RegExp(`^Connexion impossible${NBSP}: RangeError \\(src/server/auth/espaces-comptes\\.t102d2\\.qa\\.test\\.ts:\\d+\\)\\.$`),
    );
    expect(safeFailure("Déconnexion", "pas une erreur").message).toBe(`Déconnexion impossible${NBSP}: inconnue.`);
    for (const error of [withCode, withoutCode]) {
      expect(error.message).not.toContain(SECRET_VALUE);
      expect(error.stack ?? "").not.toContain(SECRET_VALUE);
      expectNbspOnlyBeforeSigns(error.message);
    }
  });
});

describe("page de panne (T84a) : les deux formules « … impossible\\u00a0: CODE. » restent reconnues", () => {
  // Même expression que src/app/pages-panne.t84a.test.tsx, élargie à tout code.
  const PANNE = /^(Requête à la base \((select|insert|update|delete) [a-z_, ]+\)|Requête à la base \(transaction\)|Lecture de la session) impossible\u00a0: ([A-Z0-9_]+|[A-Za-z]+Error \(src\/[^)]+\))\.$/;
  let handle: ReturnType<typeof createDatabase>;
  beforeEach(async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
  });
  afterEach(async () => {
    await handle.close();
  });

  it("requête refusée par la base et lecture de la session : même fin, insécable", async () => {
    const { db } = hideQueryData(handle);
    await db.insert(users).values({ email: "zoe@tevee.example.com", name: "Zoé", role: "admin" });
    const query = await rejectionMessage(db.insert(users).values({ email: "zoe@tevee.example.com", name: "Zoé", role: "admin" }).then(() => undefined));
    expect(query).toBe(`Requête à la base (insert users) impossible${NBSP}: 23505.`);
    const session = safeFailure("Lecture de la session", Object.assign(new Error("x"), { code: "ECONNREFUSED" })).message;
    expect(session).toBe(`Lecture de la session impossible${NBSP}: ECONNREFUSED.`);
    for (const message of [query, session]) {
      expect(message).toMatch(PANNE);
      // L'ancienne écriture (espace ordinaire) n'est plus produite.
      expect(message).not.toContain(" impossible :");
      expect(message).not.toContain(`zoe@tevee.example.com`);
    }
  });

  it("requête sans code (bug) : « … impossible\\u00a0: TypeError (src/…:N). », sans le message d'origine", async () => {
    const { db } = hideQueryData(handle);
    const piege = { toString: () => { throw new TypeError(`piège${NBSP}: ${SECRET_VALUE}`); } };
    const message = await rejectionMessage(
      db.select().from(users).where(eq(users.email, piege as unknown as string)).then(() => undefined),
    );
    expect(message).not.toContain(SECRET_VALUE);
    expectNbspOnlyBeforeSigns(message);
    expect(message).toMatch(PANNE);
    expect(message).toMatch(new RegExp(`^Requête à la base \\(select users\\) impossible${NBSP}: TypeError \\(src/`));
  });
});

describe("démarrage avec une configuration invalide ou risquée : texte exact", () => {
  let errors: string[];
  let warnings: string[];
  const exit = vi.fn();
  const warn = (message: string) => void warnings.push(message);
  beforeEach(() => {
    errors = [];
    warnings = [];
    exit.mockReset();
    vi.spyOn(console, "error").mockImplementation((m: unknown) => void errors.push(String(m)));
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(40));
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    vi.stubEnv("DATABASE_URL", "postgres://qa:qa@hote.example.com:5432/tevee");
    vi.stubEnv("XIBO_CLIENT_SECRET", "");
    vi.stubEnv("FFMPEG_PATH", "");
    vi.stubEnv("FFPROBE_PATH", "");
    vi.stubEnv("STORAGE_LOW_FREE_MB", "");
    vi.stubEnv("STORAGE_RESERVE_MB", "");
    vi.stubEnv("AUTORISER_HTTP_LOCAL", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const refused = (expected: string) => {
    expect(exitOnInvalidConfig(exit, warn)).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toEqual([`Configuration invalide, le serveur ne démarre pas${NBSP}: ${expected}`]);
    expect(warnings).toEqual([]);
    expectNbspOnlyBeforeSigns(errors[0]!);
    expectQuotedWithoutNbsp(errors[0]!);
  };

  it.each([
    ["absent", ""],
    ["trop court", "court"],
    ["« change-moi »", "change-moi"],
    ["que des espaces", " ".repeat(40)],
  ])("BETTER_AUTH_SECRET %s : refus, la commande « openssl rand -base64 32 » garde ses espaces ordinaires", (_, value) => {
    vi.stubEnv("BETTER_AUTH_SECRET", value);
    refused(
      `BETTER_AUTH_SECRET manquant ou trop court (32 caractères minimum)${NBSP}: générez une valeur aléatoire, par exemple avec « openssl rand -base64 32 ».`,
    );
    expect(errors[0]).toContain("« openssl rand -base64 32 »");
  });

  it("NODE_ENV écrit «  Production  » : même refus (T14zf)", () => {
    vi.stubEnv("NODE_ENV", "  Production  ");
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    refused(
      `BETTER_AUTH_SECRET manquant ou trop court (32 caractères minimum)${NBSP}: générez une valeur aléatoire, par exemple avec « openssl rand -base64 32 ».`,
    );
  });

  it.each([["absente", ""], ["illisible", "pas une adresse"], ["que des espaces", "   "]])(
    "BETTER_AUTH_URL %s : refus au texte exact",
    (_, value) => {
      vi.stubEnv("BETTER_AUTH_URL", value);
      refused(
        `BETTER_AUTH_URL manquant ou invalide${NBSP}: indiquez l'adresse publique de l'app, par exemple « https://ecrans.example.com ».`,
      );
      expect(errors[0]).toContain("« https://ecrans.example.com »");
    },
  );

  it("BETTER_AUTH_URL en http en production : refus (les « : » de https:// sans espace)", () => {
    vi.stubEnv("BETTER_AUTH_URL", "http://ecrans.example.com");
    refused("BETTER_AUTH_URL doit commencer par https:// en production (sinon le cookie de session circulerait en clair).");
  });

  it.each(["abc", "11", "-1", "1.5"])("TRUSTED_PROXY_HOPS=%s : refus au texte exact", (value) => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", value);
    refused("TRUSTED_PROXY_HOPS doit être un nombre entier entre 0 et 10 (nombre de proxys devant l'app).");
  });

  it.each(["0", "", " 0 "])("TRUSTED_PROXY_HOPS=«%s» en production : démarre, avertissement au texte exact", (value) => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", value);
    expect(exitOnInvalidConfig(exit, warn)).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      `Attention${NBSP}: TRUSTED_PROXY_HOPS=0${NBSP}: l'adresse IP des visiteurs est inconnue. La limite de tentatives de connexion ` +
        `par adresse IP est alors désactivée (seules restent les limites par compte${NBSP}: 5 échecs en 15 minutes bloquent ` +
        `ce compte pour tout le monde). Un attaquant peut aussi remplir la table des tentatives en essayant beaucoup de comptes${NBSP}: ` +
        "les nouvelles connexions sont alors refusées pendant 15 minutes. Derrière un proxy (cas normal en production), réglez TRUSTED_PROXY_HOPS=1.",
    ]);
    expectNbspOnlyBeforeSigns(warnings[0]!);
    // « TRUSTED_PROXY_HOPS=1 » (valeur à recopier) : aucune insécable dedans.
    expect(warnings[0]).toMatch(/réglez TRUSTED_PROXY_HOPS=1\.$/);
  });

  it("configuration correcte : ni refus, ni avertissement", () => {
    expect(exitOnInvalidConfig(exit, warn)).toBe(true);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("« Attention\\u00a0: » + problème de compatibilité de la base : une seule sorte d'espace", () => {
  let warnings: string[];
  let errors: string[];
  const exit = vi.fn();
  beforeEach(() => {
    warnings = [];
    errors = [];
    exit.mockReset();
    vi.spyOn(console, "error").mockImplementation((m: unknown) => void errors.push(String(m)));
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DATABASE_URL", "postgres://qa:qa@hote.example.com:5432/tevee");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    lireEtat.mockReset();
  });

  const start = async (state: PostgresDatabaseState) => {
    lireEtat.mockResolvedValueOnce(state);
    await exitOnOutdatedDatabase(exit, (m) => void warnings.push(m), { totalMs: 200, attemptMs: 50, pauseMs: 20 });
    expect(exit).not.toHaveBeenCalled();
    for (const line of warnings) {
      expect(line.startsWith(`Attention${NBSP}: `), line).toBe(true);
      expectNbspOnlyBeforeSigns(line);
      expectQuotedWithoutNbsp(line);
    }
  };

  it("version et encodage illisibles : les commandes « SHOW …; » gardent leur forme", async () => {
    await start({ status: "current", compatibility: { ok: true, problems: databaseProblems({ version: "abc", encoding: "", ctype: "fr_FR.UTF-8" }) } });
    expect(warnings).toEqual([
      `Attention${NBSP}: version de PostgreSQL illisible${NBSP}: vérifiez qu'il s'agit de PostgreSQL 13 ou plus (« SHOW server_version; »), sinon la recherche de la médiathèque ne marchera pas.`,
      `Attention${NBSP}: encodage de la base illisible${NBSP}: vérifiez qu'il s'agit d'UTF8 (« SHOW server_encoding; »), sinon la recherche de la médiathèque ne marchera pas.`,
    ]);
  });

  it("réglage de la base qui contient lui-même « : » ou une insécable : jamais recopié (illisible)", async () => {
    const problems = databaseProblems({ version: "160000", encoding: "UTF8", ctype: `C : faux message` });
    const nbsp = databaseProblems({ version: "160000", encoding: "UTF8", ctype: `fr${NBSP}FR` });
    await start({ status: "current", compatibility: { ok: true, problems: [...problems, ...nbsp] } });
    const illisible =
      `Attention${NBSP}: réglage LC_CTYPE de la base illisible${NBSP}: vérifiez qu'il ne vaut ni C ni POSIX ` +
      "(« SELECT datctype FROM pg_database WHERE datname = current_database(); »), sinon la recherche de la médiathèque ne reconnaît pas les majuscules accentuées.";
    expect(warnings).toEqual([illisible, illisible]);
    expect(warnings.join("\n")).not.toContain("faux message");
  });

  it("base plus récente puis trois problèmes (builtin) : chaque ligne commence par « Attention\\u00a0: »", async () => {
    const problems = databaseProblems({ version: "170000", encoding: "SQL_ASCII", ctype: "C", provider: "b", locale: "C" });
    expect(problems.length).toBeGreaterThanOrEqual(2);
    await start({ status: "newer", compatibility: { ok: true, problems } });
    expect(warnings[0]).toBe(
      `Attention${NBSP}: La base de données est plus récente que cette version de l'application (retour à une ancienne version${NBSP}?). ` +
        `Certaines pages peuvent mal fonctionner${NBSP}: réinstallez la version récente, ou restaurez la sauvegarde faite avant la mise à jour.`,
    );
    expect(warnings.slice(1)).toEqual(problems.map((p) => `Attention${NBSP}: ${databaseProblemMessage(p)}`));
    expect(warnings[2]).toMatch(new RegExp(`^Attention${NBSP}: base au fournisseur de langue « builtin » avec la locale « C »${NBSP}: `));
  });

  it("lecture en panne, message d'origine plein d'insécables : jamais recopié", async () => {
    const error = Object.assign(new Error(`mot de passe${NBSP}: ${SECRET_VALUE}`), { code: "28P01" });
    lireEtat.mockRejectedValueOnce(error);
    await exitOnOutdatedDatabase(exit, (m) => void warnings.push(m), { totalMs: 200, attemptMs: 50, pauseMs: 20 });
    expect(warnings).toEqual([
      `Attention${NBSP}: impossible de vérifier que la base est à jour, PostgreSQL refuse la connexion (code 28P01). ` +
        "Vérifiez l'utilisateur et le mot de passe dans DATABASE_URL. Le serveur démarre quand même.",
    ]);
    expectNbspOnlyBeforeSigns(warnings[0]!);
  });

  it("base en retard : arrêt, texte sans signe, commande « npm run db:migrate » intacte", async () => {
    lireEtat.mockResolvedValueOnce({ status: "late", missing: 2 });
    await exitOnOutdatedDatabase(exit, (m) => void warnings.push(m), { totalMs: 200, attemptMs: 50, pauseMs: 20 });
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toEqual([
      "Le serveur ne démarre pas. La base de données est en retard sur cette version de l'application (2 mises à jour n'ont pas été appliquées). " +
        "Dans le dossier de l'application, lancez « npm run db:migrate », puis recommencez.",
    ]);
    expectQuotedWithoutNbsp(errors[0]!);
  });

  it("/admin : « Vue d'ensemble admin\\u00a0: » + panne sans code, message d'origine jamais recopié", async () => {
    const lines = captureConsole();
    const db = {
      execute: vi.fn(() => Promise.reject(new Error(`requête${NBSP}: ${SECRET_VALUE}`))),
    } as unknown as Database;
    expect(await databaseCompatibilityRepository(db).problems({ userId: "admin-1", role: "admin", clientId: null })).toEqual([]);
    expect(lines).toEqual([
      `Vue d'ensemble admin${NBSP}: impossible de vérifier que la base convient à la recherche de la médiathèque${NBSP}: erreur inattendue de la base de données.`,
    ]);
    expectNbspOnlyBeforeSigns(lines[0]!);
  });
});

describe("npm run create-admin lancé pour de vrai : sortie au texte exact", () => {
  let dir: string;
  let url: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tevee-qa-t102d2-"));
    url = `pglite:${dir}`;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function createAdmin(args: string[], databaseUrl: string, input?: string) {
    const result = spawnSync(TSX, ["--conditions=react-server", "scripts/create-admin.ts", ...args], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "development", DATABASE_URL: databaseUrl },
      input,
      encoding: "utf8",
      timeout: 150_000,
    });
    return { code: result.status, stdout: result.stdout, stderr: result.stderr.trim() };
  }

  const expectOneSpaceKind = (...outputs: string[]) => {
    for (const output of outputs) expectNbspOnlyBeforeSigns(output);
  };

  it("refus avant toute question : base absente, base en mémoire, mot de passe trop faible", () => {
    const help =
      "Dans le fichier .env.local, réglez DATABASE_URL sur l'adresse de la base PostgreSQL " +
      "(postgres://utilisateur:motdepasse@hote:5432/base), ou en local sur un dossier (pglite:./.pglite/dev).";
    const absent = createAdmin(["--email", "a@tevee.example.com", "--password", STRONG], "");
    expect(absent.code).toBe(1);
    expect(absent.stderr).toBe(`Échec${NBSP}: DATABASE_URL manquant${NBSP}: aucune base n'est indiquée. ${help}`);
    const memory = createAdmin(["--email", "a@tevee.example.com", "--password", STRONG], "pglite:memory");
    expect(memory.code).toBe(1);
    expect(memory.stderr).toBe(`Échec${NBSP}: DATABASE_URL désigne une base en mémoire${NBSP}: tout serait perdu à la fin de la commande. ${help}`);
    const weak = createAdmin(["--email", "a@tevee.example.com", "--password", "court"], url);
    expect(weak.code).toBe(1);
    expect(weak.stderr).toBe(`Échec${NBSP}: Mot de passe trop faible${NBSP}: 12 caractères minimum.`);
    const simple = createAdmin(["--email", "a@tevee.example.com", "--password", "aaaaaaaaaaaaaaaa"], url);
    expect(simple.code).toBe(1);
    expect(simple.stderr).toBe(`Échec${NBSP}: Mot de passe trop faible${NBSP}: variez les caractères.`);
    expectOneSpaceKind(absent.stderr, memory.stderr, weak.stderr, simple.stderr);
    for (const run of [absent, memory, weak, simple]) expect(run.stdout).toBe("");
  }, 300_000);

  it("questions posées au terminal : insécable avant « : », mots de passe différents refusés", () => {
    const run = createAdmin([], url, `zoe@tevee.example.com\n${STRONG}\n${STRONG}-autre\n`);
    expect(run.code).toBe(1);
    expect(run.stdout).toBe(
      `E-mail de l'admin${NBSP}: Mot de passe (12 caractères minimum)${NBSP}: \nConfirmez le mot de passe${NBSP}: \n`,
    );
    expect(run.stderr).toBe(`Échec${NBSP}: Les deux mots de passe ne correspondent pas.`);
    expect(`${run.stdout}${run.stderr}`).not.toContain(STRONG);
    expectOneSpaceKind(run.stdout, run.stderr);
  }, 150_000);

  it("compte existant désactivé : « existait déjà\\u00a0: » puis « Attention\\u00a0: ce compte est désactivé »", async () => {
    const first = createAdmin(["--email", "Zoe@Tevee.example.com", "--password", STRONG], url);
    expect(first.stderr).toBe("");
    expect(first.code).toBe(0);
    expect(first.stdout).toBe("Compte admin créé pour zoe@tevee.example.com.\n");
    const handle = createDatabase(url);
    try {
      await handle.db.update(users).set({ active: false }).where(eq(users.email, "zoe@tevee.example.com"));
    } finally {
      await handle.close();
    }
    const second = createAdmin(["--email", "zoe@tevee.example.com", "--password", `${STRONG}-bis`], url);
    expect(second.stderr).toBe("");
    expect(second.code).toBe(0);
    expect(second.stdout).toBe(
      `Le compte zoe@tevee.example.com existait déjà${NBSP}: son mot de passe a été remplacé et ses sessions fermées.\n` +
        `Attention${NBSP}: ce compte est désactivé, il ne pourra pas se connecter.\n`,
    );
    expectOneSpaceKind(second.stdout);
  }, 300_000);
});
