// QA T138 — cas limites de la raison d'une revérification en échec (page admin
// « Écarts avec Xibo »), fonction pure `reconcileCheckView`, cas `failed`.
//
// Voulu (brief T138) : une raison réduite au début « Vérification impossible : »
// (espace ordinaire, insécable ou fine insécable avant « : », avec ou sans
// blancs après) → message générique `admin.check.failedGeneric` en français et
// en anglais ; une raison avec du texte après le début → début retiré, raison
// citée une fois ; raison absente / blancs seuls / « Xibo n'a pas répondu » :
// inchangé ; anglais : jamais la raison française.
//
// Section « constats » : comportements discutables relevés par la QA (début en
// double, écritures voisines du début) — décrits tels qu'ils sont aujourd'hui,
// PAS figés comme voulus : `it.fails` n'est pas utilisé, ces tests vérifient
// seulement qu'aucun texte n'est perdu ni traduit et que la raison reste citée.
// Textes attendus écrits en dur (jamais relus dans les dictionnaires).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { RECONCILE_XIBO_FAILED, reconcileCheckView } from "./reconcile-check";

const NB = "\u00a0";
const NNB = "\u202f";
const GENERIC_FR = `Vérification impossible pour le moment${NB}: réessayez dans quelques minutes.`;
const GENERIC_EN = "Check failed: try again in a few minutes.";
const XIBO_FR = `Vérification impossible${NB}: Xibo n'a pas répondu, réessayez dans quelques minutes.`;
const XIBO_EN = "Check failed: Xibo didn't respond, try again in a few minutes.";
const HEAD = `Vérification impossible${NB}: `;

// Dimanche 25 octobre 2026, 02:30 à Paris (heure répétée : passage à l'heure d'hiver).
const NOW = new Date("2026-10-25T01:30:00Z");

function failed(error: string | null, finishedAt = new Date("2026-10-25T00:30:00Z")) {
  return { id: "tache-qa", status: "failed" as const, payload: {}, error, finishedAt, updatedAt: finishedAt };
}
const fr = (error: string | null) => reconcileCheckView(failed(error), NOW, "fr", { showCampaigns: true });
const en = (error: string | null) => reconcileCheckView(failed(error), NOW, "en", { showCampaigns: true });
const count = (text: string, part: string) => text.split(part).length - 1;

describe("QA T138 — début seul : message générique", () => {
  const SPACES_BEFORE = [" ", NB, NNB];
  const AFTER = ["", " ", "   ", "\t", "\n", "\r\n", ` \t\n `, NB, NNB, `${NB}${NNB} `];

  it("chaque espace avant « : » × chaque suite de blancs après (tabulation, saut de ligne, insécables)", () => {
    for (const before of SPACES_BEFORE) {
      for (const after of AFTER) {
        for (const lead of ["", "  ", "\n", "\t"]) {
          const error = `${lead}Vérification impossible${before}:${after}`;
          expect(fr(error), JSON.stringify(error)).toEqual({ jobId: "tache-qa", active: false, state: "failed", text: GENERIC_FR });
          expect(en(error), JSON.stringify(error)).toEqual({ jobId: "tache-qa", active: false, state: "failed", text: GENERIC_EN });
        }
      }
    }
  });

  it("le texte affiché ne contient « Vérification impossible » qu'une fois et n'est jamais « … : Vérification impossible : »", () => {
    for (const error of ["Vérification impossible :", `Vérification impossible${NB}:`, `Vérification impossible${NNB}: `, "Vérification impossible :\n\t"]) {
      const { text } = fr(error);
      expect(count(text, "Vérification impossible"), JSON.stringify(error)).toBe(1);
      expect(text).not.toMatch(/Vérification impossible[ \u00a0\u202f]: Vérification impossible/);
      expect(text.endsWith(": ")).toBe(false);
      expect(text.endsWith(":")).toBe(false);
    }
  });

  it("le message générique vient du dictionnaire existant, rien d'autre (aucune clé ajoutée)", () => {
    expect(adminFr["admin.check.failedGeneric"]).toBe(GENERIC_FR);
    expect(adminEn["admin.check.failedGeneric"]).toBe(GENERIC_EN);
    const keys = Object.keys(adminFr).filter((k) => k.startsWith("admin.check.failed"));
    expect(keys.sort()).toEqual(["admin.check.failed", "admin.check.failedGeneric"]);
    expect(Object.keys(adminEn).filter((k) => k.startsWith("admin.check.failed")).sort()).toEqual(keys.sort());
  });

  it("tâche sans date de fin : même message (la date n'entre pas en jeu)", () => {
    const job = { ...failed("Vérification impossible :"), finishedAt: null };
    expect(reconcileCheckView(job, NOW, "fr", { showCampaigns: true }).text).toBe(GENERIC_FR);
    // Minuit pile à Paris (31 décembre → 1er janvier).
    expect(reconcileCheckView(failed("Vérification impossible :", new Date("2026-12-31T23:00:00Z")), new Date("2026-12-31T23:00:00Z"), "fr", { showCampaigns: true }).text).toBe(GENERIC_FR);
  });

  it("« showCampaigns: false » (écran réattribué) ne change rien au cas `failed`", () => {
    const view = reconcileCheckView(failed(`Vérification impossible${NB}:`), NOW, "fr", { showCampaigns: false });
    expect(view.text).toBe(GENERIC_FR);
  });
});

describe("QA T138 — raison avec du texte après le début : début retiré, raison citée une fois", () => {
  it("chaque espace avant « : », une ou plusieurs espaces après", () => {
    for (const before of [" ", NB, NNB]) {
      for (const after of [" ", NB, NNB]) {
        const error = `Vérification impossible${before}:${after}délai dépassé`;
        expect(fr(error).text, JSON.stringify(error)).toBe(`${HEAD}délai dépassé`);
        expect(en(error).text).toBe(GENERIC_EN);
      }
    }
    // Deux espaces après « : » : la seconde reste (rognée seulement au bord du texte entier, jamais au milieu).
    expect(fr("Vérification impossible :  délai dépassé").text).toBe(`${HEAD} délai dépassé`);
  });

  it("blancs autour de toute la raison rognés, texte gardé tel quel", () => {
    expect(fr("  Vérification impossible : délai dépassé \n").text).toBe(`${HEAD}délai dépassé`);
  });

  it("raison très longue (20 000 caractères) : citée entière, une fois, sans le début", () => {
    const long = "écran injoignable ".repeat(1200).trim();
    const { text } = fr(`Vérification impossible : ${long}`);
    expect(text).toBe(`${HEAD}${long}`);
    expect(count(text, "Vérification impossible")).toBe(1);
    expect(en(`Vérification impossible : ${long}`).text).toBe(GENERIC_EN);
  });

  it("caractères spéciaux du remplacement ($&, $1, {reason}) jamais réinterprétés", () => {
    for (const rest of ["coût $& élevé", "groupe $1 absent", "{reason}", "$$", "<b>x</b>"]) {
      expect(fr(`Vérification impossible : ${rest}`).text, rest).toBe(`${HEAD}${rest}`);
    }
  });

  it("une raison qui contient le début plus loin (pas au début) est citée entière", () => {
    expect(fr("Écran 4 : Vérification impossible :").text).toBe(`${HEAD}Écran 4 : Vérification impossible :`);
  });
});

describe("QA T138 — cas inchangés", () => {
  it("raison absente, vide ou faite de blancs (y compris tabulation, saut de ligne, insécables) : « Xibo n'a pas répondu »", () => {
    for (const error of [null, "", " ", "\t", "\n", `${NB}${NNB}`, " \r\n "]) {
      expect(fr(error).text, JSON.stringify(error)).toBe(XIBO_FR);
      expect(en(error).text, JSON.stringify(error)).toBe(XIBO_EN);
    }
  });

  it("« Xibo n'a pas répondu » sous les trois écritures, entouré de blancs : son texte", () => {
    expect(RECONCILE_XIBO_FAILED).toBe(XIBO_FR);
    for (const space of [" ", NB, NNB]) {
      const error = `  ${XIBO_FR.replace(NB, space)}\n`;
      expect(fr(error).text, JSON.stringify(error)).toBe(XIBO_FR);
      expect(en(error).text).toBe(XIBO_EN);
    }
  });

  it("raison sans le début : citée après le début ; anglais : générique", () => {
    expect(fr("délai dépassé").text).toBe(`${HEAD}délai dépassé`);
    expect(en("délai dépassé").text).toBe(GENERIC_EN);
    // Un simple « : » n'est pas le début.
    expect(fr(":").text).toBe(`${HEAD}:`);
  });

  it("anglais : jamais la raison française ni le début français, quelle que soit la raison", () => {
    for (const error of ["Vérification impossible :", "Vérification impossible : délai dépassé", "Vérification impossible", "vérification impossible :", "x"]) {
      expect(en(error).text, JSON.stringify(error)).toBe(GENERIC_EN);
    }
  });

  it("états non `failed` : jamais le message générique d'échec, même avec une raison réduite au début", () => {
    for (const status of ["pending", "running", "waiting", "succeeded"] as const) {
      const view = reconcileCheckView({ ...failed("Vérification impossible :"), status }, NOW, "fr", { showCampaigns: true });
      expect(view.state, status).not.toBe("failed");
      expect(view.text).not.toBe(GENERIC_FR);
    }
  });
});

describe("QA T138 — constats (comportements discutables, signalés, non figés comme voulus)", () => {
  // Chacun : la raison n'est jamais perdue ni traduite en français, toujours citée après le début.
  // L'affichage obtenu aujourd'hui est noté en commentaire (voir le rapport QA).
  it("début en double « Vérification impossible : Vérification impossible : » : un seul début retiré", () => {
    const { text } = fr("Vérification impossible : Vérification impossible :");
    // Aujourd'hui : « Vérification impossible : Vérification impossible : » (le début apparaît deux fois).
    expect(text.startsWith(HEAD)).toBe(true);
    expect(text).not.toBe(GENERIC_FR);
  });

  it("« Vérification impossible » sans « : », casse différente, double espace avant « : » : pas reconnus comme le début", () => {
    for (const error of ["Vérification impossible", "vérification impossible :", "VÉRIFICATION IMPOSSIBLE :", "Vérification impossible  :", "Vérification impossible :\u200b"]) {
      const { text } = fr(error);
      // Aujourd'hui : « Vérification impossible : <raison telle quelle> » (le début apparaît deux fois).
      expect(text, JSON.stringify(error)).toBe(`${HEAD}${error}`);
    }
  });

  it("début suivi d'une tabulation ou d'un saut de ligne puis de texte : début non retiré", () => {
    for (const error of ["Vérification impossible :\tdélai dépassé", "Vérification impossible :\ndélai dépassé", "Vérification impossible :délai dépassé"]) {
      // Aujourd'hui : « Vérification impossible : Vérification impossible :<blanc>délai dépassé ».
      expect(fr(error).text, JSON.stringify(error)).toBe(`${HEAD}${error}`);
    }
  });
});

describe("QA T138 — une seule source pour le début, pas de jargon ajouté", () => {
  const source = readFileSync(path.join(__dirname, "reconcile-check.ts"), "utf8");

  it("le début « Vérification impossible » n'est écrit en dur nulle part dans le code (hors commentaires)", () => {
    const code = source
      .split("\n")
      .filter((line) => !/^\s*(\/\/|\*|\/\*\*)/.test(line))
      .join("\n");
    expect(code).not.toMatch(/Vérification impossible/);
    expect(code).not.toMatch(/\b[45]\d\d\b/);
  });
});
