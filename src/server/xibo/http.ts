// Couche HTTP du client Xibo : token OAuth2 (client_credentials) mis en cache,
// encodage formulaire, nouvelles tentatives, délai maximal par requête,
// pagination start/length et erreurs typées.
//
// Règle des nouvelles tentatives (docs/decisions.md) :
// - GET et PUT (idempotents) : sur erreur réseau, délai dépassé et 5xx ;
// - POST et DELETE : uniquement si la connexion n'a pas pu s'établir (la
//   requête n'a sûrement pas atteint Xibo). Sinon l'erreur porte
//   `resultatIncertain: true` : l'opération a peut-être été faite.
// - La demande de token est toujours réessayable.
// - L'option `idempotent` d'un appel remplace la règle par méthode.
import "server-only";

import type { XiboConfig, XiboRequestTrace } from "./config";
import { normalizeXiboUrl } from "./config";
import {
  XiboAuthError,
  XiboConflictError,
  XiboError,
  XiboNotFoundError,
  XiboRedirectError,
  XiboResponseTooLargeError,
  XiboTimeoutError,
  XiboTokenResponseTooLargeError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
  XiboValidationError,
  type XiboErrorDetails,
} from "./errors";
import { paramNames, toSearchParams, type XiboParams } from "./form";
import { removeLoneSurrogates, truncateGraphemes } from "../text";

export type XiboMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface XiboUploadFile {
  data: Blob;
  fileName: string;
}

export interface XiboRequestOptions {
  /** Valeurs des segments `{…}` de la route. */
  path?: Record<string, string | number>;
  query?: XiboParams;
  /** Corps `application/x-www-form-urlencoded` (POST, PUT, DELETE). */
  form?: XiboParams;
  /** Corps `multipart/form-data` (POST uniquement, pour l'envoi de fichiers). */
  multipart?: { params: XiboParams; files: Record<string, XiboUploadFile> };
  responseType?: "json" | "binary";
  /** Délai maximal de cet appel (sinon `timeoutMs` de la configuration). */
  timeoutMs?: number;
  /** Rejouer l'appel sans risque ? Par défaut : oui pour GET et PUT, non pour POST et DELETE. */
  idempotent?: boolean;
  /**
   * Taille maximale du corps de la réponse, en octets : refus d'emblée si
   * `Content-Length` annonce plus, sinon lecture coupée dès que la limite est
   * dépassée (`XiboResponseTooLargeError`, sans nouvel essai). S'applique aussi
   * aux réponses d'erreur (T14k) : lecture abandonnée de la même façon, et
   * l'erreur reste celle du code HTTP (introuvable, refusé…), sans le détail.
   * Sans `maxBytes`, le corps d'une réponse d'erreur est quand même plafonné à
   * `MAX_ERROR_BODY_BYTES` (T14n) ; une réponse réussie est lue en entier
   * (sauf celle de la demande de token : `MAX_TOKEN_BODY_BYTES`, T14p).
   */
  maxBytes?: number;
}

export interface XiboResponse<T> {
  status: number;
  headers: Headers;
  data: T;
}

export interface XiboBinary {
  contentType: string;
  data: Uint8Array;
}

interface Envoi {
  url: string;
  init: RequestInit;
}

/** Options d'un envoi (T14s : objet nommé plutôt que des paramètres à la suite). */
interface OptionsEnvoi {
  /** Rejouer l'appel sans risque (voir la règle en tête de fichier) ? */
  idempotent: boolean;
  /** Délai maximal d'un essai, lecture du corps comprise, en millisecondes. */
  timeoutMs: number;
  /** Plafond du corps de TOUTE réponse, réussie ou non (`XiboRequestOptions.maxBytes`). Prioritaire. */
  maxBytes?: number;
  /**
   * Plafond des seules réponses RÉUSSIES quand `maxBytes` est absent (demande
   * de token, T14p) ; les réponses d'erreur gardent `MAX_ERROR_BODY_BYTES`.
   */
  maxBytesSucces?: number;
}

interface ReponseLue {
  status: number;
  headers: Headers;
  corps: Uint8Array;
  essais: number;
  /** Réponse d'erreur dont le corps dépassait sa limite (`maxBytes` ou `MAX_ERROR_BODY_BYTES`) : lecture abandonnée, corps vide (T14k, T14n). */
  corpsAbandonne?: boolean;
}

const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const TOKEN_ROUTE = "/authorize/access_token";
const MAX_PAGES = 1000;
const MAX_RELECTURES_LISTE = 2;
/** Codes d'erreur où la connexion n'a pas pu s'établir : la requête n'est pas partie. */
const ERREURS_AVANT_ENVOI = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);
const LISTE_MODIFIEE = Symbol("liste modifiée pendant la lecture");
/**
 * Plafond par défaut du corps d'une réponse d'**erreur** (code hors 2xx) quand
 * l'appel ne fixe pas `maxBytes` (T14n) : 64 Kio. On n'en lit que le message
 * de Xibo (JSON de quelques centaines d'octets, puis coupé à 500 caractères) ;
 * une page d'erreur énorme (proxy, PHP en panne) ne doit pas être gardée en
 * mémoire en entier. Au-delà : lecture abandonnée, l'erreur du code HTTP reste
 * (401 → nouveau token, 404 → introuvable…), sans le détail de Xibo.
 * Un `maxBytes` explicite reste prioritaire, qu'il soit plus petit ou plus grand.
 */
export const MAX_ERROR_BODY_BYTES = 64 * 1024;
/**
 * Plafond du corps de la réponse RÉUSSIE à la demande de token (T14p) :
 * 128 Kio. Un vrai token OAuth2 tient en quelques centaines d'octets ; le
 * plafond reste large (deux fois celui des erreurs) pour tolérer des champs en
 * plus. Au-delà : `XiboResponseTooLargeError`, lecture abandonnée, sans nouvel essai.
 */
export const MAX_TOKEN_BODY_BYTES = 128 * 1024;
/** Longueur maximale d'un texte de Xibo repris dans nos messages, en unités UTF-16. */
const MAX_XIBO_TEXT_LENGTH = 500;

/**
 * Lit le corps d'une réponse. Avec `maxBytes` : refus d'après `Content-Length`
 * avant toute lecture, puis lecture par morceaux abandonnée (flux annulé) dès
 * que le total dépasse la limite — jamais plus de `maxBytes` + un morceau en mémoire.
 */
async function lireCorps(reponse: Response, operation: string, maxBytes: number | undefined): Promise<Uint8Array> {
  if (maxBytes === undefined) return new Uint8Array(await reponse.arrayBuffer());
  const tropLourd = () =>
    new XiboResponseTooLargeError(`La réponse de Xibo dépasse ${maxBytes} octets (${operation})\u00a0: lecture abandonnée.`, {
      operation,
      status: reponse.status,
    });
  const annonce = reponse.headers.get("Content-Length");
  if (annonce !== null && /^\s*\d+\s*$/.test(annonce) && Number(annonce) > maxBytes) {
    await reponse.body?.cancel().catch(() => undefined);
    throw tropLourd();
  }
  if (!reponse.body) return new Uint8Array(0);
  const lecteur = reponse.body.getReader();
  const morceaux: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await lecteur.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await lecteur.cancel().catch(() => undefined);
      throw tropLourd();
    }
    morceaux.push(value);
  }
  const corps = new Uint8Array(total);
  let position = 0;
  for (const morceau of morceaux) {
    corps.set(morceau, position);
    position += morceau.byteLength;
  }
  return corps;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function estTimeout(erreur: unknown): boolean {
  const nom = erreur instanceof Error || erreur instanceof DOMException ? erreur.name : "";
  return nom === "TimeoutError" || nom === "AbortError";
}

/** Codes système trouvés dans l'erreur, ses causes et ses sous-erreurs (AggregateError). */
function codesErreur(erreur: unknown, profondeur = 0): string[] {
  if (!erreur || typeof erreur !== "object" || profondeur > 5) return [];
  const codes: string[] = [];
  if ("code" in erreur && typeof erreur.code === "string") codes.push(erreur.code);
  if ("cause" in erreur) codes.push(...codesErreur(erreur.cause, profondeur + 1));
  if ("errors" in erreur && Array.isArray(erreur.errors)) {
    for (const sous of erreur.errors) codes.push(...codesErreur(sous, profondeur + 1));
  }
  return codes;
}

/** La requête n'a sûrement pas atteint Xibo (connexion impossible). */
function echecAvantEnvoi(erreur: unknown): boolean {
  if (estTimeout(erreur)) return false;
  const codes = codesErreur(erreur);
  return codes.length > 0 && codes.every((c) => ERREURS_AVANT_ENVOI.has(c));
}

/**
 * Formes sous lesquelles une valeur sensible peut réapparaître dans un texte
 * venu de l'extérieur (T14s, T14t) : brute, `encodeURIComponent`, formulaire
 * (`URLSearchParams`, espace → `+`, valeur après le `=`), et les deux
 * encodages de PHP (le CMS Xibo est écrit en PHP) : `urlencode` (formulaire
 * PHP : espace → `+`, `*` → `%2A`, `~` → `%7E`) et `rawurlencode` (espace →
 * `%20`, `*` → `%2A`, `~` gardé). Chaque forme encodée l'est aussi avec des
 * chiffres hexadécimaux en minuscules (`%2f` au lieu de `%2F`). Formes non
 * vides seulement (le Set retire les doublons avec la forme brute).
 * Non couvert : double encodage, mélange de majuscules et de minuscules.
 */
function formesSensibles(valeur: string): Set<string> {
  const encodees = new Set([
    new URLSearchParams({ v: valeur }).toString().slice("v=".length),
    encoderPhp(valeur, "+"),
    encoderPhp(valeur, "%20"),
  ]);
  try {
    encodees.add(encodeURIComponent(valeur));
  } catch {
    // Moitié d'emoji isolée dans la valeur : `encodeURIComponent` la refuse
    // (la forme formulaire, elle, la remplace par U+FFFD comme à l'envoi).
  }
  const formes = new Set([valeur]);
  for (const forme of encodees) {
    formes.add(forme);
    formes.add(forme.replace(/%[0-9A-F]{2}/g, (octet) => octet.toLowerCase()));
  }
  formes.delete("");
  return formes;
}

/**
 * Encodage d'URL à la manière de PHP : chaque octet UTF-8 hors de
 * `A-Z a-z 0-9 - _ .` devient `%XX` (majuscules) ; l'espace devient `espace`
 * (`+` pour `urlencode`, `%20` pour `rawurlencode`, qui garde aussi `~`).
 * Une moitié d'emoji isolée devient U+FFFD (comme `TextEncoder`).
 */
function encoderPhp(valeur: string, espace: "+" | "%20"): string {
  let sortie = "";
  for (const octet of new TextEncoder().encode(valeur)) {
    const c = String.fromCharCode(octet);
    if (/[A-Za-z0-9_.-]/.test(c) || (espace === "%20" && c === "~")) sortie += c;
    else if (c === " ") sortie += espace;
    else sortie += `%${octet.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return sortie;
}

const AVERTISSEMENT_INCERTAIN = "l'opération a peut-être été faite, vérifier avant de recommencer.";

export class XiboHttp {
  readonly #clientSecret: string;
  readonly #clientId: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #retries: number;
  readonly #retryBaseDelayMs: number;
  readonly #tokenMarginMs: number;
  readonly #onRequest?: (trace: XiboRequestTrace) => void;
  #token?: { value: string; expiresAt: number };
  #tokenEnCours?: Promise<string>;
  readonly pageSize: number;

  constructor(config: XiboConfig) {
    this.#baseUrl = `${normalizeXiboUrl(config.url)}/api`;
    this.#clientId = config.clientId;
    this.#clientSecret = config.clientSecret;
    this.#fetch = config.fetch ?? fetch;
    this.#now = config.now ?? Date.now;
    this.#timeoutMs = config.timeoutMs ?? 15_000;
    this.#retries = Math.max(0, config.retries ?? 2);
    this.#retryBaseDelayMs = config.retryBaseDelayMs ?? 300;
    this.#tokenMarginMs = (config.tokenMarginSeconds ?? 60) * 1000;
    this.#onRequest = config.onRequest;
    this.pageSize = config.pageSize ?? 100;
  }

  /** Oublie le token en cache (le prochain appel en redemandera un). */
  clearToken(): void {
    this.#token = undefined;
  }

  /**
   * Retire le secret et le token d'un texte venu de l'extérieur, puis le
   * raccourcit à 500 unités sans casser un emoji (T14n). Dans l'ordre :
   * moitiés d'emoji isolées retirées (sinon une moitié glissée au milieu d'un
   * secret le cacherait au masquage, puis son retrait le reconstituerait en
   * clair), masquage, coupe. Un secret à cheval sur la limite n'en laisse
   * aucun morceau en clair.
   *
   * Chaque valeur sensible est masquée sous sa forme brute et, quand elles en
   * diffèrent, sous ses formes encodées en URL (T14s) : `encodeURIComponent`
   * (`%20` pour l'espace) et formulaire (`+` pour l'espace, celle que nous
   * envoyons à la demande de token), plus, depuis T14t, les encodages de PHP
   * et l'hexadécimal en minuscules (voir `formesSensibles`) — Xibo ou un proxy peuvent recopier la
   * requête dans un message d'erreur. Les formes les plus longues d'abord : une
   * forme qui en contient une autre est masquée entière.
   */
  redact(texte: string, token?: string): string {
    let propre = removeLoneSurrogates(texte);
    const formes = new Set<string>();
    for (const sensible of [this.#clientSecret, token, this.#token?.value]) {
      if (sensible) for (const forme of formesSensibles(sensible)) formes.add(forme);
    }
    for (const forme of [...formes].sort((a, b) => b.length - a.length)) {
      propre = propre.split(forme).join("***");
    }
    return truncateGraphemes(propre, MAX_XIBO_TEXT_LENGTH);
  }

  /** Appel d'une route de l'API (route écrite comme dans le swagger, ex. « /display/status/{id} »). */
  async request<T>(method: XiboMethod, route: string, options: XiboRequestOptions = {}): Promise<XiboResponse<T>> {
    const operation = `${method} ${route}`;
    if (options.multipart && method !== "POST") {
      throw new XiboError(`Envoi de fichier impossible en ${method}\u00a0: Xibo n'accepte le multipart qu'en POST.`);
    }
    const idempotent = options.idempotent ?? (method === "GET" || method === "PUT");
    this.#trace(method, route, options);

    let dejaRenouvele = false;
    for (;;) {
      const token = await this.#getToken();
      const envoi = this.#preparer(method, route, options, token);
      const lue = await this.#envoyer(envoi, operation, {
        idempotent,
        timeoutMs: options.timeoutMs ?? this.#timeoutMs,
        maxBytes: options.maxBytes,
      });
      if (lue.status === 401 && !dejaRenouvele) {
        // Token expiré ou révoqué côté Xibo : la requête a été refusée, on en redemande un, une seule fois.
        if (this.#token?.value === token) this.#token = undefined;
        dejaRenouvele = true;
        continue;
      }
      if (lue.status < 200 || lue.status >= 300) throw this.#erreurDepuisReponse(lue, operation, !idempotent, token);
      return { status: lue.status, headers: lue.headers, data: this.#decoder<T>(lue, options, operation) };
    }
  }

  /**
   * Récupère toutes les pages d'une liste (paramètres `start` / `length`).
   * Si le total annoncé (X-Total-Count) change pendant la lecture, la lecture
   * recommence depuis le début (2 fois au plus).
   */
  async paginate<T>(route: string, query: XiboParams = {}): Promise<T[]> {
    for (let lecture = 0; lecture <= MAX_RELECTURES_LISTE; lecture++) {
      const resultat = await this.#lireToutesLesPages<T>(route, query);
      if (resultat !== LISTE_MODIFIEE) return resultat;
    }
    throw new XiboUnexpectedResponseError(
      `La liste GET ${route} change sans cesse pendant sa lecture (le total annoncé par Xibo varie)\u00a0; réessayer plus tard.`,
      { operation: `GET ${route}` },
    );
  }

  async #lireToutesLesPages<T>(route: string, query: XiboParams): Promise<T[] | typeof LISTE_MODIFIEE> {
    const operation = `GET ${route}`;
    const tout: T[] = [];
    let totalInitial: number | undefined;
    let pagePrecedente: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const { data, headers } = await this.request<T[]>("GET", route, {
        query: { ...query, start: page * this.pageSize, length: this.pageSize },
      });
      if (!Array.isArray(data)) {
        throw new XiboUnexpectedResponseError(`Réponse inattendue de Xibo pour ${operation}\u00a0: une liste était attendue.`, {
          operation,
        });
      }
      const totalBrut = headers.get("X-Total-Count");
      const total = totalBrut === null || !Number.isFinite(Number(totalBrut)) ? undefined : Number(totalBrut);
      if (page === 0) totalInitial = total;
      else if (total !== totalInitial) return LISTE_MODIFIEE;

      const signature = JSON.stringify(data);
      if (data.length > 0 && signature === pagePrecedente) {
        throw new XiboUnexpectedResponseError(
          `Xibo renvoie deux fois la même page pour ${operation}\u00a0: la pagination (start/length) ne semble pas prise en compte.`,
          { operation },
        );
      }
      pagePrecedente = signature;
      tout.push(...data);
      if (data.length < this.pageSize || (total !== undefined && tout.length >= total)) return tout;
    }
    throw new XiboUnexpectedResponseError(`Liste Xibo trop longue pour ${operation} (plus de ${MAX_PAGES} pages).`, {
      operation,
    });
  }

  // --- Token -----------------------------------------------------------------

  #getToken(): Promise<string> {
    if (this.#token && this.#now() < this.#token.expiresAt) return Promise.resolve(this.#token.value);
    // Requêtes simultanées : une seule demande de token partagée.
    this.#tokenEnCours ??= this.#demanderToken().finally(() => {
      this.#tokenEnCours = undefined;
    });
    return this.#tokenEnCours;
  }

  async #demanderToken(): Promise<string> {
    const operation = `POST ${TOKEN_ROUTE}`;
    const form = { grant_type: "client_credentials", client_id: this.#clientId, client_secret: this.#clientSecret };
    this.#onRequest?.({
      method: "POST",
      route: TOKEN_ROUTE,
      queryParams: [],
      formParams: paramNames(form),
      contentType: FORM_CONTENT_TYPE,
    });
    // Demander un token ne modifie rien dans Xibo : toujours réessayable.
    // Corps plafonné (T14p), y compris pour une réponse réussie.
    let lue: ReponseLue;
    try {
      lue = await this.#envoyer(
        {
          url: `${this.#baseUrl}${TOKEN_ROUTE}`,
          init: {
            method: "POST",
            headers: { "Content-Type": FORM_CONTENT_TYPE, Accept: "application/json" },
            body: toSearchParams(form).toString(),
          },
        },
        operation,
        { idempotent: true, timeoutMs: this.#timeoutMs, maxBytesSucces: MAX_TOKEN_BODY_BYTES },
      );
    } catch (erreur) {
      if (erreur instanceof XiboResponseTooLargeError) {
        // Sous-classe dédiée (T14s) : l'appelant ne la confond pas avec une
        // réponse trop lourde de l'appel demandé (ex. « capture trop lourde »).
        throw new XiboTokenResponseTooLargeError(
          `Réponse trop lourde de Xibo lors de la demande de token (plus de ${MAX_TOKEN_BODY_BYTES} octets)\u00a0: lecture abandonnée (vérifier XIBO_URL).`,
          { operation, status: erreur.status },
        );
      }
      throw erreur;
    }
    if (lue.status >= 300 && lue.status < 400) throw this.#erreurRedirection(lue.status, operation);
    if (lue.status === 400 || lue.status === 401 || lue.status === 403) {
      throw new XiboAuthError(
        "Xibo a refusé les identifiants de l'application (vérifier XIBO_CLIENT_ID et XIBO_CLIENT_SECRET, et que l'application Xibo autorise « client credentials »).",
        { operation, status: lue.status },
      );
    }
    if (lue.status < 200 || lue.status >= 300) throw this.#erreurDepuisReponse(lue, operation, false);
    let corps: { access_token?: unknown; expires_in?: unknown };
    try {
      corps = JSON.parse(new TextDecoder().decode(lue.corps)) as typeof corps;
    } catch {
      throw new XiboUnexpectedResponseError("Réponse illisible de Xibo lors de la demande de token.", { operation });
    }
    if (!corps || typeof corps.access_token !== "string" || corps.access_token === "") {
      throw new XiboUnexpectedResponseError("Xibo n'a pas renvoyé de token d'accès.", { operation });
    }
    const dureeMs = (typeof corps.expires_in === "number" && corps.expires_in > 0 ? corps.expires_in : 3600) * 1000;
    // Marge plafonnée à la moitié de la durée de vie (sinon un token court serait redemandé à chaque appel).
    const marge = Math.min(this.#tokenMarginMs, dureeMs / 2);
    this.#token = { value: corps.access_token, expiresAt: this.#now() + dureeMs - marge };
    return corps.access_token;
  }

  // --- Envoi -----------------------------------------------------------------

  #trace(method: XiboMethod, route: string, options: XiboRequestOptions): void {
    if (!this.#onRequest) return;
    this.#onRequest({
      method,
      route,
      queryParams: paramNames(options.query ?? {}),
      formParams: options.multipart
        ? [...paramNames(options.multipart.params), ...Object.keys(options.multipart.files)]
        : paramNames(options.form ?? {}),
      contentType: method === "GET" ? undefined : options.multipart ? "multipart/form-data" : FORM_CONTENT_TYPE,
    });
  }

  #preparer(method: XiboMethod, route: string, options: XiboRequestOptions, token: string): Envoi {
    const chemin = route.replace(/\{(\w+)\}/g, (_, nom: string) => {
      const valeur = options.path?.[nom];
      if (valeur === undefined || valeur === "") {
        throw new XiboError(`Paramètre « ${nom} » manquant pour appeler ${method} ${route}.`);
      }
      return encodeURIComponent(String(valeur));
    });
    const query = options.query ? toSearchParams(options.query).toString() : "";
    const url = `${this.#baseUrl}${chemin}${query ? `?${query}` : ""}`;
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: "application/json" };
    const init: RequestInit = { method, headers };

    if (method !== "GET") {
      if (options.multipart) {
        const data = new FormData();
        for (const [nom, valeur] of toSearchParams(options.multipart.params)) data.append(nom, valeur);
        for (const [nom, fichier] of Object.entries(options.multipart.files)) data.append(nom, fichier.data, fichier.fileName);
        init.body = data; // fetch ajoute lui-même l'en-tête multipart avec sa frontière.
      } else {
        // Xibo exige ce type pour tous les PUT ; on l'utilise aussi pour POST et DELETE.
        headers["Content-Type"] = FORM_CONTENT_TYPE;
        init.body = toSearchParams(options.form ?? {}).toString();
      }
    }
    return { url, init };
  }

  /**
   * Envoie la requête et lit le corps de la réponse (en entier pour une
   * réponse réussie sans `maxBytes` ni `maxBytesSucces`, plafonné pour une
   * réponse d'erreur), avec délai maximal `timeoutMs` (couvrant aussi la
   * lecture du corps) et nouvelles tentatives selon la règle (`idempotent`).
   * Voir `OptionsEnvoi` pour les deux plafonds.
   */
  async #envoyer(
    envoi: Envoi,
    operation: string,
    { idempotent, timeoutMs, maxBytes, maxBytesSucces }: OptionsEnvoi,
  ): Promise<ReponseLue> {
    for (let tentative = 0; ; tentative++) {
      const peutReessayer = tentative < this.#retries;
      const attendre = () => sleep(this.#retryBaseDelayMs * 2 ** tentative);
      let reponse: Response;
      try {
        reponse = await this.#fetch(envoi.url, {
          ...envoi.init,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (erreur) {
        const avantEnvoi = echecAvantEnvoi(erreur);
        if (peutReessayer && (idempotent || avantEnvoi)) {
          await attendre();
          continue;
        }
        throw this.#erreurReseau(erreur, operation, tentative + 1, timeoutMs, !idempotent && !avantEnvoi, false);
      }
      if (reponse.status >= 500 && idempotent && peutReessayer) {
        await reponse.body?.cancel().catch(() => undefined);
        await attendre();
        continue;
      }
      // Réponse d'erreur sans `maxBytes` : plafond par défaut (T14n).
      const enErreur = reponse.status < 200 || reponse.status >= 300;
      const limite = maxBytes ?? (enErreur ? MAX_ERROR_BODY_BYTES : maxBytesSucces);
      try {
        const corps = await lireCorps(reponse, operation, limite);
        return { status: reponse.status, headers: reponse.headers, corps, essais: tentative + 1 };
      } catch (erreur) {
        if (erreur instanceof XiboResponseTooLargeError) {
          // Réponse d'erreur trop lourde (T14k) : lecture abandonnée (flux déjà
          // annulé), mais c'est le code HTTP qui compte (401 → nouveau token,
          // 404 → introuvable…) : l'erreur est construite sans le détail de Xibo.
          if (enErreur) {
            return {
              status: reponse.status,
              headers: reponse.headers,
              corps: new Uint8Array(0),
              essais: tentative + 1,
              corpsAbandonne: true,
            };
          }
          // Réponse réussie trop lourde : la relire donnerait le même résultat.
          throw erreur;
        }
        // Coupure ou délai pendant la lecture de la réponse : Xibo a reçu la requête.
        if (peutReessayer && idempotent) {
          await attendre();
          continue;
        }
        throw this.#erreurReseau(erreur, operation, tentative + 1, timeoutMs, !idempotent, true);
      }
    }
  }

  #erreurReseau(
    erreur: unknown,
    operation: string,
    essais: number,
    timeoutMs: number,
    incertain: boolean,
    pendantLecture: boolean,
  ): XiboError {
    const details: XiboErrorDetails = { operation, resultatIncertain: incertain };
    if (estTimeout(erreur)) {
      return new XiboTimeoutError(
        incertain
          ? `Xibo n'a pas répondu à temps pour ${operation}\u00a0; ${AVERTISSEMENT_INCERTAIN}`
          : `Xibo n'a pas répondu à temps (${operation}, délai ${timeoutMs} ms, ${essais} essai(s)).`,
        details,
      );
    }
    if (incertain) {
      return new XiboUnavailableError(`La connexion avec Xibo a été coupée pendant ${operation}\u00a0; ${AVERTISSEMENT_INCERTAIN}`, details);
    }
    if (pendantLecture) {
      return new XiboUnavailableError(`La réponse de Xibo a été interrompue (${operation}, ${essais} essai(s)).`, details);
    }
    const codes = codesErreur(erreur);
    const code = codes.length > 0 ? ` (${codes[0]})` : "";
    return new XiboUnavailableError(`Impossible de joindre Xibo${code} pour ${operation} après ${essais} essai(s).`, details);
  }

  #erreurRedirection(status: number, operation: string): XiboError {
    return new XiboRedirectError(
      `Xibo redirige vers une autre adresse (code ${status}) pour ${operation}\u00a0: corrigez XIBO_URL (http ou https, nom de domaine, chemin).`,
      { operation, status },
    );
  }

  #decoder<T>(lue: ReponseLue, options: XiboRequestOptions, operation: string): T {
    if (options.responseType === "binary") {
      const binaire: XiboBinary = {
        contentType: lue.headers.get("Content-Type") ?? "application/octet-stream",
        data: lue.corps,
      };
      return binaire as T;
    }
    const texte = new TextDecoder().decode(lue.corps);
    if (texte.trim() === "") return undefined as T;
    try {
      return JSON.parse(texte) as T;
    } catch {
      throw new XiboUnexpectedResponseError(`Réponse illisible de Xibo pour ${operation}.`, {
        operation,
        status: lue.status,
      });
    }
  }

  #erreurDepuisReponse(lue: ReponseLue, operation: string, incertain: boolean, token?: string): XiboError {
    const status = lue.status;
    if (status >= 300 && status < 400) return this.#erreurRedirection(status, operation);
    let xiboMessage: string | undefined;
    let property: string | undefined;
    let corpsErreurXibo = false;
    try {
      const corps = JSON.parse(new TextDecoder().decode(lue.corps)) as {
        error?: { message?: unknown; data?: { property?: unknown } } | string;
        message?: unknown;
      };
      // T29 : corps d'erreur de Xibo { "error": { "message": "…", "code": …, "data": … } }.
      corpsErreurXibo =
        typeof corps.error === "object" &&
        corps.error !== null &&
        typeof corps.error.message === "string" &&
        corps.error.message.trim() !== "";
      const brut =
        typeof corps.error === "object" && corps.error !== null ? corps.error.message : (corps.message ?? corps.error);
      if (typeof brut === "string" && brut.trim()) xiboMessage = this.redact(brut.trim(), token);
      const prop = typeof corps.error === "object" && corps.error !== null ? corps.error.data?.property : undefined;
      if (typeof prop === "string") property = this.redact(prop, token);
    } catch {
      // Corps absent ou non JSON (page HTML…) : on se contente du code HTTP.
    }
    const details: XiboErrorDetails = { operation, status, xiboMessage, property, corpsErreurXibo };
    const precision = xiboMessage
      ? ` Xibo indique\u00a0: « ${xiboMessage} ».`
      : lue.corpsAbandonne
        ? " Détail de Xibo trop long\u00a0: non lu."
        : "";

    if (status === 401) {
      return new XiboAuthError(`Xibo a refusé l'accès pour ${operation}, même après renouvellement du token.${precision}`, details);
    }
    if (status === 403) {
      return new XiboAuthError(`Le compte API Xibo n'a pas les droits nécessaires pour ${operation}.${precision}`, details);
    }
    if (status === 404) {
      return new XiboNotFoundError(`Élément introuvable dans Xibo (${operation}).${precision}`, details);
    }
    if (status === 409) {
      return new XiboConflictError(`Xibo signale un doublon (${operation}).${precision}`, details);
    }
    if (status === 400 || status === 422) {
      return new XiboValidationError(`Xibo a refusé les données envoyées (${operation}).${precision}`, details);
    }
    if (status >= 500) {
      return new XiboUnavailableError(
        incertain
          ? `Xibo est en erreur (code ${status}) pour ${operation}\u00a0; ${AVERTISSEMENT_INCERTAIN}${precision}`
          : `Xibo est en erreur (code ${status}) pour ${operation}, après ${lue.essais} essai(s).${precision}`,
        { ...details, resultatIncertain: incertain },
      );
    }
    return new XiboUnexpectedResponseError(`Réponse inattendue de Xibo (code ${status}) pour ${operation}.${precision}`, details);
  }
}
