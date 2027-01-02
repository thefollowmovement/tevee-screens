// QA T14t (critère 5) : `redact` masque le secret et le token sous les formes
// encodées en hexadécimal minuscule et sous les encodages de PHP
// (`urlencode` : `*` → `%2A`, espace → `+`, `~` → `%7E` ; `rawurlencode` :
// espace → `%20`, `~` gardé). Secrets avec `*`, espace, `~`, `/`, `+`, des
// lettres en casse mixte ; rejoué aussi par le VRAI chemin d'erreur (corps
// d'erreur Xibo d'une demande de token et d'un appel). `fetch` simulé,
// adresse locale uniquement.
import { describe, expect, it } from "vitest";
import { XiboError } from "./errors";
import { XiboHttp } from "./http";

const URL_LOCALE = "http://localhost:4010";
const TOKEN_PATH = "/api/authorize/access_token";

/** Secrets de test : un caractère délicat chacun, puis tous ensemble, lettres en casse mixte. */
const SECRETS: [string, string][] = [
  ["étoile", "AbCd*EfGh12"],
  ["espace", "AbCd EfGh12"],
  ["tilde", "AbCd~EfGh12"],
  ["barre oblique", "AbCd/EfGh12"],
  ["plus", "AbCd+EfGh12"],
  ["tout ensemble, casse mixte", "MiXeD*Ca se~/+Zz9é"],
  ["deux espaces et étoile en tête et en fin", "*Ab  Cd*"],
];

const minuscules = (s: string) => s.replace(/%[0-9A-F]{2}/g, (o) => o.toLowerCase());
/** `urlencode` de PHP. */
const phpUrlencode = (s: string) =>
  encodeURIComponent(s)
    .replace(/[!'()*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, "+");
/** `rawurlencode` de PHP. */
const phpRawurlencode = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const formulaire = (s: string) => new URLSearchParams({ k: s }).toString().slice(2);

const FORMES: [string, (s: string) => string][] = [
  ["brute", (s) => s],
  ["encodeURIComponent", encodeURIComponent],
  ["encodeURIComponent minuscules", (s) => minuscules(encodeURIComponent(s))],
  ["formulaire", formulaire],
  ["formulaire minuscules", (s) => minuscules(formulaire(s))],
  ["urlencode PHP", phpUrlencode],
  ["urlencode PHP minuscules", (s) => minuscules(phpUrlencode(s))],
  ["rawurlencode PHP", phpRawurlencode],
  ["rawurlencode PHP minuscules", (s) => minuscules(phpRawurlencode(s))],
];

const make = (clientSecret: string, fetchImpl?: typeof fetch) =>
  new XiboHttp({
    url: URL_LOCALE,
    clientId: "qa-client",
    clientSecret,
    fetch: fetchImpl ?? (async () => Response.json({})),
    retries: 0,
    retryBaseDelayMs: 0,
    timeoutMs: 2000,
  });

describe("QA T14t — redact : chaque secret délicat, chaque forme", () => {
  for (const [nomSecret, secret] of SECRETS) {
    it.each(FORMES)(`secret « ${nomSecret} », forme %s : « *** » exact (secret et token)`, (_f, forme) => {
      const http = make(secret);
      expect(http.redact(`<${forme(secret)}>`)).toBe("<***>");
      // Même valeur passée comme token (secret du client différent).
      const autre = make("autre-secret-sans-rapport");
      expect(autre.redact(`<${forme(secret)}>`, secret)).toBe("<***>");
    });
  }

  it("les lettres du secret ne sont jamais passées en minuscules par le masquage : un texte voisin reste intact", () => {
    const http = make("ABCdef/GH");
    // Seul l'hexadécimal est décliné en minuscules : « abcdef%2fgh » n'est pas le secret.
    expect(http.redact("abcdef%2fgh")).toBe("abcdef%2fgh");
    expect(http.redact("ABCdef%2fGH")).toBe("***");
  });

  it("secret qui contient lui-même « %2F » : la forme brute et ses formes encodées sont masquées, rien de plus", () => {
    const http = make("Ab%2Fcd*");
    expect(http.redact("x Ab%2Fcd* y")).toBe("x *** y");
    expect(http.redact(`x ${phpUrlencode("Ab%2Fcd*")} y`)).toBe("x *** y"); // Ab%252Fcd%2A
    expect(http.redact(`x ${minuscules(phpUrlencode("Ab%2Fcd*"))} y`)).toBe("x *** y"); // Ab%252Fcd%2a
    // Texte qui n'est pas le secret (sa forme brute avec l'hexa en minuscules) : laissé tel quel.
    expect(http.redact("x Ab%2fcd* y")).toBe("x Ab%2fcd* y");
  });

  it("plusieurs formes du même secret dans un même texte : toutes masquées", () => {
    const secret = "MiXeD*Ca se~/+Zz9é";
    const http = make(secret);
    const texte = FORMES.map(([, forme]) => forme(secret)).join(" | ");
    const out = http.redact(texte);
    expect(out).toBe(FORMES.map(() => "***").join(" | "));
  });

  // Limite documentée dans `formesSensibles` (http.ts) : « Non couvert : double
  // encodage, mélange de majuscules et de minuscules ». Une forme dont
  // l'hexadécimal mélange les deux casses (`%2F` puis `%c3%a9`) n'est pas
  // masquée. Non bloquant : aucun encodeur connu (PHP, navigateur, proxy) ne
  // produit ce mélange ; ce test le signale pour qu'un futur changement le voie.
  it.fails("limite documentée : hexadécimal à casse mélangée (%2F puis %c3%a9) non masqué", () => {
    const secret = "Ab/Cé";
    const http = make(secret);
    expect(http.redact("x Ab%2FC%c3%a9 y")).toBe("x *** y");
  });
});

describe("QA T14t — redact par le vrai chemin d'erreur (corps d'erreur Xibo)", () => {
  const SECRET = "MiXeD*Ca se~/+Zz9é";
  const TOKEN = "Tok*en ~/+Qq";

  async function erreurDe(p: Promise<unknown>): Promise<XiboError> {
    const e = await p.then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(XiboError);
    return e as XiboError;
  }

  function sansSecret(e: XiboError, valeurs: string[]): void {
    const textes = [e.message, e.xiboMessage ?? "", e.property ?? ""];
    for (const valeur of valeurs) {
      for (const [nom, forme] of FORMES) {
        for (const texte of textes) expect(texte.includes(forme(valeur)), `${nom} de « ${valeur} »`).toBe(false);
      }
    }
  }

  it.each([400, 500])("demande de token refusée (%i) : le corps recopié en urlencode PHP minuscules ne laisse pas le secret", async (status) => {
    const body = `client_id=qa-client&client_secret=${minuscules(phpUrlencode(SECRET))}&grant_type=client_credentials`;
    const http = make(SECRET, (async () =>
      Response.json({ error: { message: `Requête invalide : ${body}` } }, { status })) as typeof fetch);
    const e = await erreurDe(http.request("GET", "/display"));
    sansSecret(e, [SECRET]);
  });

  it("appel refusé (422) qui recopie le token en rawurlencode PHP minuscules et le secret en formulaire : rien en clair", async () => {
    const http = make(SECRET, (async (input: RequestInfo | URL) => {
      if (String(input).endsWith(TOKEN_PATH)) return Response.json({ access_token: TOKEN, expires_in: 3600 });
      return Response.json(
        {
          error: {
            message: `Bearer ${minuscules(phpRawurlencode(TOKEN))} / ${formulaire(SECRET)}`,
            data: { property: minuscules(phpUrlencode(TOKEN)) },
          },
        },
        { status: 422 },
      );
    }) as typeof fetch);
    const e = await erreurDe(http.request("GET", "/display"));
    sansSecret(e, [SECRET, TOKEN]);
    expect(e.message).toContain("***");
  });
});
