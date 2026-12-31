// T102d3 : textes français de src/server/xibo, src/server/media, des cinq
// lignes de journal de src/app (« … impossible\u00a0: CODE. ») et des scripts
// scripts/e2e-*.ts écrits avec l'espace insécable avant « ; : ? ! », comme
// T100b et T102a à T102d2. Dernier ticket de la série T102.
//
// Ces textes ne sont vus que par l'équipe Tevee : journal du serveur, terminal,
// détail technique d'une tâche (`jobs.error`, page admin). Un message d'erreur
// de Xibo ou des outils média peut être écrit en base (`jobs.error`, message
// d'alerte « tâche en échec »), mais aucun code ne le relit par son contenu :
// le commerçant reçoit toujours un texte générique traduit, et le dédoublonnage
// des alertes ne dépend pas du texte (T102c1). Exceptions gardées à l'espace
// ordinaire : les anciens textes enregistrés en base, recopiés mot pour mot
// (alias de `FORMER_TEXTS` dans media/library.ts, messages « ancien format »
// des scripts e2e), et les aides aux tests (exclues par chemin complet).
import { readdirSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { exitOnInvalidConfig } from "@/server/auth/startup";
import { handleUploadRequest, SPACE_HEADER, UPLOAD_SERVER_ERROR } from "@/server/media/http";
import { clientMessageForJob, DELETE_FAILED_GENERIC, UPLOAD_FAILED_GENERIC } from "@/server/media/library";
import { MAGIC } from "@/server/media/test-samples";
import { readMediaToolPaths } from "@/server/media/tool-paths";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { CAPTURE_FAILED_GENERIC, clientCaptureFailure } from "@/server/screens/capture-errors";
import { XiboClient } from "@/server/xibo/client";
import { readXiboConfigFromEnv } from "@/server/xibo/config";
import { formatXiboDate } from "@/server/xibo/dates";
import type { XiboError } from "@/server/xibo/errors";
import { XiboHttp } from "@/server/xibo/http";
import { assertXiboClientSecret } from "@/server/xibo/secret";
import { NBSP } from "@/test-utils/espaces";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";

const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

/**
 * Aides aux tests de src/server/xibo et src/server/media, exclues par chemin
 * complet : leurs textes ne sont lus que dans les rapports de Vitest.
 */
const TEST_HELPERS = new Set(["src/server/xibo/test-utils.ts", "src/server/media/test-samples.ts"]);

/** Fichiers de code d'un dossier (sous-dossiers compris), hors tests et aides aux tests. */
function codeFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return codeFiles(file);
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name) || TEST_HELPERS.has(file)) return [];
    return [file];
  });
}

/**
 * Les quatre fichiers de src/app qui portent les cinq lignes de journal
 * « … impossible\u00a0: CODE. » (deux dans diffusion-express, une dans chacun des trois autres).
 */
const APP_FILES = [
  "src/app/(client)/diffusion-express/actions.ts",
  "src/app/(client)/campagnes/actions.ts",
  "src/app/(client)/ecrans/actions.ts",
  "src/app/(client)/ecrans/today.tsx",
];
const E2E_SCRIPTS = readdirSync(path.join(ROOT, "scripts"))
  .filter((name) => /^e2e-.*\.ts$/.test(name))
  .map((name) => `scripts/${name}`);

const FILES = [...codeFiles("src/server/xibo"), ...codeFiles("src/server/media"), ...APP_FILES, ...E2E_SCRIPTS];

/**
 * Textes gardés exprès à l'espace ordinaire, mot pour mot : anciens textes
 * enregistrés en base avant T100b (ils doivent rester reconnus tels quels).
 */
const KEPT: Record<string, string[]> = {
  // Alias d'un ancien texte de `jobs.error` (T39), comparé à la sorte d'espace près (TextMap).
  "src/server/media/library.ts": [
    "Les vidéos MOV (iPhone) ne peuvent pas être converties sur le serveur pour le moment : exportez-la en MP4, puis réessayez.",
  ],
  // Alerte « ancien format » (avant T42) écrite en base exprès : elle exerce la relecture des anciennes alertes.
  "scripts/e2e-alertes.ts": ["] Tâche « upload_media » en échec : Xibo a répondu 500 sur POST /api/library"],
  "scripts/e2e-telephone.ts": ["[tâche e2e-tel] Tâche « upload_media » en échec : Xibo a répondu 500 sur POST /api/library"],
};

/**
 * Morceaux de texte (hors `${…}`) des chaînes du source, commentaires et
 * expressions régulières exclus (même balayage que T102a à T102d2). Une chaîne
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

describe("sources du périmètre : insécable écrite \\u00a0 avant « ; : ? ! »", () => {
  it("la liste des fichiers balayés est complète et sans test ni aide aux tests", () => {
    expect(FILES).toEqual(
      expect.arrayContaining([
        "src/server/xibo/client.ts",
        "src/server/xibo/http.ts",
        "src/server/xibo/ids.ts",
        "src/server/xibo/config.ts",
        "src/server/xibo/dates.ts",
        "src/server/xibo/secret.ts",
        "src/server/media/http.ts",
        "src/server/media/tools.ts",
        "src/server/media/library.ts",
        "src/server/media/import.ts",
        "src/server/media/delete.ts",
        "src/server/media/tool-paths.ts",
        ...APP_FILES,
        "scripts/e2e-alertes.ts",
        "scripts/e2e-parcours.ts",
        "scripts/e2e-qa-telephone.ts",
      ]),
    );
    expect(E2E_SCRIPTS.length).toBeGreaterThan(10);
    expect(FILES.filter((file) => TEST_HELPERS.has(file) || /\.test\./.test(file))).toEqual([]);
  });

  it.each(FILES)("%s : aucune espace ordinaire ni fine avant « ; : ? ! » dans les textes (hors anciens textes gardés)", (file) => {
    const source = read(file);
    // Jamais de caractère invisible brut dans le source : la forme échappée seulement.
    expect(source).not.toMatch(/[\u00a0\u202f\u200b]/);
    const kept = KEPT[file] ?? [];
    expect(literalParts(source).filter((p) => BAD_SPACE.test(p) && !kept.includes(p))).toEqual([]);
  });

  it("les anciens textes gardés existent toujours mot pour mot (exception qui ne cache rien)", () => {
    for (const [file, texts] of Object.entries(KEPT)) {
      const parts = literalParts(read(file));
      for (const text of texts) expect(parts, `${file} : ${text}`).toContain(text);
    }
  });

  it("les textes changés sont bien écrits avec \\u00a0 (pas un fichier vidé)", () => {
    expect(read("src/server/xibo/http.ts")).toContain(String.raw`? ${"`"} Xibo indique\u00a0: « ${"$"}{xiboMessage} ».${"`"}`);
    expect(read("src/server/media/http.ts")).toContain(String.raw`Médiathèque\u00a0: envoi en erreur\u00a0: ${"$"}{safeErrorLabel(error)}.`);
    expect(read("src/app/(client)/ecrans/today.tsx")).toContain(String.raw`Programme du jour impossible à lire\u00a0: ${"$"}{safeErrorLabel(cause)}.`);
    expect(read("scripts/e2e-parcours.ts")).toContain(String.raw`new Error("Refusé\u00a0: base PGlite uniquement.")`);
    expect(read("scripts/e2e-parcours.ts")).toContain(String.raw`console.error("Échec\u00a0:", `);
  });
});

describe("messages réels au texte exact", () => {
  /** Client Xibo branché sur une fausse fonction `fetch` (aucun réseau). */
  function clientWith(answer: (url: string) => Response): XiboClient {
    return new XiboClient({
      url: "http://localhost:4010",
      clientId: "exemple",
      clientSecret: "valeur-factice-des-tests",
      retries: 0,
      retryBaseDelayMs: 0,
      timeoutMs: 2000,
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/authorize/access_token")) return Response.json({ access_token: "jeton-factice", expires_in: 3600 });
        return answer(url);
      },
    });
  }
  const failure = (promise: Promise<unknown>) => promise.then(() => null, (e: unknown) => e as XiboError);

  it("Xibo en erreur (500) avec son message : GET et POST au résultat incertain", async () => {
    const xibo = clientWith(() => Response.json({ error: { message: "panne simulée" } }, { status: 500 }));
    expect((await failure(xibo.getAbout()))?.message).toBe(
      `Xibo est en erreur (code 500) pour GET /about, après 1 essai(s). Xibo indique${NBSP}: « panne simulée ».`,
    );
    expect((await failure(xibo.createFolder({ text: "Dossier" })))?.message).toBe(
      `Xibo est en erreur (code 500) pour POST /folders${NBSP}; l'opération a peut-être été faite, vérifier avant de recommencer. ` +
        `Xibo indique${NBSP}: « panne simulée ».`,
    );
  });

  it("Xibo redirige, réponse inattendue, fichier refusé", async () => {
    const redirect = clientWith(() => new Response(null, { status: 301, headers: { location: "http://localhost:4011/" } }));
    expect((await failure(redirect.getAbout()))?.message).toBe(
      `Xibo redirige vers une autre adresse (code 301) pour GET /about${NBSP}: corrigez XIBO_URL (http ou https, nom de domaine, chemin).`,
    );
    const notAList = clientWith(() => Response.json({ pas: "une liste" }));
    expect((await failure(notAList.listDisplays()))?.message).toBe(`Réponse inattendue de Xibo pour GET /display${NBSP}: une liste était attendue.`);
    const refused = clientWith(() => Response.json({ files: [{ name: "a.png", error: "quota dépassé" }] }));
    const file = new Blob([MAGIC.png() as BlobPart], { type: "image/png" });
    expect((await failure(refused.uploadMedia({ file, fileName: "a.png" })))?.message).toBe(
      `Xibo a refusé le fichier « a.png »${NBSP}: « quota dépassé ».`,
    );
  });

  it("envoi de fichier hors POST : refusé avant tout appel, au texte exact", async () => {
    let calls = 0;
    const http = new XiboHttp({
      url: "http://localhost:4010",
      clientId: "exemple",
      clientSecret: "valeur-factice-des-tests",
      retries: 0,
      fetch: async () => {
        calls += 1;
        return Response.json({ access_token: "jeton-factice", expires_in: 3600 });
      },
    });
    for (const method of ["PUT", "DELETE"] as const) {
      const e = await failure(http.request(method, "/library/{mediaId}", { path: { mediaId: 1 }, multipart: { params: {}, files: {} } }));
      expect(e?.message).toBe(`Envoi de fichier impossible en ${method}${NBSP}: Xibo n'accepte le multipart qu'en POST.`);
    }
    expect(calls).toBe(0);
  });

  it("dates et configuration Xibo refusées", () => {
    expect(() => formatXiboDate(new Date(Number.NaN))).toThrow(`Date invalide${NBSP}: impossible de l'envoyer à Xibo.`);
    expect(() => formatXiboDate("2026-03-29T02:30:00")).toThrow(`Date « 2026-03-29T02:30:00 » au mauvais format${NBSP}: attendu AAAA-MM-JJ HH:MM:SS.`);
    expect(() => readXiboConfigFromEnv({})).toThrow(
      `Configuration Xibo incomplète${NBSP}: variable(s) manquante(s) XIBO_URL, XIBO_CLIENT_ID, XIBO_CLIENT_SECRET.`,
    );
    expect(() => assertXiboClientSecret("court")).toThrow(
      `XIBO_CLIENT_SECRET est trop court (moins de 16 caractères)${NBSP}: copiez le secret complet de l'application créée dans Xibo (menu Applications). ` +
        "En local, utilisez la valeur de .env.example.",
    );
    expect(() => readMediaToolPaths({ FFMPEG_PATH: "   " })).toThrow(
      `FFMPEG_PATH ne contient que des espaces${NBSP}: indiquez le chemin du programme (ex. /usr/bin/ffmpeg) ou retirez la ligne.`,
    );
    expect(() => readMediaToolPaths({ FFPROBE_PATH: "/usr/bin/ffprobe\n" })).toThrow(
      `FFPROBE_PATH contient un caractère de contrôle (retour à la ligne, tabulation…)${NBSP}: indiquez seulement le chemin du programme.`,
    );
  });

  it("le commerçant ne voit rien de ces textes : message générique traduit, inchangé", () => {
    const technical = [
      `Xibo est en erreur (code 500) pour POST /library${NBSP}; l'opération a peut-être été faite, vérifier avant de recommencer.`,
      `Xibo a refusé le fichier « a.png »${NBSP}: « quota dépassé ».`,
      `Réponse inattendue de Xibo pour GET /display${NBSP}: une liste était attendue.`,
      `ffprobe${NBSP}: sortie trop longue.`,
    ];
    for (const error of technical) {
      expect(clientMessageForJob({ type: "upload_media", error })).toBe(UPLOAD_FAILED_GENERIC);
      expect(clientMessageForJob({ type: "delete_media", error })).toBe(DELETE_FAILED_GENERIC);
      expect(clientCaptureFailure(error)).toBe(CAPTURE_FAILED_GENERIC);
    }
  });
});

describe("Configuration invalide au démarrage : refus de secret.ts et tool-paths.ts, une seule sorte d'espace", () => {
  let lines: string[];
  beforeEach(() => {
    lines = [];
    vi.spyOn(console, "warn").mockImplementation((m) => void lines.push(String(m)));
    vi.spyOn(console, "error").mockImplementation((m) => void lines.push(String(m)));
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("XIBO_CLIENT_SECRET", "");
    vi.stubEnv("FFMPEG_PATH", "");
    vi.stubEnv("FFPROBE_PATH", "");
    vi.stubEnv("STORAGE_LOW_FREE_MB", "");
    vi.stubEnv("STORAGE_RESERVE_MB", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const START = `Configuration invalide, le serveur ne démarre pas${NBSP}: `;
  it.each([
    [
      "XIBO_CLIENT_SECRET trop court",
      { XIBO_CLIENT_SECRET: "court" },
      `XIBO_CLIENT_SECRET est trop court (moins de 16 caractères)${NBSP}: copiez le secret complet de l'application créée dans Xibo (menu Applications). ` +
        "En local, utilisez la valeur de .env.example.",
    ],
    [
      "FFMPEG_PATH fait d'espaces",
      { FFMPEG_PATH: "   " },
      `FFMPEG_PATH ne contient que des espaces${NBSP}: indiquez le chemin du programme (ex. /usr/bin/ffmpeg) ou retirez la ligne.`,
    ],
    [
      "FFPROBE_PATH avec un caractère de contrôle",
      { FFPROBE_PATH: "/usr/bin/ffprobe\t" },
      `FFPROBE_PATH contient un caractère de contrôle (retour à la ligne, tabulation…)${NBSP}: indiquez seulement le chemin du programme.`,
    ],
  ])("%s : ligne complète au texte exact", (_label, env, refusal) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const exit = vi.fn();
    expect(exitOnInvalidConfig(exit)).toBe(false);
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines.at(-1)).toBe(`${START}${refusal}`);
    // Une seule sorte d'espace avant « ; : ? ! » dans la ligne : l'insécable.
    expect(lines.at(-1)).toMatch(/\u00a0[:;?!]/);
    expect(lines.at(-1)).not.toMatch(/[ \u202f][;:?!]/);
  });
});

describe("Médiathèque : envoi en erreur, au journal", () => {
  let b: Bench;
  const errors: unknown[][] = [];
  beforeEach(async () => {
    b = await createBench();
    errors.length = 0;
    vi.spyOn(console, "error").mockImplementation((...args) => void errors.push(args));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await b.close();
  });
  afterAll(closeSharedDatabase);

  it("dossier de stockage inutilisable : « Médiathèque\\u00a0: envoi en erreur\\u00a0: ENOTDIR. », réponse au commerçant inchangée", async () => {
    const file = path.join(b.deps.config.storageDir, "pas-un-dossier");
    await writeFile(file, "");
    const session: CurrentSession = {
      sessionId: "s",
      user: { id: "u", email: "x@example.com", name: "X", role: "client" },
      ctx: b.ctx.a,
      client: { id: b.ids.A, name: "Le Comptoir" },
      actingAs: false,
    };
    const request = new Request("http://app.example.com/api/medias?nom=photo.png", {
      method: "POST",
      body: MAGIC.png() as BodyInit,
      headers: { host: "app.example.com", origin: "http://app.example.com", [SPACE_HEADER]: b.ids.A },
      duplex: "half",
    } as RequestInit);
    const response = await handleUploadRequest(request, session, {
      data: createDataAccess(b.handle.db),
      storageDir: path.join(file, "stockage"),
      tools: async () => NO_MEDIA_TOOLS,
    });
    expect({ status: response.status, body: await response.json() }).toEqual({ status: 500, body: { ok: false, error: UPLOAD_SERVER_ERROR } });
    expect(errors).toEqual([[`Médiathèque${NBSP}: envoi en erreur${NBSP}: ENOTDIR.`]]);
  });
});
