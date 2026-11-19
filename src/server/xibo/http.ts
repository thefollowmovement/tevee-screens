// Couche HTTP du client Xibo : token OAuth2 (client_credentials) mis en cache,
// encodage formulaire, nouvelles tentatives sur 5xx / erreurs réseau, délai
// maximal par requête, pagination start/length et erreurs typées.

import type { XiboConfig, XiboRequestTrace } from "./config";
import { normalizeXiboUrl } from "./config";
import {
  XiboAuthError,
  XiboConflictError,
  XiboError,
  XiboNotFoundError,
  XiboTimeoutError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
  XiboValidationError,
} from "./errors";
import { paramNames, toSearchParams, type XiboParams } from "./form";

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

const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const TOKEN_ROUTE = "/authorize/access_token";
const MAX_PAGES = 1000;

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

interface Envoi {
  url: string;
  init: RequestInit;
}

export class XiboHttp {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly retryBaseDelayMs: number;
  readonly pageSize: number;
  private readonly tokenMarginMs: number;
  private token?: { value: string; expiresAt: number };
  private tokenEnCours?: Promise<string>;

  constructor(private readonly config: XiboConfig) {
    this.baseUrl = `${normalizeXiboUrl(config.url)}/api`;
    this.fetchImpl = config.fetch ?? fetch;
    this.now = config.now ?? Date.now;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.retries = Math.max(0, config.retries ?? 2);
    this.retryBaseDelayMs = config.retryBaseDelayMs ?? 300;
    this.pageSize = config.pageSize ?? 100;
    this.tokenMarginMs = (config.tokenMarginSeconds ?? 60) * 1000;
  }

  /** Oublie le token en cache (le prochain appel en redemandera un). */
  clearToken(): void {
    this.token = undefined;
  }

  /** Appel d'une route de l'API (route écrite comme dans le swagger, ex. « /display/status/{id} »). */
  async request<T>(method: XiboMethod, route: string, options: XiboRequestOptions = {}): Promise<XiboResponse<T>> {
    const operation = `${method} ${route}`;
    if (options.multipart && method !== "POST") {
      throw new XiboError(`Envoi de fichier impossible en ${method} : Xibo n'accepte le multipart qu'en POST.`);
    }
    this.trace(method, route, options);

    let dejaRenouvele = false;
    for (;;) {
      const token = await this.getToken();
      const envoi = this.preparer(method, route, options, token);
      const reponse = await this.envoyer(envoi, operation);
      if (reponse.status === 401 && !dejaRenouvele) {
        // Token expiré ou révoqué côté Xibo : on en redemande un, une seule fois.
        await reponse.body?.cancel();
        if (this.token?.value === token) this.token = undefined;
        dejaRenouvele = true;
        continue;
      }
      if (!reponse.ok) throw await this.erreurDepuisReponse(reponse, operation, token);
      return { status: reponse.status, headers: reponse.headers, data: await this.lire<T>(reponse, options, operation) };
    }
  }

  /** Récupère toutes les pages d'une liste (paramètres `start` / `length`). */
  async paginate<T>(route: string, query: XiboParams = {}): Promise<T[]> {
    const tout: T[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const start = page * this.pageSize;
      const { data, headers } = await this.request<T[]>("GET", route, {
        query: { ...query, start, length: this.pageSize },
      });
      if (!Array.isArray(data)) {
        throw new XiboUnexpectedResponseError(`Réponse inattendue de Xibo pour GET ${route} : une liste était attendue.`, {
          operation: `GET ${route}`,
        });
      }
      tout.push(...data);
      const totalBrut = headers.get("X-Total-Count");
      const total = totalBrut === null ? Number.NaN : Number(totalBrut);
      if (data.length < this.pageSize || (Number.isFinite(total) && tout.length >= total)) return tout;
    }
    throw new XiboUnexpectedResponseError(`Liste Xibo trop longue pour GET ${route} (plus de ${MAX_PAGES} pages).`, {
      operation: `GET ${route}`,
    });
  }

  // --- Token -----------------------------------------------------------------

  private getToken(): Promise<string> {
    if (this.token && this.now() < this.token.expiresAt) return Promise.resolve(this.token.value);
    // Requêtes simultanées : une seule demande de token partagée.
    this.tokenEnCours ??= this.demanderToken().finally(() => {
      this.tokenEnCours = undefined;
    });
    return this.tokenEnCours;
  }

  private async demanderToken(): Promise<string> {
    const operation = `POST ${TOKEN_ROUTE}`;
    const form = {
      grant_type: "client_credentials",
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    };
    this.config.onRequest?.({
      method: "POST",
      route: TOKEN_ROUTE,
      queryParams: [],
      formParams: paramNames(form),
      contentType: FORM_CONTENT_TYPE,
    });
    const reponse = await this.envoyer(
      {
        url: `${this.baseUrl}${TOKEN_ROUTE}`,
        init: {
          method: "POST",
          headers: { "Content-Type": FORM_CONTENT_TYPE, Accept: "application/json" },
          body: toSearchParams(form).toString(),
        },
      },
      operation,
    );
    if (reponse.status === 400 || reponse.status === 401 || reponse.status === 403) {
      await reponse.body?.cancel();
      throw new XiboAuthError(
        "Xibo a refusé les identifiants de l'application (vérifier XIBO_CLIENT_ID et XIBO_CLIENT_SECRET, et que l'application Xibo autorise « client credentials »).",
        { operation, status: reponse.status },
      );
    }
    if (!reponse.ok) throw await this.erreurDepuisReponse(reponse, operation);
    let corps: { access_token?: unknown; expires_in?: unknown };
    try {
      corps = (await reponse.json()) as typeof corps;
    } catch {
      throw new XiboUnexpectedResponseError("Réponse illisible de Xibo lors de la demande de token.", { operation });
    }
    if (typeof corps.access_token !== "string" || corps.access_token === "") {
      throw new XiboUnexpectedResponseError("Xibo n'a pas renvoyé de token d'accès.", { operation });
    }
    const dureeSecondes = typeof corps.expires_in === "number" && corps.expires_in > 0 ? corps.expires_in : 3600;
    this.token = {
      value: corps.access_token,
      expiresAt: this.now() + dureeSecondes * 1000 - this.tokenMarginMs,
    };
    return corps.access_token;
  }

  // --- Envoi -----------------------------------------------------------------

  private trace(method: XiboMethod, route: string, options: XiboRequestOptions): void {
    if (!this.config.onRequest) return;
    const trace: XiboRequestTrace = {
      method,
      route,
      queryParams: paramNames(options.query ?? {}),
      formParams: options.multipart
        ? [...paramNames(options.multipart.params), ...Object.keys(options.multipart.files)]
        : paramNames(options.form ?? {}),
      contentType: method === "GET" ? undefined : options.multipart ? "multipart/form-data" : FORM_CONTENT_TYPE,
    };
    this.config.onRequest(trace);
  }

  private preparer(method: XiboMethod, route: string, options: XiboRequestOptions, token: string): Envoi {
    const chemin = route.replace(/\{(\w+)\}/g, (_, nom: string) => {
      const valeur = options.path?.[nom];
      if (valeur === undefined || valeur === "") {
        throw new XiboError(`Paramètre « ${nom} » manquant pour appeler ${method} ${route}.`);
      }
      return encodeURIComponent(String(valeur));
    });
    const query = options.query ? toSearchParams(options.query).toString() : "";
    const url = `${this.baseUrl}${chemin}${query ? `?${query}` : ""}`;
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

  /** Envoie la requête avec délai maximal et nouvelles tentatives (réseau / 5xx uniquement). */
  private async envoyer(envoi: Envoi, operation: string): Promise<Response> {
    for (let tentative = 0; ; tentative++) {
      const derniere = tentative >= this.retries;
      let reponse: Response;
      try {
        reponse = await this.fetchImpl(envoi.url, { ...envoi.init, signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (erreur) {
        if (!derniere) {
          await sleep(this.retryBaseDelayMs * 2 ** tentative);
          continue;
        }
        throw this.erreurReseau(erreur, operation, tentative + 1);
      }
      if (reponse.status >= 500 && !derniere) {
        await reponse.body?.cancel();
        await sleep(this.retryBaseDelayMs * 2 ** tentative);
        continue;
      }
      return reponse;
    }
  }

  private erreurReseau(erreur: unknown, operation: string, essais: number): XiboError {
    const nom = erreur instanceof Error ? erreur.name : "";
    if (nom === "TimeoutError" || nom === "AbortError") {
      return new XiboTimeoutError(
        `Xibo n'a pas répondu à temps (${operation}, délai ${this.timeoutMs} ms, ${essais} essai(s)).`,
        { operation },
      );
    }
    const cause = erreur instanceof Error && erreur.cause && typeof erreur.cause === "object" ? erreur.cause : undefined;
    const code = cause && "code" in cause && typeof cause.code === "string" ? ` (${cause.code})` : "";
    return new XiboUnavailableError(`Impossible de joindre Xibo${code} pour ${operation} après ${essais} essai(s).`, {
      operation,
    });
  }

  private async lire<T>(reponse: Response, options: XiboRequestOptions, operation: string): Promise<T> {
    if (options.responseType === "binary") {
      const binaire: XiboBinary = {
        contentType: reponse.headers.get("Content-Type") ?? "application/octet-stream",
        data: new Uint8Array(await reponse.arrayBuffer()),
      };
      return binaire as T;
    }
    const texte = await reponse.text();
    if (texte.trim() === "") return undefined as T;
    try {
      return JSON.parse(texte) as T;
    } catch {
      throw new XiboUnexpectedResponseError(`Réponse illisible de Xibo pour ${operation}.`, {
        operation,
        status: reponse.status,
      });
    }
  }

  /** Retire le secret et le token d'un texte venu de l'extérieur. */
  private nettoyer(texte: string, token?: string): string {
    let propre = texte;
    for (const sensible of [this.config.clientSecret, token, this.token?.value]) {
      if (sensible && sensible.length >= 4) propre = propre.split(sensible).join("***");
    }
    return propre.slice(0, 500);
  }

  private async erreurDepuisReponse(reponse: Response, operation: string, token?: string): Promise<XiboError> {
    const status = reponse.status;
    let xiboMessage: string | undefined;
    let property: string | undefined;
    try {
      const corps = JSON.parse(await reponse.text()) as {
        error?: { message?: unknown; data?: { property?: unknown } } | string;
        message?: unknown;
      };
      const brut =
        typeof corps.error === "object" && corps.error !== null ? corps.error.message : (corps.message ?? corps.error);
      if (typeof brut === "string" && brut.trim()) xiboMessage = this.nettoyer(brut.trim(), token);
      const prop = typeof corps.error === "object" && corps.error !== null ? corps.error.data?.property : undefined;
      if (typeof prop === "string") property = prop;
    } catch {
      // Corps absent ou non JSON : on se contente du code HTTP.
    }
    const details = { operation, status, xiboMessage, property };
    const precision = xiboMessage ? ` Xibo indique : « ${xiboMessage} ».` : "";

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
        `Xibo est en erreur (code ${status}) pour ${operation}, après ${this.retries + 1} essai(s).${precision}`,
        details,
      );
    }
    return new XiboUnexpectedResponseError(`Réponse inattendue de Xibo (code ${status}) pour ${operation}.${precision}`, details);
  }
}
