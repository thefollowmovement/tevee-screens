// QA T14n tour 2 : `redact` (client Xibo) — moitiés d'emoji isolées retirées
// AVANT le masquage du secret de l'application et du token. Moitié basse,
// plusieurs moitiés, secret qui contient un vrai emoji, secret et token
// ensemble, vraie réponse d'erreur JSON (échappements « \ud800 »), et un
// contrôle aléatoire (graine fixe). Adresse locale uniquement.
import { describe, expect, it } from "vitest";
import { XiboHttp } from "./http";

const URL_LOCALE = "http://localhost:4010";
const SECRET = "Qa2-secret-t14n-Mx7";
const TOKEN = "Qa2-jeton-t14n-Rz4";
const CACHE = "Qa2-cache-t14n-Hb8";
const EMOJI_SECRET = "Qa2\u{1F950}secret-t14n-Ny5";

const wellFormed = (s: string) => s.isWellFormed() && !s.includes("�");
const make = (clientSecret = SECRET, fetchImpl: typeof fetch = async () => Response.json({})) =>
  new XiboHttp({ url: URL_LOCALE, clientId: "a", clientSecret, fetch: fetchImpl, retries: 0, retryBaseDelayMs: 1 });

/** Glisse `half` à la position `at` de `s`. */
const insert = (s: string, at: number, half: string) => `${s.slice(0, at)}${half}${s.slice(at)}`;

/** Aucun morceau d'au moins `min` unités de `secret` dans `out`. */
const noPiece = (out: string, secret: string, min = 4) => {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
};

describe("QA T14n tour 2 — redact : moitiés d'emoji isolées dans les secrets", () => {
  it.each(["\udc00", "\udfff", "\ud800", "\udbff"])(
    "moitié %j glissée à chaque position du secret, du token passé et du token en cache : « *** » exact",
    async (half) => {
      // Token en cache : on passe par une vraie demande de token.
      const http = make(SECRET, async (input) =>
        String(input).endsWith("/authorize/access_token")
          ? Response.json({ access_token: CACHE, expires_in: 3600 })
          : Response.json([]),
      );
      await http.request("GET", "/display");
      for (const sensible of [SECRET, TOKEN, CACHE]) {
        for (let at = 1; at < sensible.length; at++) {
          expect(http.redact(`avant ${insert(sensible, at, half)} après`, TOKEN)).toBe("avant *** après");
        }
      }
    },
  );

  it("plusieurs moitiés (hautes, basses, basse puis haute) dans le même secret : « *** » exact", () => {
    const piege = `Q\udc00a2-s\ud800\ud800ecret-\udc00\ud800t14n\udfff-Mx\udbff7`;
    expect(piege.replace(/[\ud800-\udfff]/gu, "")).toBe(SECRET);
    expect(make().redact(`avant ${piege} après`)).toBe("avant *** après");
  });

  it("moitiés au bord du secret (juste avant, juste après) : masqué, rien d'autre ne bouge", () => {
    expect(make().redact(`x\ud800${SECRET}\udc00y`)).toBe("x***y");
  });

  it("secret qui contient un vrai emoji : moitiés isolées autour de l'emoji retirées, la paire est gardée, masqué", () => {
    const http = make(EMOJI_SECRET);
    const at = EMOJI_SECRET.indexOf("\u{1F950}");
    const high = EMOJI_SECRET.charAt(at);
    const low = EMOJI_SECRET.charAt(at + 1);
    const pieges = [
      insert(EMOJI_SECRET, at, "\udc00"), // basse isolée juste avant l'emoji
      insert(EMOJI_SECRET, at, high), // haute isolée suivie de la paire complète
      insert(EMOJI_SECRET, at + 2, low), // basse isolée juste après la paire
      insert(EMOJI_SECRET, at + 2, "\ud800"), // haute isolée juste après la paire
    ];
    for (const piege of pieges) {
      const out = http.redact(`avant ${piege} après`);
      expect(out).toBe("avant *** après");
    }
  });

  it("paire coupée par une moitié qui forme une AUTRE paire : pas le secret exact, texte bien formé", () => {
    // haute de l'emoji + basse étrangère = une autre paire ; la basse d'origine
    // devient isolée et est retirée. Ce n'est plus le secret : rien à masquer,
    // mais le secret exact ne doit pas apparaître.
    const at = EMOJI_SECRET.indexOf("\u{1F950}");
    const piege = `${EMOJI_SECRET.slice(0, at + 1)}\udc00${EMOJI_SECRET.slice(at + 1)}`;
    const out = make(EMOJI_SECRET).redact(`avant ${piege} après`);
    expect(out).not.toContain(EMOJI_SECRET);
    expect(wellFormed(out)).toBe(true);
  });

  it("secret et token ensemble, chacun avec des moitiés, à cheval sur la 500e unité : aucun morceau en clair", () => {
    const http = make();
    for (let start = 470; start <= 500; start++) {
      const texte = `${"a".repeat(start)}${insert(SECRET, 5, "\udc00")} ${insert(insert(TOKEN, 9, "\ud800"), 3, "\udfff")}${"b".repeat(40)}`;
      const out = http.redact(texte, TOKEN);
      expect(out.length).toBeLessThanOrEqual(500);
      expect(wellFormed(out)).toBe(true);
      noPiece(out, SECRET);
      noPiece(out, TOKEN);
    }
  });

  it("token puis secret collés, moitiés entre les deux et dedans : « ****** » exact", () => {
    const texte = `${insert(TOKEN, 4, "\udc00")}\ud800${insert(SECRET, 11, "\udc00")}`;
    expect(make().redact(texte, TOKEN)).toBe("******");
  });

  it("contrôle aléatoire (graine fixe) : ni secret ni token en clair, texte bien formé, ≤ 500 unités", () => {
    let seed = 0x7e14;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    const halves = ["\ud800", "\udbff", "\udc00", "\udfff", "\ud83e", "\udd50"];
    const http = make(EMOJI_SECRET);
    for (let n = 0; n < 1500; n++) {
      let texte = "";
      while (texte.length < 560) {
        const choix = rand(6);
        if (choix === 0) {
          let s = rand(2) ? EMOJI_SECRET : TOKEN;
          for (let h = rand(4); h > 0; h--) s = insert(s, 1 + rand(s.length - 1), halves[rand(halves.length)]!);
          texte += s;
        } else if (choix === 1) texte += halves[rand(halves.length)]!;
        else if (choix === 2) texte += "\u{1F950}";
        else texte += "x".repeat(1 + rand(40));
      }
      const out = http.redact(texte, TOKEN);
      expect(out.length).toBeLessThanOrEqual(500);
      expect(wellFormed(out)).toBe(true);
      expect(out).not.toContain(EMOJI_SECRET);
      expect(out).not.toContain(TOKEN);
    }
  });
});

describe("QA T14n tour 2 — vraie réponse d'erreur de Xibo avec moitiés échappées en JSON", () => {
  // JSON.stringify écrit une moitié isolée « \ud800 » ; JSON.parse la remet telle
  // quelle : c'est ainsi qu'un texte de Xibo peut en contenir.
  const piegeSecret = insert(SECRET, 6, "\udc00");
  const piegeCache = insert(insert(CACHE, 8, "\ud800"), 2, "\udc00");

  it("404 : message et propriété sans secret ni token, bien formés", async () => {
    const corps = JSON.stringify({
      error: { message: `refusé ${piegeSecret} / ${piegeCache} \u{1F950}`, data: { property: `${piegeCache}\ud800` } },
    });
    expect(corps).toContain("\\udc00");
    const http = make(SECRET, async (input) =>
      String(input).endsWith("/authorize/access_token")
        ? Response.json({ access_token: CACHE, expires_in: 3600 })
        : new Response(corps, { status: 404, headers: { "Content-Type": "application/json" } }),
    );
    const err = (await http.request("GET", "/display").then(
      () => undefined,
      (e: unknown) => e,
    )) as Error & { xiboMessage?: string; property?: string };
    expect(err).toBeInstanceOf(Error);
    expect(err.xiboMessage).toBe("refusé *** / *** \u{1F950}");
    expect(err.property).toBe("***");
    for (const texte of [err.message, err.xiboMessage!, err.property!]) {
      expect(wellFormed(texte)).toBe(true);
      noPiece(texte, SECRET);
      noPiece(texte, CACHE);
    }
  });

  it("erreur 500 à la demande de token : le secret de l'application, moitié glissée dedans, est masqué", async () => {
    const corps = JSON.stringify({ message: `identifiant ${piegeSecret} inconnu` });
    const http = make(SECRET, async () => new Response(corps, { status: 500, headers: { "Content-Type": "application/json" } }));
    const err = (await http.request("GET", "/display").then(
      () => undefined,
      (e: unknown) => e,
    )) as Error & { xiboMessage?: string };
    expect(err.xiboMessage).toBe("identifiant *** inconnu");
    noPiece(err.message, SECRET);
    expect(wellFormed(err.message)).toBe(true);
  });
});
