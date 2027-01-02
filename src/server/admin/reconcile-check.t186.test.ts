// T186 : revérification en échec (page admin « Écarts avec Xibo »). Le début
// « Vérification impossible : » d'une raison est retiré tant qu'il est
// présent, à la casse près et quels que soient les blancs avant et après « : »
// (données anciennes ou saisies à la main : le worker n'écrit aucune de ces
// formes). Début seul → message générique (règle T138). Sans « : » après ces
// mots : raison citée telle quelle. Anglais : message générique, inchangé.
// Textes attendus écrits en dur (jamais relus dans les dictionnaires).
import { describe, expect, it } from "vitest";
import { withoutTextPrefix } from "@/i18n";
import { RECONCILE_XIBO_FAILED, reconcileCheckView } from "./reconcile-check";

const NB = "\u00a0";
const NNB = "\u202f";
const ZW = "\u200b";
const HEAD = `Vérification impossible${NB}: `;
const GENERIC_FR = `Vérification impossible pour le moment${NB}: réessayez dans quelques minutes.`;
const GENERIC_EN = "Check failed: try again in a few minutes.";
const XIBO_FR = `Vérification impossible${NB}: Xibo n'a pas répondu, réessayez dans quelques minutes.`;
const XIBO_EN = "Check failed: Xibo didn't respond, try again in a few minutes.";

// Dimanche 29 mars 2026 (passage à l'heure d'été à Paris) : la date n'entre pas en jeu.
const AT = new Date("2026-03-29T00:30:00Z");
const NOW = new Date("2026-03-29T01:30:00Z");

function failed(error: string | null) {
  return { id: "tache-t186", status: "failed" as const, payload: {}, error, finishedAt: AT, updatedAt: AT };
}
const fr = (error: string | null) => reconcileCheckView(failed(error), NOW, "fr", { showCampaigns: true }).text;
const en = (error: string | null) => reconcileCheckView(failed(error), NOW, "en", { showCampaigns: true }).text;

/** Blancs avant « : » (y compris aucun). */
const BEFORE = [" ", NB, NNB, "  ", "\t", "\n", ZW, ""];
/** Un blanc après « : » (y compris aucun) : il fait partie du début. */
const AFTER_ONE = [" ", NB, NNB, "\t", "\n", ZW, ""];
/** Toutes les écritures du début, avec un blanc (ou aucun) après « : ». */
const PREFIXES = BEFORE.flatMap((before) => AFTER_ONE.map((after) => `Vérification impossible${before}:${after}`));
const CASES = ["vérification impossible", "VÉRIFICATION IMPOSSIBLE", "Vérification Impossible", "vÉrIfIcAtIoN iMpOsSiBlE"];

/** Partie citée après le début du gabarit (texte entier si le gabarit n'est pas là). */
const cited = (text: string) => (text.startsWith(HEAD) ? text.slice(HEAD.length) : text);
const STARTS_WITH_PREFIX = /^[\s\u200b]*vérification[\s\u200b]+impossible[\s\u200b]*:/iu;

describe("début répété : retiré tant qu'il est présent", () => {
  it("deux fois, trois fois (même écriture) : raison citée une fois, sans le début", () => {
    for (const p of PREFIXES) {
      expect(fr(`${p}${p}délai dépassé`), JSON.stringify(p)).toBe(`${HEAD}délai dépassé`);
      expect(fr(`${p}${p}${p}délai dépassé`), JSON.stringify(p)).toBe(`${HEAD}délai dépassé`);
    }
  });

  it("répétitions d'écritures différentes, séparées par des blancs", () => {
    const error = `Vérification impossible :  vérification impossible${NNB}:\nVÉRIFICATION IMPOSSIBLE:${ZW}écran absent.`;
    expect(fr(error)).toBe(`${HEAD}écran absent.`);
    expect(fr(`Vérification impossible : Vérification impossible${NB}: Vérification impossible${NNB}: X`)).toBe(`${HEAD}X`);
  });

  it("le cas signalé par T138 : « Vérification impossible : Vérification impossible : X »", () => {
    expect(fr("Vérification impossible : Vérification impossible : X")).toBe(`${HEAD}X`);
  });
});

describe("chaque écriture voisine du début : reconnue et retirée", () => {
  it("chaque blanc avant « : » (ou aucun) × un blanc après (ou aucun) : le reste tel qu'écrit", () => {
    for (const p of PREFIXES) {
      expect(fr(`${p}délai dépassé`), JSON.stringify(p)).toBe(`${HEAD}délai dépassé`);
      expect(en(`${p}délai dépassé`), JSON.stringify(p)).toBe(GENERIC_EN);
    }
  });

  it("à la casse près", () => {
    for (const words of CASES) {
      for (const before of BEFORE) {
        expect(fr(`${words}${before}: délai dépassé`), JSON.stringify(words + before)).toBe(`${HEAD}délai dépassé`);
      }
    }
  });

  it("blancs entre les deux mots (insécable, double espace, saut de ligne)", () => {
    for (const gap of [NB, NNB, "  ", "\n", "\t"]) {
      expect(fr(`Vérification${gap}impossible : délai dépassé`), JSON.stringify(gap)).toBe(`${HEAD}délai dépassé`);
    }
  });

  it("plusieurs blancs après « : » : un seul fait partie du début, les autres restent dans la raison", () => {
    expect(fr("Vérification impossible :  délai dépassé")).toBe(`${HEAD} délai dépassé`);
    expect(fr(`Vérification impossible${NB}:\n\tdélai dépassé`)).toBe(`${HEAD}\tdélai dépassé`);
  });

  it("le reste n'est jamais réécrit (insécables, signes, caractères spéciaux du remplacement)", () => {
    for (const rest of [`lecture${NB}: en échec${NNB}!`, "coût $& élevé", "groupe $1 absent", "{reason}", "<b>x</b>"]) {
      expect(fr(`vérification impossible:${rest}`), rest).toBe(`${HEAD}${rest}`);
    }
  });
});

describe("début seul, sous chaque forme : message générique (règle T138)", () => {
  it("chaque écriture, avec ou sans blancs à la fin, en français et en anglais", () => {
    const tails = ["", " ", "  ", "\n", `${NB}${NNB}`, ZW, `${ZW} ${ZW}`];
    for (const p of [...PREFIXES, ...CASES.map((words) => `${words} :`)]) {
      for (const tail of tails) {
        const error = `${p}${tail}`;
        expect(reconcileCheckView(failed(error), NOW, "fr", { showCampaigns: true }), JSON.stringify(error)).toEqual({
          jobId: "tache-t186",
          active: false,
          state: "failed",
          text: GENERIC_FR,
        });
        expect(en(error), JSON.stringify(error)).toBe(GENERIC_EN);
      }
    }
  });

  it("début répété deux et trois fois, sans rien après : message générique", () => {
    for (const p of PREFIXES) {
      expect(fr(`${p}${p}`), JSON.stringify(p)).toBe(GENERIC_FR);
      expect(fr(`${p} ${p} ${p}`), JSON.stringify(p)).toBe(GENERIC_FR);
    }
    expect(fr(`Vérification impossible :\nvérification impossible${NNB}:${ZW}`)).toBe(GENERIC_FR);
  });
});

describe("cas inchangés", () => {
  it("« Vérification impossible » sans « : » après : raison citée telle quelle, rien retiré", () => {
    for (const error of [
      "Vérification impossible pour l'écran X",
      "Vérification impossible",
      `vérification impossible${NB}pour l'écran X : délai dépassé`,
      "Vérification impossible ; délai dépassé",
    ]) {
      expect(fr(error), JSON.stringify(error)).toBe(`${HEAD}${error}`);
      expect(en(error), JSON.stringify(error)).toBe(GENERIC_EN);
    }
  });

  it("raison normale : citée telle quelle après le début ; le début plus loin dans la raison n'est pas retiré", () => {
    expect(fr("écran absent.")).toBe(`${HEAD}écran absent.`);
    expect(fr("Écran 4 : Vérification impossible : délai")).toBe(`${HEAD}Écran 4 : Vérification impossible : délai`);
    expect(fr(":")).toBe(`${HEAD}:`);
    expect(en("écran absent.")).toBe(GENERIC_EN);
  });

  it("« Xibo n'a pas répondu » et raison absente : son message, dans chaque langue", () => {
    for (const error of [RECONCILE_XIBO_FAILED, RECONCILE_XIBO_FAILED.replace(NB, " "), null, "", "  "]) {
      expect(fr(error), JSON.stringify(error)).toBe(XIBO_FR);
      expect(en(error), JSON.stringify(error)).toBe(XIBO_EN);
    }
  });

  it("anglais : toujours le message générique, quelle que soit la raison", () => {
    for (const error of ["Vérification impossible : Vérification impossible : X", "VÉRIFICATION IMPOSSIBLE:X", "x"]) {
      expect(en(error), JSON.stringify(error)).toBe(GENERIC_EN);
    }
  });

  it("`withoutTextPrefix` ne change pas : un seul début retiré, écriture exacte seulement", () => {
    expect(withoutTextPrefix("Vérification impossible : Vérification impossible : X", "Vérification impossible : ")).toBe(
      "Vérification impossible : X",
    );
    expect(withoutTextPrefix("vérification impossible : X", "Vérification impossible : ")).toBe("vérification impossible : X");
  });
});

describe("aucune raison affichée ne commence par « Vérification impossible : »", () => {
  it("sur toutes les formes ci-dessus, répétées ou non, avec ou sans reste", () => {
    const errors = [
      ...PREFIXES.flatMap((p) => [p, `${p}${p}`, `${p}${p}${p}`, `${p}X`, `${p}${p}X`, `${p}  ${p}  X`]),
      ...CASES.flatMap((words) => [`${words}:`, `${words} : ${words} : X`]),
    ];
    for (const error of errors) {
      const text = fr(error);
      expect(text.startsWith(HEAD) || text === GENERIC_FR, JSON.stringify(error)).toBe(true);
      expect(cited(text), JSON.stringify(error)).not.toMatch(STARTS_WITH_PREFIX);
    }
  });
});
