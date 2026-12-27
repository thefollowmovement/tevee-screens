// État de la demande de capture affiché sur une carte : jamais le texte brut
// d'une tâche en échec (jargon Xibo, routes techniques, « vérifier dans Xibo »).
import { describe, expect, it } from "vitest";
import type { Job, Screen } from "@/server/auth";
import { XiboNotFoundError, XiboUnavailableError } from "@/server/xibo/errors";
import { XiboHttp, type XiboMethod } from "@/server/xibo/http";
import { NBSP } from "@/test-utils/espaces";
import { INTERNAL_ERROR_FINAL, INTERRUPTED_TOO_OFTEN } from "@/worker/jobs/runner";
import { CAPTURE_FAILED_GENERIC, CAPTURE_GAVE_UP_OFFLINE, CAPTURE_TIMEOUT, clientCaptureFailure } from "./capture-errors";
import { CAPTURE_NOTE_RUNNING, CAPTURE_NOTE_WAITING, captureRequestStatus } from "./overview";

const NOW = new Date("2026-11-20T10:00:00Z");
const screen = {
  id: "ecran-1",
  clientId: "client-a",
  lastScreenshotAt: null,
} as unknown as Screen;

function job(patch: Partial<Job>): Job {
  return {
    id: `job-${Math.random()}`,
    type: "screenshot",
    clientId: "client-a",
    status: "pending",
    error: null,
    payload: { screenId: "ecran-1" },
    createdAt: NOW,
    updatedAt: NOW,
    finishedAt: null,
    ...patch,
  } as Job;
}

/**
 * Erreur écrite par le client Xibo d'aujourd'hui pour cette réponse : vrai
 * code (`XiboHttp`), fausse fonction `fetch` (aucun réseau).
 */
async function currentXiboError(method: XiboMethod, route: string, answer: { status: number; body: unknown }, retries = 0): Promise<Error> {
  const http = new XiboHttp({
    url: "http://localhost:4010",
    clientId: "exemple",
    clientSecret: "valeur-factice-des-tests",
    retries,
    retryBaseDelayMs: 0,
    fetch: async (input) =>
      String(input).endsWith("/authorize/access_token")
        ? Response.json({ access_token: "jeton-factice", expires_in: 3600 })
        : Response.json(answer.body, { status: answer.status }),
  });
  return http.request(method, route, { path: { displayId: 1 } }).then(
    () => new Error(`${method} ${route} : aucune erreur`),
    (error: unknown) => error as Error,
  );
}

/** Le même 404 écrit par le client Xibo d'aujourd'hui (insécable avant « : ») ; l'ancien texte en base reste dans la liste. */
const CURRENT_NOT_FOUND = await currentXiboError("PUT", "/display/requestscreenshot/{displayId}", {
  status: 404,
  body: { error: { message: "Panne simulée" } },
});

const JARGON = /xibo|\/api\/|\/display|https?:|PUT |GET |\b404\b|\b500\b|interne|tâche/i;

describe("captureRequestStatus : échec", () => {
  it.each([
    ["XiboNotFoundError", new XiboNotFoundError("Élément introuvable dans Xibo (PUT /display/requestscreenshot/{displayId}). Xibo indique : « Panne simulée ».").message],
    ["XiboNotFoundError (texte d'aujourd'hui)", CURRENT_NOT_FOUND.message],
    ["XiboUnavailableError", new XiboUnavailableError("Xibo est indisponible (GET /api/display, 500).").message],
    ["tâche interrompue (worker)", INTERRUPTED_TOO_OFTEN],
    ["erreur interne (worker)", INTERNAL_ERROR_FINAL],
    ["sans message", null],
    ["message inconnu", "Error: quelque chose de technique"],
  ])("%s : texte générique, sans jargon", (_label, error) => {
    const status = captureRequestStatus(screen, [job({ status: "failed", error, finishedAt: NOW })]);
    expect(status).toEqual({ kind: "failed", note: CAPTURE_FAILED_GENERIC });
    expect(status!.note).not.toMatch(JARGON);
  });

  it("le 404 d'aujourd'hui : XiboNotFoundError au texte exact", () => {
    expect(CURRENT_NOT_FOUND).toBeInstanceOf(XiboNotFoundError);
    expect(CURRENT_NOT_FOUND.message).toBe(
      `Élément introuvable dans Xibo (PUT /display/requestscreenshot/{displayId}). Xibo indique${NBSP}: « Panne simulée ».`,
    );
  });

  it("échecs connus du handler de capture : explication pour le commerçant", () => {
    const offline = captureRequestStatus(screen, [job({ status: "failed", error: CAPTURE_GAVE_UP_OFFLINE, finishedAt: NOW })]);
    expect(offline!.note).toContain("l'écran est resté hors ligne trop longtemps");
    const timeout = captureRequestStatus(screen, [job({ status: "failed", error: CAPTURE_TIMEOUT, finishedAt: NOW })]);
    expect(timeout!.note).toContain("n'a pas envoyé son image à temps");
    for (const s of [offline, timeout]) {
      expect(s!.note).toMatch(/^La dernière capture n'a pas pu être prise/);
      expect(s!.note).not.toMatch(JARGON);
    }
  });

  it("clientCaptureFailure ne se laisse pas piéger par les noms de propriétés d'objet", () => {
    for (const error of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      expect(clientCaptureFailure(error)).toBe(CAPTURE_FAILED_GENERIC);
    }
  });

  it("échec plus ancien que la dernière capture : rien ; tâche d'un autre client : ignorée", () => {
    const captured = { ...screen, lastScreenshotAt: new Date(NOW.getTime() + 1000) } as Screen;
    expect(captureRequestStatus(captured, [job({ status: "failed", error: CAPTURE_TIMEOUT, finishedAt: NOW })])).toBeNull();
    expect(captureRequestStatus(screen, [job({ status: "failed", clientId: "client-b", finishedAt: NOW })])).toBeNull();
  });
});

describe("captureRequestStatus : tâche active", () => {
  it("écran connecté : « mise à jour en cours »", () => {
    for (const status of ["pending", "running"] as const) {
      expect(captureRequestStatus(screen, [job({ status })], "online")).toEqual({ kind: "running", note: CAPTURE_NOTE_RUNNING });
    }
  });

  it("tâche « waiting », ou tâche pas encore prise sur un écran hors ligne / indisponible : « en attente de connexion »", () => {
    expect(captureRequestStatus(screen, [job({ status: "waiting" })], "online")).toEqual({ kind: "waiting", note: CAPTURE_NOTE_WAITING });
    for (const state of ["offline", "missing"] as const) {
      expect(captureRequestStatus(screen, [job({ status: "pending" })], state)).toEqual({ kind: "waiting", note: CAPTURE_NOTE_WAITING });
    }
  });
});
