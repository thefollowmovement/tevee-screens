// T14t : `redact` masque aussi les formes encodées du secret et du token en
// hexadécimal minuscule (`%2f` au lieu de `%2F`) et les encodages de PHP
// (`urlencode` : `*` → `%2A`, espace → `+` ; `rawurlencode` : `*` → `%2A`,
// espace → `%20`). Même ordre et même garantie à la limite des 500 unités
// que T14s. Adresse locale uniquement.
import { describe, expect, it } from "vitest";
import { XiboHttp } from "./http";

const URL_LOCALE = "http://localhost:4010";
/** Contient *, ~, !, (, ), espace, /, %, & et un caractère accentué. */
const SECRET = "Se*cr~et!(t14t) z/9%é&Kq";
const TOKEN = "Tk*14t~to/ken ab%c";

const minuscules = (s: string) => s.replace(/%[0-9A-F]{2}/g, (o) => o.toLowerCase());
/** `urlencode` de PHP (formulaire). */
const phpUrlencode = (s: string) =>
  encodeURIComponent(s)
    .replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");
/** `rawurlencode` de PHP (RFC 3986 : `~` gardé). */
const phpRawurlencode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const formulaire = (s: string) => new URLSearchParams({ k: s }).toString().slice(2);

const make = (clientSecret = SECRET) =>
  new XiboHttp({
    url: URL_LOCALE,
    clientId: "a",
    clientSecret,
    fetch: async () => Response.json({}),
    retries: 0,
    retryBaseDelayMs: 1,
  });

const FORMES: [string, (s: string) => string][] = [
  ["encodeURIComponent en minuscules", (s) => minuscules(encodeURIComponent(s))],
  ["formulaire en minuscules", (s) => minuscules(formulaire(s))],
  ["urlencode de PHP", phpUrlencode],
  ["urlencode de PHP en minuscules", (s) => minuscules(phpUrlencode(s))],
  ["rawurlencode de PHP", phpRawurlencode],
  ["rawurlencode de PHP en minuscules", (s) => minuscules(phpRawurlencode(s))],
];

describe("redact : hexadécimal en minuscules et encodages de PHP (T14t)", () => {
  it("les formes sont bien nouvelles (différentes des formes de T14s), sinon le test ne prouverait rien", () => {
    const anciennes = new Set([SECRET, encodeURIComponent(SECRET), formulaire(SECRET)]);
    for (const [nom, forme] of FORMES) expect(anciennes.has(forme(SECRET)), nom).toBe(false);
    expect(phpUrlencode("a*b c~")).toBe("a%2Ab+c%7E");
    expect(phpRawurlencode("a*b c~")).toBe("a%2Ab%20c~");
    expect(minuscules("%2F%C3%A9")).toBe("%2f%c3%a9");
  });

  it.each(FORMES)("forme « %s » du secret et du token passé : « *** » exact", (_nom, forme) => {
    const http = make();
    expect(http.redact(`avant ${forme(SECRET)} après`)).toBe("avant *** après");
    expect(http.redact(`avant ${forme(TOKEN)} après`, TOKEN)).toBe("avant *** après");
  });

  it("corps de la demande de token recopié par PHP (urlencode) : secret masqué", () => {
    const out = make().redact(`client_id=a&client_secret=${phpUrlencode(SECRET)}&grant_type=client_credentials`);
    expect(out).toBe("client_id=a&client_secret=***&grant_type=client_credentials");
  });

  it("forme PHP à cheval sur la limite des 500 : aucun morceau d'au moins 6 unités en clair", () => {
    const http = make();
    const forme = minuscules(phpUrlencode(SECRET));
    for (let p = 500 - forme.length - 1; p <= 500; p++) {
      const out = http.redact(`${".".repeat(p)}${forme}${".".repeat(600)}`);
      expect(out.length).toBeLessThanOrEqual(500);
      for (let i = 0; i + 6 <= forme.length; i++) expect(out).not.toContain(forme.slice(i, i + 6));
    }
  });

  it("secret alphanumérique (cas des secrets générés par Xibo) : comportement inchangé", () => {
    const simple = "AbC123xyz789T14t";
    const http = make(simple);
    expect(http.redact(`a ${simple} b`)).toBe("a *** b");
    expect(http.redact("Erreur %2f%2F rien à masquer")).toBe("Erreur %2f%2F rien à masquer");
  });

  it("secret qui contient une moitié d'emoji isolée : pas d'exception", () => {
    const http = make("ab\ud800cd*t14t");
    expect(() => http.redact("texte quelconque")).not.toThrow();
    expect(http.redact(`x ${phpUrlencode("ab�cd*t14t")} y`)).toBe("x *** y");
  });
});
