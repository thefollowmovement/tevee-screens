// T113 (décision de Mehdi du 2026-12-25) : aucune réponse n'envoie
// `X-Powered-By`.
// Next ajoute cet en-tête lui-même, APRÈS le proxy, et seulement quand il
// envoie une page HTML (`sendRenderResult`, si `poweredByHeader` est vrai).
// On vérifie ici, sans serveur construit :
// - la configuration du dépôt, chargée par le chargeur de Next lui-même
//   (phases build et dev), a `poweredByHeader: false` ;
// - avec cette configuration, l'envoi d'une page HTML par Next ne pose pas
//   l'en-tête (et le poserait avec `true` : le test n'est pas aveugle) ;
// - dans le code serveur de Next installé, chaque endroit qui écrit
//   `X-Powered-By` dépend de `poweredByHeader` (garde pour une mise à jour) ;
// - les réponses du proxy (pages commerçant, admin, connexion, page inconnue,
//   capture, redirection 307) et celles des fichiers de médias n'en ont pas.
// Le serveur construit (`next start`) est vérifié par
// e2e/sans-x-powered-by.spec.ts (npm run build puis Playwright).
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from "next/constants";
import loadConfig from "next/dist/server/config";
import RenderResult from "next/dist/server/render-result";
import { sendRenderResult } from "next/dist/server/send-payload";
import { describe, expect, it } from "vitest";
import { PROTECTED_PREFIXES, proxy } from "./proxy";

const REPO = path.resolve(import.meta.dirname, "..");
const BASE = "http://localhost:3000";
const COOKIE = { cookie: "tevee.session_token=abc.def" };
const HTML = "text/html; charset=utf-8";

/** Réponse Node minimale : juste ce que `sendRenderResult` utilise. */
function fakeResponse() {
  const headers = new Map<string, unknown>();
  return {
    headers,
    statusCode: 200,
    finished: false,
    headersSent: false,
    setHeader(name: string, value: unknown) {
      headers.set(name.toLowerCase(), value);
      return this;
    },
    getHeader: (name: string) => headers.get(name.toLowerCase()),
    end() {
      this.finished = true;
    },
  };
}

async function sendHtmlPage(poweredByHeader: boolean) {
  const res = fakeResponse();
  await sendRenderResult({
    req: { method: "GET", headers: {} } as never,
    res: res as never,
    result: new RenderResult("<!DOCTYPE html><html></html>", { contentType: HTML, metadata: {} }),
    generateEtags: false,
    poweredByHeader,
    cacheControl: undefined,
  });
  return res;
}

describe("T113 — X-Powered-By : jamais envoyé", () => {
  it.each([PHASE_PRODUCTION_BUILD, PHASE_DEVELOPMENT_SERVER] as const)(
    "la configuration du dépôt chargée par Next (%s) a poweredByHeader: false",
    async (phase) => {
      const config = await loadConfig(phase, REPO, { silent: true });
      expect(config.poweredByHeader).toBe(false);
    },
  );

  it("envoi d'une page HTML par Next avec la configuration du dépôt : aucun X-Powered-By (avec true : présent)", async () => {
    const config = await loadConfig(PHASE_PRODUCTION_BUILD, REPO, { silent: true });
    const res = await sendHtmlPage(config.poweredByHeader);
    expect(res.finished).toBe(true);
    expect(res.headers.get("content-type")).toBe(HTML);
    expect(res.headers.has("x-powered-by")).toBe(false);
    // Témoin : la valeur par défaut de Next (true) le pose bien.
    expect((await sendHtmlPage(true)).headers.get("x-powered-by")).toBe("Next.js");
  });

  it("dans le code serveur de Next installé, chaque écriture de X-Powered-By dépend de poweredByHeader", () => {
    const next = path.join(REPO, "node_modules", "next", "dist");
    const roots = ["server", "esm/server", "compiled/next-server", "build/templates", "esm/build/templates"].map((d) => path.join(next, d));
    const files = roots.flatMap((root) =>
      fs.existsSync(root) ? (fs.readdirSync(root, { recursive: true, encoding: "utf8" }) as string[]).map((f) => path.join(root, f)) : [],
    );
    const writes: string[] = [];
    for (const file of files) {
      if (!file.endsWith(".js") || !fs.statSync(file).isFile()) continue;
      const source = fs.readFileSync(file, "utf8");
      for (const match of source.matchAll(/x-powered-by/gi)) {
        const before = source.slice(Math.max(0, match.index - 200), match.index);
        const rel = path.relative(next, file);
        // Après une mise à jour de Next, un échec ici est à relire à la main.
        expect(before, `${rel} : X-Powered-By écrit sans dépendre de poweredByHeader (après une mise à jour de Next : relire ce code à la main)`).toMatch(/setHeader\(\s*["']$/);
        expect(before, `${rel} : X-Powered-By écrit sans dépendre de poweredByHeader (après une mise à jour de Next : relire ce code à la main)`).toContain("poweredByHeader");
        writes.push(rel);
      }
    }
    // Au moins la version CommonJS et la version compilée utilisée par `next start`.
    expect(writes, "fichiers de Next changés (mise à jour de Next ?) : relire à la main où Next écrit X-Powered-By, puis adapter ce test").toEqual(expect.arrayContaining(["server/send-payload.js", "compiled/next-server/server.runtime.prod.js"]));
  });

  it.each([
    ["page commerçant", "/ecrans", COOKIE],
    ["page commerçant (médiathèque)", "/mediatheque", COOKIE],
    ["page admin", "/admin/clients", COOKIE],
    ["page de connexion (hors connexion)", "/connexion", {}],
    ["accueil hors connexion", "/", {}],
    ["page inconnue (404)", "/page-qui-n-existe-pas", {}],
    ["capture d'écran (fichier sous /ecrans)", "/ecrans/11111111-1111-4111-8111-111111111111/capture", COOKIE],
  ])("proxy, %s : pas de X-Powered-By", (_label, url, headers) => {
    const response = proxy(new NextRequest(`${BASE}${url}`, { headers }));
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("x-powered-by")).toBeNull();
  });

  it.each(PROTECTED_PREFIXES)("proxy, redirection 307 de %s vers /connexion : pas de X-Powered-By", (prefix) => {
    const response = proxy(new NextRequest(`${BASE}${prefix}`));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(`${BASE}/connexion`);
    expect(response.headers.get("x-powered-by")).toBeNull();
  });
});
