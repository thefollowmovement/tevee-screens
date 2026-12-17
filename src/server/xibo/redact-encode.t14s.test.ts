// T14s : `redact` masque aussi les formes encodées en URL du secret de
// l'application et du token (`encodeURIComponent` : espace → %20 ;
// formulaire : espace → +), quand elles diffèrent de la forme brute. Même
// ordre qu'avant (moitiés d'emoji retirées → masquage → coupe à 500) et même
// garantie à la limite des 500 unités. Adresse locale uniquement.
import { describe, expect, it } from "vitest";
import { XiboHttp } from "./http";

const URL_LOCALE = "http://localhost:4010";
/** Contient &, =, +, espace, /, % et un caractère accentué. */
const SECRET = "Se&cr=et+t14s z/9%é-Kq";
const TOKEN = "Jt+14s/to=ken ab%c&d-é";
const CACHE = "Ca+che/t14s=x y%z&w-è";

const encode = (s: string) => encodeURIComponent(s);
const formulaire = (s: string) => new URLSearchParams({ k: s }).toString().slice(2);
const formes = (s: string) => [s, encode(s), formulaire(s)];

const make = (clientSecret = SECRET, fetchImpl: typeof fetch = async () => Response.json({})) =>
  new XiboHttp({ url: URL_LOCALE, clientId: "a", clientSecret, fetch: fetchImpl, retries: 0, retryBaseDelayMs: 1 });

/** Client dont le token en cache est `CACHE` (vraie demande de token). */
async function withCache(): Promise<XiboHttp> {
  const http = make(SECRET, async (input) =>
    String(input).endsWith("/authorize/access_token")
      ? Response.json({ access_token: CACHE, expires_in: 3600 })
      : Response.json([]),
  );
  await http.request("GET", "/display");
  return http;
}

/** Aucun morceau d'au moins `min` unités d'aucune forme de `secret` dans `out`. */
const noPiece = (out: string, secret: string, min = 4) => {
  for (const forme of formes(secret)) {
    for (let k = min; k <= forme.length; k++) {
      for (let i = 0; i + k <= forme.length; i++) {
        expect(out, `morceau « ${forme.slice(i, i + k)} » de « ${forme} »`).not.toContain(forme.slice(i, i + k));
      }
    }
  }
};

describe("redact : formes encodées en URL (T14s)", () => {
  it("les trois formes du secret sont bien différentes (sinon le test ne prouverait rien)", () => {
    const [brute, uri, form] = formes(SECRET);
    expect(new Set([brute, uri, form]).size).toBe(3);
    expect(uri).toBe("Se%26cr%3Det%2Bt14s%20z%2F9%25%C3%A9-Kq");
    expect(form).toBe("Se%26cr%3Det%2Bt14s+z%2F9%25%C3%A9-Kq");
  });

  it.each([
    ["brute", (s: string) => s],
    ["encodeURIComponent", encode],
    ["formulaire", formulaire],
  ])("forme %s du secret, du token passé et du token en cache : « *** » exact", async (_nom, forme) => {
    const http = await withCache();
    for (const sensible of [SECRET, TOKEN, CACHE]) {
      expect(http.redact(`avant ${forme(sensible)} après`, TOKEN)).toBe("avant *** après");
    }
  });

  it("corps de la demande de token recopié par Xibo ou un proxy : secret masqué", () => {
    const corps = new URLSearchParams({ grant_type: "client_credentials", client_id: "a", client_secret: SECRET }).toString();
    const out = make().redact(`Requête refusée : ${corps}`);
    expect(out).toBe("Requête refusée : grant_type=client_credentials&client_id=a&client_secret=***");
    noPiece(out, SECRET);
  });

  it("URL avec le token en paramètre (encodeURIComponent) : masqué", () => {
    const out = make().redact(`GET /api/display?access_token=${encode(TOKEN)}&start=0`, TOKEN);
    expect(out).toBe("GET /api/display?access_token=***&start=0");
  });

  it("toutes les formes dans le même texte : chacune masquée", () => {
    const texte = formes(SECRET).join(" | ");
    expect(make().redact(texte)).toBe("*** | *** | ***");
  });

  it("forme encodée à cheval sur la limite des 500 : aucun morceau en clair, à chaque position", () => {
    const http = make();
    for (const forme of formes(SECRET)) {
      for (let p = 500 - forme.length - 1; p <= 500; p++) {
        const out = http.redact(`${".".repeat(p)}${forme}${".".repeat(600)}`);
        expect(out.length).toBeLessThanOrEqual(500);
        noPiece(out, SECRET);
      }
    }
  });

  it("moitié d'emoji glissée dans une forme encodée : retirée avant le masquage, « *** » exact", () => {
    const http = make();
    for (const forme of [encode(SECRET), formulaire(SECRET)]) {
      for (let at = 1; at < forme.length; at++) {
        const piege = `${forme.slice(0, at)}\ud800${forme.slice(at)}`;
        expect(http.redact(`avant ${piege} après`)).toBe("avant *** après");
      }
    }
  });

  it("secret alphanumérique (cas des secrets générés par Xibo) : comportement inchangé", () => {
    const simple = "AbC123xyz789T14s";
    expect(encode(simple)).toBe(simple);
    expect(formulaire(simple)).toBe(simple);
    const http = make(simple);
    expect(http.redact(`a ${simple} b ${simple}`)).toBe("a *** b ***");
    expect(http.redact("rien à masquer")).toBe("rien à masquer");
  });

  it("une forme encodée qui contient la forme brute (ex. « % ») est masquée entière, sans reste", () => {
    // encodeURIComponent("t14s%") = "t14s%25" contient « t14s% » : la plus longue d'abord.
    const http = make("t14s%");
    expect(http.redact("x t14s%25 y")).toBe("x *** y");
    expect(http.redact("x t14s% y")).toBe("x *** y");
  });

  it("secret qui contient une moitié d'emoji isolée : redact ne lève pas d'erreur", () => {
    const http = make("ab\ud800cd-t14s");
    expect(() => http.redact("texte quelconque")).not.toThrow();
    expect(http.redact("texte quelconque")).toBe("texte quelconque");
  });
});
