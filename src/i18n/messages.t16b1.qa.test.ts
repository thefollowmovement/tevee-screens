// QA T16b1 — cas limites des textes traduits, sans base ni page : états de
// publication (chaque refus du worker), retrouver la clé d'un message français
// stocké (`refusalRef`, `localizeMediaMessage`), alertes de chaque sorte,
// pluriels 0/1/2/1234, dates autour des changements d'heure (heure de Paris),
// tailles et durées dans les deux langues, et « français exactement comme avant ».
import { describe, expect, it } from "vitest";
import { DICTIONARIES, interpolate, translatePlural, type MessageKey, type PluralBase } from "@/i18n";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { formatAddedOn, formatSize, stateLabel } from "@/app/(client)/mediatheque/format";
import { clientAlertText } from "@/server/alerts/types";
import { UPLOAD_IN_PROGRESS } from "@/server/media/delete";
import {
  ANIMATED_IMAGE,
  EMPTY_FILE,
  FORMAT_NOT_SUPPORTED,
  MOV_NEEDS_CONVERSION,
  SERVER_PROCESSING_ERROR,
  TOO_LARGE_IMAGE,
  TOO_LARGE_VIDEO,
  VIDEO_TOO_LARGE_DIMENSIONS,
} from "@/server/media/formats";
import { NOT_SAME_ORIGIN, NOT_SIGNED_IN, TOO_LARGE_ANY, UPLOAD_SERVER_ERROR } from "@/server/media/http";
import { TOO_MANY_PIXELS, UNREADABLE_FILE } from "@/server/media/import";
import {
  clientMessageForJob,
  DELETE_FAILED_GENERIC,
  DELETE_NEEDS_TEVEE,
  localizeMediaMessage,
  NOT_SENT_MESSAGE,
  UPLOAD_FAILED_GENERIC,
} from "@/server/media/library";
import { formatPeriod, formatPeriodDate, parseParisInput } from "@/server/publish/period";
import {
  PUBLISH_MEDIA_DELETING,
  PUBLISH_MEDIA_NOT_READY,
  publicationState,
  readableRefusal,
  refusalRef,
  SCREEN_NOT_READY,
} from "@/server/publish/state";
import {
  CAPTURE_GAVE_UP_OFFLINE,
  CAPTURE_TIMEOUT,
  CAPTURE_TOO_OLD,
  clientCaptureFailure,
} from "@/server/screens/capture-errors";
import { formatCaptureTime, formatDuration, formatLastContact } from "@/server/screens/format";
import { clientStateLabel } from "@/server/screens/overview";
import { translateRef } from "@/i18n";

/** Lettres et guillemets propres au français (un texte anglais n'en contient pas, noms saisis retirés). */
const FRENCH = /[àâçéèêëîïôûùüÿœ«»]/i;
const TECH = /xibo|https?:|\/api\/|\bHTTP\b|\b[45]\d\d\b/i;
function expectEnglish(text: string, userContent: readonly string[] = []) {
  let rest = text;
  for (const name of userContent) rest = rest.split(name).join("");
  expect(rest, text).not.toMatch(FRENCH);
  expect(text, text).not.toMatch(TECH);
}
const ensp = (s: string) => s.replace(/[  ]/g, " ");

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// --- Publication : chaque état, chaque refus du worker ------------------------------

type Step = { key: string; label: string; status: "pending" | "running" | "succeeded" | "failed" | "waiting" | "skipped" };
const step = (key: string, status: Step["status"]): Step => ({ key, label: key, status });
const job = (status: "pending" | "running" | "succeeded" | "failed" | "waiting", steps: Step[], error: string | null = null) => ({
  id: "j",
  status,
  steps,
  createdAt: new Date("2026-10-25T00:30:00Z"),
  finishedAt: null,
  startedAt: null,
  error,
});

/** Noms saisis piégeux : accents, guillemets français, accolades, texte des gabarits eux-mêmes. */
const TRICKY_NAMES = [
  "Promo été « spéciale »",
  "{name}",
  "Menu du jour {count}",
  "Le média « X » est en cours de suppression",
  " ",
  "É",
];

describe("QA T16b1 — état de la publication en anglais", () => {
  it("jamais publié, en attente, en cours, hors ligne, réussi : texte anglais exact", () => {
    const cases: [ReturnType<typeof publicationState>, MessageKey][] = [
      [publicationState(null), "publication.none"],
      [publicationState(job("pending", [])), "publication.inProgress"],
      [publicationState(job("running", [step("sent", "running")])), "publication.inProgress"],
      [publicationState(job("waiting", [step("sent", "succeeded"), step("downloaded", "waiting")])), "publication.waitingOffline"],
      // « waiting » sans étape « downloaded » en attente (reprise) : en cours.
      [publicationState(job("waiting", [step("sent", "waiting")])), "publication.inProgress"],
      [publicationState(job("succeeded", [])), "publication.succeeded"],
    ];
    for (const [state, key] of cases) {
      expect(state.messageRef.key).toBe(key);
      expect(translateRef("en", state.messageRef)).toBe(en[key]);
      // Le message français reste celui d'avant (même clé).
      expect(state.message).toBe(fr[key]);
      expectEnglish(translateRef("en", state.messageRef));
    }
  });

  it("échec à chaque étape, erreur technique (Xibo, HTTP) : message anglais de l'étape, jamais le texte brut", () => {
    const tech = "Xibo a répondu HTTP 500 sur /api/playlist/widget/12 : « Internal Server Error »";
    for (const [steps, key] of [
      [[step("sent", "failed")], "publication.failed.sent"],
      [[step("sent", "succeeded"), step("downloaded", "failed")], "publication.failed.downloaded"],
      [[step("sent", "succeeded"), step("downloaded", "succeeded"), step("confirmed", "failed")], "publication.failed.confirmed"],
      // Aucune étape marquée en échec : la première non faite.
      [[step("sent", "succeeded")], "publication.failed.downloaded"],
      [[], "publication.failed.sent"],
    ] as const) {
      const state = publicationState(job("failed", [...steps], tech), true);
      expect(state.status).toBe("failed");
      expect(state.canRetry).toBe(true);
      const text = translateRef("en", state.messageRef);
      expect(text).toBe(en[key]);
      expectEnglish(text);
    }
  });

  it("refus du worker « écran pas prêt » : anglais, et même texte français qu'avant", () => {
    const state = publicationState(job("failed", [step("sent", "failed")], SCREEN_NOT_READY));
    expect(translateRef("en", state.messageRef)).toBe(en["publication.screenNotReady"]);
    expect(state.message).toBe(SCREEN_NOT_READY);
  });

  it("refus du worker « média en suppression » / « pas prêt » : nom saisi gardé tel quel, reste en anglais", () => {
    for (const name of TRICKY_NAMES) {
      for (const [build, key] of [
        [PUBLISH_MEDIA_DELETING, "publication.mediaDeleting"],
        [PUBLISH_MEDIA_NOT_READY, "publication.mediaNotReady"],
      ] as const) {
        const stored = build(name);
        const ref = refusalRef(stored);
        expect(ref, `${key} « ${name} »`).toEqual({ key, params: { name } });
        const state = publicationState(job("failed", [step("sent", "failed")], stored));
        // Français : exactement le texte stocké (comme avant, via readableRefusal).
        expect(state.message).toBe(stored);
        expect(state.message).toBe(readableRefusal(stored));
        const text = translateRef("en", state.messageRef);
        expect(text).toBe(interpolate(en[key], { name }));
        expectEnglish(text, [name]);
      }
    }
  });

  it("refusalRef et readableRefusal toujours d'accord (un refus lisible en français est traduit en anglais)", () => {
    const samples = [
      null,
      undefined,
      "",
      SCREEN_NOT_READY,
      `${SCREEN_NOT_READY} `,
      PUBLISH_MEDIA_DELETING(""),
      PUBLISH_MEDIA_NOT_READY(""),
      PUBLISH_MEDIA_DELETING("a"),
      "Le média « a » est en cours de suppression",
      "Un média de cet écran appartient à un autre client.",
      "Xibo : erreur 500",
    ];
    for (const s of samples) {
      expect(refusalRef(s) !== null, String(s)).toBe(readableRefusal(s) !== null);
    }
  });

  it("refus stocké par une version précédente (autre formulation) ou inconnu : message anglais générique de l'étape, jamais de français", () => {
    for (const stored of [
      "Le média « Promo » est en cours de suppression : retirez-le puis publiez.",
      "Cet écran n'est pas prêt.",
      "Erreur inattendue",
      "Le média « Promo » n'est pas encore prêt",
    ]) {
      const state = publicationState(job("failed", [step("sent", "failed")], stored), true);
      const text = translateRef("en", state.messageRef);
      expect(text).toBe(en["publication.failed.sent"]);
      expectEnglish(text);
    }
  });
});

// --- Médias : messages français stockés retrouvés par leur clé ----------------------------

describe("QA T16b1 — localizeMediaMessage", () => {
  const KNOWN: [string, MessageKey][] = [
    [FORMAT_NOT_SUPPORTED, "mediaError.formatNotSupported"],
    [EMPTY_FILE, "mediaError.emptyFile"],
    [TOO_LARGE_IMAGE, "mediaError.imageTooLarge"],
    [TOO_LARGE_VIDEO, "mediaError.videoTooLarge"],
    [ANIMATED_IMAGE, "mediaError.animatedImage"],
    [VIDEO_TOO_LARGE_DIMENSIONS, "mediaError.videoDimensions"],
    [MOV_NEEDS_CONVERSION, "mediaError.movNeedsConversion"],
    [SERVER_PROCESSING_ERROR, "mediaError.processing"],
    [UNREADABLE_FILE, "mediaError.unreadable"],
    [TOO_MANY_PIXELS, "mediaError.tooManyPixels"],
    [TOO_LARGE_ANY, "mediaError.tooLargeAny"],
    [UPLOAD_SERVER_ERROR, "mediaError.serverError"],
    [NOT_SAME_ORIGIN, "mediaError.notSameOrigin"],
    [NOT_SIGNED_IN, "mediaError.notSignedIn"],
    [UPLOAD_FAILED_GENERIC, "mediaError.uploadFailedGeneric"],
    [DELETE_FAILED_GENERIC, "mediaError.deleteFailedGeneric"],
    [DELETE_NEEDS_TEVEE, "mediaError.deleteNeedsTevee"],
    [NOT_SENT_MESSAGE, "mediaError.notSent"],
    // Textes encore écrits en dur dans le moteur des médias : doivent rester
    // identiques au dictionnaire pour être retrouvés.
    ["Ce fichier n'a pas pu être lu\u00a0: réessayez ou choisissez un autre fichier.", "mediaError.invalidFile"],
    ["Aucun fichier reçu\u00a0: choisissez un fichier, puis réessayez.", "mediaError.noFile"],
    ["Envoi interrompu.", "mediaError.interrupted"],
    ["Ce média est en cours de suppression.", "mediaError.beingDeleted"],
    [UPLOAD_IN_PROGRESS, "mediaError.stillUploading"],
    ["Vous avez changé d'espace dans un autre onglet. Rechargez la page.", "error.otherTab"],
    ["Le fichier de ce média est introuvable sur le serveur\u00a0: importez-le de nouveau.", "mediaError.fileMissing"],
    [
      "La vidéo n'a pas pu être convertie\u00a0: le fichier semble abîmé. Importez-la de nouveau ou essayez un autre fichier.",
      "mediaError.videoBroken",
    ],
  ];

  it("chaque message français connu (constantes et textes en dur) → sa traduction anglaise ; français inchangé", () => {
    for (const [french, key] of KNOWN) {
      expect(french, key).toBe(fr[key]);
      expect(localizeMediaMessage("fr", french)).toBe(french);
      expect(localizeMediaMessage("en", french), key).toBe(en[key]);
    }
  });

  it("message stocké avec des espaces autour, ancienne formulation, détail technique, vide : anglais générique, jamais de français", () => {
    for (const stored of [
      ` ${EMPTY_FILE}`,
      `${FORMAT_NOT_SUPPORTED}\n`,
      "Format non pris en charge.",
      "Xibo : HTTP 500 sur /api/library",
      "",
      "La vidéo est trop longue à préparer (plus de 10 minutes) : essayez une vidéo plus courte.",
      "Ce média est encore utilisé : l'écran « Vitrine », la campagne « Été ». Retirez-le d'abord de ces endroits.",
    ]) {
      const text = localizeMediaMessage("en", stored);
      expectEnglish(text);
      expect(Object.values(en)).toContain(text);
    }
  });

  it("messages d'échec des tâches (clientMessageForJob) rendus en anglais dans l'état du média", () => {
    const errors = [
      null,
      "Xibo : HTTP 500",
      MOV_NEEDS_CONVERSION,
      SERVER_PROCESSING_ERROR,
      fr["mediaError.fileMissing"],
      fr["mediaError.videoBroken"],
      "La vidéo est trop longue à préparer (plus de 10 minutes).",
      "Ce média est encore utilisé : la campagne « Noël ».",
      "Xibo indique que ce média est encore utilisé dans une mise en page",
    ];
    for (const type of ["upload_media", "delete_media"] as const) {
      for (const error of errors) {
        const message = clientMessageForJob({ type, error });
        const label =
          type === "upload_media"
            ? stateLabel({ kind: "upload_failed", message, technical: error }, "en")
            : stateLabel({ kind: "delete_failed", message, technical: error, blocked: false }, "en");
        expectEnglish(label);
        expect(label).toMatch(type === "upload_media" ? /^Sending failed: / : /^Deletion failed: /);
      }
    }
  });

  it("états d'un média sans message, en anglais", () => {
    expect(stateLabel({ kind: "uploading" }, "en")).toBe(en["mediaState.uploading"]);
    expect(stateLabel({ kind: "ready" }, "en")).toBe("Ready");
    expect(stateLabel({ kind: "not_sent" }, "en")).toBe(en["mediaState.notSent"]);
    expect(stateLabel({ kind: "deleting" }, "en")).toBe(en["mediaState.deleting"]);
  });
});

// --- Captures et états des écrans -----------------------------------------------------------

describe("QA T16b1 — captures et états des écrans en anglais", () => {
  it("échec de capture : chaque cause connue, inconnue, clés piégeuses (__proto__, toString)", () => {
    expect(clientCaptureFailure(CAPTURE_GAVE_UP_OFFLINE, "en")).toBe(en["capture.failed.offline"]);
    expect(clientCaptureFailure(CAPTURE_TIMEOUT, "en")).toBe(en["capture.failed.timeout"]);
    expect(clientCaptureFailure(CAPTURE_TOO_OLD, "en")).toBe(en["capture.failed.tooOld"]);
    for (const e of [null, undefined, "", "__proto__", "toString", "constructor", "Xibo HTTP 500 /api/displays"]) {
      const text = clientCaptureFailure(e, "en");
      expect(text).toBe(en["capture.failed.generic"]);
      expectEnglish(text);
    }
  });

  it("quatre états d'écran en anglais", () => {
    expect(clientStateLabel("online", "en")).toBe("Online · up to date");
    expect(clientStateLabel("downloading", "en")).toBe("Downloading");
    expect(clientStateLabel("offline", "en")).toBe("Offline");
    expect(clientStateLabel("missing", "en")).toBe("Screen not found");
  });
});

// --- Alertes du commerçant ---------------------------------------------------------------

describe("QA T16b1 — alertes de chaque sorte, deux langues", () => {
  const JOB_TYPES = ["upload_media", "delete_media", "publish", "sync_campaign", "sync_express", "prepare_screen", "", undefined, 42];
  const TYPES = ["screen_offline", "job_failed", "screen_missing", "xibo_unreachable", "reconcile_drift", "inconnu"];
  const NAMES = [
    {},
    { screenName: "Vitrine été", mediaName: "Café « crème »", offlineFor: "3 hr" },
    { screenName: "{duration}", mediaName: "{name}", offlineFor: "2 days" },
    { screenName: "", mediaName: "", offlineFor: null },
  ];

  it("anglais : jamais de français (noms saisis retirés), jamais de mot technique, noms non traduits et non réinterprétés", () => {
    for (const type of TYPES) {
      for (const jobType of JOB_TYPES) {
        for (const names of NAMES) {
          const alert = { type, details: jobType === undefined ? {} : { jobType } } as never;
          const text = clientAlertText(alert, names as never, "en");
          const userContent = [names.screenName, names.mediaName].filter((n): n is string => !!n);
          expectEnglish(text, userContent);
          expect(text.trim().length).toBeGreaterThan(20);
          // Un nom saisi qui ressemble à un paramètre « {duration} » reste tel quel.
          if (names.screenName === "{duration}" && type === "screen_offline") {
            expect(text).toContain("“{duration}”");
            expect(text).toContain("2 days");
          }
        }
      }
    }
  });

  it("anglais : texte exact par sorte", () => {
    const n = { screenName: "Vitrine", mediaName: "Promo été", offlineFor: "2 hr" };
    const t = (type: string, jobType?: string) =>
      clientAlertText({ type, details: jobType ? { jobType } : {} } as never, n, "en");
    expect(t("screen_offline")).toBe("Screen “Vitrine” hasn't responded for 2 hr — check that it's switched on and connected.");
    expect(clientAlertText({ type: "screen_offline", details: {} } as never, {}, "en")).toBe(
      "Screen isn't responding — check that it's switched on and connected.",
    );
    expect(t("job_failed", "upload_media")).toBe(
      "Sending the file “Promo été” to your screens didn't work. You can try again from the media library.",
    );
    expect(t("job_failed", "delete_media")).toBe("Deleting the file “Promo été” didn't work. You can try again from the media library.");
    expect(t("job_failed", "publish")).toBe("Publishing to screen “Vitrine” didn't work. Try again in a few minutes.");
    expect(t("job_failed", "sync_campaign")).toBe(en["alert.campaignFailed"]);
    expect(t("job_failed", "sync_express")).toBe(en["alert.expressFailed"]);
    expect(t("job_failed", "toString")).toBe(en["alert.jobFailed"]);
    expect(t("xibo_unreachable")).toBe(en["alert.unknownProblem"]);
  });

  it("français : texte exact par sorte (comme avant T16b1)", () => {
    const n = { screenName: "Vitrine", mediaName: "Promo été", offlineFor: "2 h" };
    const t = (type: string, jobType?: string) =>
      clientAlertText({ type, details: jobType ? { jobType } : {} } as never, n, "fr");
    expect(t("screen_offline")).toBe("L'écran « Vitrine » ne répond plus depuis 2 h — vérifiez qu'il est allumé et connecté.");
    expect(t("job_failed", "upload_media")).toBe(
      "L'envoi du média « Promo été » vers vos écrans n'a pas abouti. Vous pouvez réessayer depuis la médiathèque.",
    );
    expect(t("job_failed", "delete_media")).toBe(
      "La suppression du média « Promo été » n'a pas abouti. Vous pouvez réessayer depuis la médiathèque.",
    );
    expect(t("job_failed", "publish")).toBe("La publication sur l'écran « Vitrine » n'a pas abouti. Réessayez dans quelques minutes.");
    expect(t("reconcile_drift")).toBe("Un problème a été détecté sur vos écrans. Si cela continue, contactez l'équipe Tevee.");
  });
});

// --- Pluriels et nombres -----------------------------------------------------------------

describe("QA T16b1 — pluriels 0/1/2/1234 dans les deux langues", () => {
  const BASES = (Object.keys(fr) as MessageKey[])
    .filter((k) => k.endsWith(".one"))
    .map((k) => k.slice(0, -4) as PluralBase)
    .filter((b) => /^(count|duration|screens|editor|media)\./.test(b));

  it("chaque base T16b1 : 0 et 1 au singulier en français, 1 seul au singulier en anglais, 1234 formaté", () => {
    expect(BASES.length).toBeGreaterThanOrEqual(8);
    for (const base of BASES) {
      const one = (l: "fr" | "en") => DICTIONARIES[l][`${base}.one` as MessageKey];
      const other = (l: "fr" | "en") => DICTIONARIES[l][`${base}.other` as MessageKey];
      expect(translatePlural("fr", base, 0)).toBe(interpolate(one("fr"), { count: "0" }));
      expect(translatePlural("fr", base, 1)).toBe(interpolate(one("fr"), { count: "1" }));
      expect(translatePlural("fr", base, 2)).toBe(interpolate(other("fr"), { count: "2" }));
      expect(ensp(translatePlural("fr", base, 1234))).toBe(interpolate(other("fr"), { count: "1 234" }));
      expect(translatePlural("en", base, 0)).toBe(interpolate(other("en"), { count: "0" }));
      expect(translatePlural("en", base, 1)).toBe(interpolate(one("en"), { count: "1" }));
      expect(translatePlural("en", base, 2)).toBe(interpolate(other("en"), { count: "2" }));
      expect(translatePlural("en", base, 1234)).toBe(interpolate(other("en"), { count: "1,234" }));
      for (const n of [0, 1, 2, 1234]) expectEnglish(translatePlural("en", base, n));
    }
  });
});

// --- Durées, tailles, dernier contact --------------------------------------------------------

describe("QA T16b1 — durées et tailles en anglais", () => {
  it("formatDuration : bornes", () => {
    const table: [number, string][] = [
      [NaN, "less than a minute"],
      [-1, "less than a minute"],
      [59_999, "less than a minute"],
      [MIN, "1 minute"],
      [2 * MIN, "2 minutes"],
      [59 * MIN + 59_000, "59 minutes"],
      [HOUR, "1 hr"],
      [HOUR + 5 * MIN, "1 hr 5 min"],
      [23 * HOUR + 59 * MIN, "23 hr 59 min"],
      [DAY, "1 day"],
      [2 * DAY - 1, "1 day"],
      [2 * DAY, "2 days"],
      [1234 * DAY, "1,234 days"],
    ];
    for (const [ms, text] of table) expect(formatDuration(ms, "en"), String(ms)).toBe(text);
  });

  it("formatLastContact : jamais, horloge en avance, à l'instant, il y a", () => {
    const now = new Date("2026-10-25T12:00:00Z");
    expect(formatLastContact(null, now, "en")).toBe("never");
    expect(formatLastContact(new Date(NaN), now, "en")).toBe("never");
    expect(formatLastContact(new Date(now.getTime() + 10 * MIN), now, "en")).toBe("unknown time");
    expect(formatLastContact(new Date(now.getTime() + 4 * MIN), now, "en")).toBe("just now");
    expect(formatLastContact(new Date(now.getTime() - 3 * MIN), now, "en")).toBe("3 minutes ago");
    expect(formatLastContact(new Date(now.getTime() - 26 * HOUR), now, "en")).toBe("1 day ago");
  });

  it("formatSize : très petit, juste sous 1 Mo, Mo à une décimale", () => {
    expect(formatSize(0, "en")).toBe("1 KB");
    expect(formatSize(1_048_575, "en")).toBe("1,024 KB");
    expect(formatSize(1_048_576, "en")).toBe("1 MB");
    expect(formatSize(2_500_000, "en")).toBe("2.4 MB");
    expect(formatSize(300 * 1_048_576, "en")).toBe("300 MB");
    expect(formatSize(2_500_000, "fr")).toBe("2,4 Mo");
  });

  // Écart mineur avec « français exactement comme avant » : les nombres de 4
  // chiffres reçoivent désormais un séparateur de milliers (espace fine). Avant
  // T16b1 : « 1023 Ko » et « 1500 jours ». Attendu par le critère : inchangé.
  // Sans conséquence pratique (tailles entre 1000 et 1023 Ko, écran hors ligne
  // depuis plus de 2 ans) ; signalé, non bloquant.
  it("français inchangé pour les nombres à 4 chiffres (« 1023 Ko », « 1500 jours »)", () => {
    expect(formatSize(1_048_000, "fr")).toBe("1023 Ko");
    expect(formatDuration(1500 * DAY, "fr")).toBe("1500 jours");
  });
});

// --- Dates autour des changements d'heure, en anglais, heure de Paris ------------------------

describe("QA T16b1 — dates en anglais autour des changements d'heure (heure de Paris)", () => {
  it("capture : 02:30 répétée le 25 octobre, minuit de Paris (hier / aujourd'hui)", () => {
    const now = new Date("2026-10-25T12:00:00Z");
    expect(ensp(formatCaptureTime(new Date("2026-10-25T00:30:00Z"), now, "en"))).toBe("2:30 AM");
    expect(ensp(formatCaptureTime(new Date("2026-10-25T01:30:00Z"), now, "en"))).toBe("2:30 AM");
    // 00:00 à Paris le 25 (22:00 UTC le 24) : aujourd'hui ; 23:59 à Paris le 24 : hier.
    expect(ensp(formatCaptureTime(new Date("2026-10-24T22:00:00Z"), now, "en"))).toBe("12:00 AM");
    expect(ensp(formatCaptureTime(new Date("2026-10-24T21:59:00Z"), now, "en"))).toBe("yesterday at 11:59 PM");
    expect(ensp(formatCaptureTime(new Date("2026-10-23T21:59:00Z"), now, "en"))).toBe("Oct 23 at 11:59 PM");
    expect(ensp(formatCaptureTime(new Date("2026-10-22T22:30:00Z"), now, "en"))).toBe("Oct 23 at 12:30 AM");
  });

  it("capture : saut de 02:00 à 03:00 le 29 mars", () => {
    const now = new Date("2026-03-29T12:00:00Z");
    expect(ensp(formatCaptureTime(new Date("2026-03-29T00:59:00Z"), now, "en"))).toBe("1:59 AM");
    expect(ensp(formatCaptureTime(new Date("2026-03-29T01:00:00Z"), now, "en"))).toBe("3:00 AM");
    expect(ensp(formatCaptureTime(new Date("2026-03-28T22:59:00Z"), now, "en"))).toBe("yesterday at 11:59 PM");
  });

  it("période : heure répétée d'octobre précisée « summer / winter time », en anglais", () => {
    const summer = new Date("2026-10-25T00:30:00Z");
    const winter = new Date("2026-10-25T01:30:00Z");
    expect(ensp(formatPeriodDate(summer, "en"))).toBe("Oct 25, 2026, 2:30 AM (summer time)");
    expect(ensp(formatPeriodDate(winter, "en"))).toBe("Oct 25, 2026, 2:30 AM (winter time)");
    expect(ensp(formatPeriod(summer, winter, "en"))).toBe(
      "From Oct 25, 2026, 2:30 AM (summer time) to Oct 25, 2026, 2:30 AM (winter time)",
    );
    expect(ensp(formatPeriod(null, new Date("2026-03-29T01:00:00Z"), "en"))).toBe("Until Mar 29, 2026, 3:00 AM");
    expect(formatPeriod(null, null, "en")).toBe("All the time");
    // Français inchangé.
    expect(formatPeriod(summer, winter, "fr")).toBe("Du 25/10/2026 02:30 (heure d'été) au 25/10/2026 02:30 (heure d'hiver)");
  });

  it("saisie : heure qui n'existe pas (29 mars 02:30), date impossible, trop tôt, trop tard, vide, illisible — en anglais", () => {
    const skipped = parseParisInput("2026-03-29T02:30", "début", "en");
    expect(skipped.ok).toBe(false);
    if (!skipped.ok) {
      expect(skipped.message).toContain("03/29/2026");
      expect(skipped.message).toMatch(/start\.$/);
      expectEnglish(skipped.message);
    }
    for (const [raw, label] of [
      ["2026-02-30T10:00", "fin"],
      ["1999-12-31T23:00", "début"],
      ["2038-01-01T00:00", "fin"],
      ["31/12/2026 10:00", "début"],
      ["2026-10-25T25:00", "fin"],
    ] as const) {
      const r = parseParisInput(raw, label, "en");
      expect(r.ok, raw).toBe(false);
      if (!r.ok) expectEnglish(r.message);
    }
    expect(parseParisInput("   ", "fin", "en")).toEqual({ ok: true, date: null });
    // Heure répétée d'octobre : la première (heure d'été), même instant dans les deux langues.
    expect(parseParisInput("2026-10-25T02:30", "début", "en")).toEqual({ ok: true, date: new Date("2026-10-25T00:30:00Z") });
    expect(parseParisInput("2026-10-25T02:30", "début", "fr")).toEqual(parseParisInput("2026-10-25T02:30", "début", "en"));
  });

  it("date d'ajout d'un média : jour de Paris (minuit passé à Paris, pas encore en UTC)", () => {
    expect(formatAddedOn(new Date("2026-10-25T23:30:00Z"), "en")).toBe("Oct 26, 2026");
    expect(formatAddedOn(new Date("2026-03-28T23:30:00Z"), "en")).toBe("Mar 29, 2026");
  });
});

// --- Dictionnaire : aucun mot technique côté commerçant ------------------------------------

describe("QA T16b1 — dictionnaire anglais des pages du commerçant", () => {
  it("aucune valeur ne nomme Xibo, une route, un code HTTP ; aucune n'est restée en français", () => {
    const prefixes = [
      "count.", "restaurantFilter.", "screenState.", "duration.", "lastContact.", "captureTime.", "capture.", "screens.",
      "editScreen.", "step.", "publishStep.", "publication.", "period.", "editor.", "drop.", "media.", "mediaState.",
      "mediaActions.", "import.", "mediaError.", "alerts.", "alert.",
    ];
    const keys = (Object.keys(en) as MessageKey[]).filter((k) => prefixes.some((p) => k.startsWith(p)));
    expect(keys.length).toBeGreaterThan(200);
    for (const key of keys) {
      expect(en[key], key).not.toMatch(TECH);
      expect(en[key], key).not.toMatch(FRENCH);
    }
  });
});
