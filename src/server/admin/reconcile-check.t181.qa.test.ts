// QA T181 — les trois attentes de `src/worker/reconcile-job.t103.qa.test.ts`
// sur la phrase « vérification partielle » donnent maintenant la forme exacte
// du moment (« à HH:MM », « hier à HH:MM » ; « at h:MM AM/PM », « yesterday
// at … ») au lieu de `.+`. Ce fichier applique les MÊMES expressions (vérifié
// mot pour mot contre le fichier T103) au vrai texte de `reconcileCheckView`
// à heures fixes : 00:05, 12:30, 23:59 à Paris, veille, nuits des changements
// d'heure (fin mars, fin octobre), français et anglais ; et des textes faux
// qui doivent être refusés.
//
// Horloge : tout est figé (`finishedAt` et `now` explicites, fonction pure),
// rien ne dépend de la vraie date (règle T38 : vert avec TEST_AVANCE_JOURS).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { reconcileCheckView } from "./reconcile-check";

// Mêmes expressions que T103 (copie vérifiée par le premier test ci-dessous).
const FR_PARTIAL_CLEAN =
  /^Revérifié (?:hier )?à (?:[01]\d|2[0-3]):[0-5]\d\u00a0: vérification partielle, une partie de l'écran n'a pas pu être comparée \(dernière publication ou mise à jour d'une campagne en échec, ou élément manquant\)\. Aucun écart sur la partie comparée\.$/;
const EN_PARTIAL_CLEAN =
  /^Checked again (?:yesterday )?at (?:1[0-2]|[1-9]):[0-5]\d\u00a0[AP]M: partial check, part of the screen couldn't be compared \(last publish or campaign update failed, or an item is missing\)\. No differences on the compared part\.$/;

const FR_REST =
  "\u00a0: vérification partielle, une partie de l'écran n'a pas pu être comparée (dernière publication ou mise à jour d'une campagne en échec, ou élément manquant). Aucun écart sur la partie comparée.";
const EN_REST =
  ": partial check, part of the screen couldn't be compared (last publish or campaign update failed, or an item is missing). No differences on the compared part.";

const MINUTE = 60_000;

function text(finishedAt: Date, now: Date, locale: "fr" | "en"): string {
  const job = {
    id: "00000000-0000-4000-8000-000000000181",
    status: "succeeded" as const,
    payload: { screenId: "00000000-0000-4000-8000-000000000001", result: { outcome: "checked", drifts: 0, partial: true } },
    error: null,
    finishedAt,
    updatedAt: finishedAt,
  };
  const view = reconcileCheckView(job, now, locale, { showCampaigns: true });
  expect(view.state).toBe("partial");
  return view.text;
}

describe("T181 : expressions identiques à celles du test T103", () => {
  it("les trois attentes T103 sont exactement ces deux expressions (2 en français, 1 en anglais), sans `.+`", () => {
    const source = readFileSync(path.join(__dirname, "../../worker/reconcile-job.t103.qa.test.ts"), "utf8");
    const literals = [...source.matchAll(/toMatch\(\/(\^(?:Revérifié|Checked again) .*?\$)\/\)/g)].map((m) => m[1]);
    expect(literals).toEqual([FR_PARTIAL_CLEAN.source, FR_PARTIAL_CLEAN.source, EN_PARTIAL_CLEAN.source]);
    for (const literal of literals) expect(literal).not.toContain(".+");
    // Aucune autre attente relâchée sur cette phrase dans le fichier T103.
    expect(source).not.toMatch(/(?:Revérifié|Checked again) \.\+/);
  });
});

// Heures de Paris -> instants UTC (calculés à la main, commentés).
const CASES: { label: string; finishedAt: string; now: string; fr: string; en: string }[] = [
  // Hiver (UTC+1).
  { label: "00:05 (hiver)", finishedAt: "2026-12-30T23:05:00Z", now: "2026-12-30T23:10:00Z", fr: "à 00:05", en: "at 12:05\u00a0AM" },
  { label: "00:00 pile", finishedAt: "2026-12-30T23:00:00Z", now: "2026-12-30T23:00:30Z", fr: "à 00:00", en: "at 12:00\u00a0AM" },
  { label: "09:05 (heure à un chiffre en anglais)", finishedAt: "2026-12-30T08:05:00Z", now: "2026-12-30T08:10:00Z", fr: "à 09:05", en: "at 9:05\u00a0AM" },
  { label: "12:30 (midi et demi)", finishedAt: "2026-12-30T11:30:00Z", now: "2026-12-30T11:35:00Z", fr: "à 12:30", en: "at 12:30\u00a0PM" },
  { label: "23:59 le jour même", finishedAt: "2026-12-30T22:59:00Z", now: "2026-12-30T22:59:30Z", fr: "à 23:59", en: "at 11:59\u00a0PM" },
  // Veille : minuit passé entre la fin de la tâche et la lecture.
  { label: "veille 23:59, lu à 00:01", finishedAt: "2026-12-30T22:59:00Z", now: "2026-12-30T23:01:00Z", fr: "hier à 23:59", en: "yesterday at 11:59\u00a0PM" },
  { label: "veille 23:57, lu 5 min plus tard (00:02)", finishedAt: "2026-12-30T22:57:00Z", now: "2026-12-30T23:02:00Z", fr: "hier à 23:57", en: "yesterday at 11:57\u00a0PM" },
  // Été (UTC+2).
  { label: "00:05 (été)", finishedAt: "2026-07-14T22:05:00Z", now: "2026-07-14T22:10:00Z", fr: "à 00:05", en: "at 12:05\u00a0AM" },
  { label: "veille 23:59 (été)", finishedAt: "2026-07-14T21:59:00Z", now: "2026-07-14T22:01:00Z", fr: "hier à 23:59", en: "yesterday at 11:59\u00a0PM" },
  // Dimanche 29 mars 2026 : 02:00 CET -> 03:00 CEST (01:00 UTC).
  { label: "29 mars, 01:59 juste avant le saut", finishedAt: "2026-03-29T00:59:00Z", now: "2026-03-29T01:00:00Z", fr: "à 01:59", en: "at 1:59\u00a0AM" },
  { label: "29 mars, 03:00 juste après le saut", finishedAt: "2026-03-29T01:00:00Z", now: "2026-03-29T01:05:00Z", fr: "à 03:00", en: "at 3:00\u00a0AM" },
  { label: "29 mars, 01:58 lu à 03:03 (5 min réelles)", finishedAt: "2026-03-29T00:58:00Z", now: "2026-03-29T01:03:00Z", fr: "à 01:58", en: "at 1:58\u00a0AM" },
  { label: "nuit du 28 au 29 mars, veille 23:59 (hiver)", finishedAt: "2026-03-28T22:59:00Z", now: "2026-03-28T23:01:00Z", fr: "hier à 23:59", en: "yesterday at 11:59\u00a0PM" },
  { label: "nuit du 29 au 30 mars, veille 23:59 (été)", finishedAt: "2026-03-29T21:59:00Z", now: "2026-03-29T22:01:00Z", fr: "hier à 23:59", en: "yesterday at 11:59\u00a0PM" },
  // Dimanche 25 octobre 2026 : 03:00 CEST -> 02:00 CET (01:00 UTC), 02:30 existe deux fois.
  { label: "25 oct., première 02:30 (été)", finishedAt: "2026-10-25T00:30:00Z", now: "2026-10-25T00:35:00Z", fr: "à 02:30", en: "at 2:30\u00a0AM" },
  { label: "25 oct., seconde 02:30 (hiver)", finishedAt: "2026-10-25T01:30:00Z", now: "2026-10-25T01:35:00Z", fr: "à 02:30", en: "at 2:30\u00a0AM" },
  { label: "25 oct., 02:58 (été) lu à 02:03 (hiver)", finishedAt: "2026-10-25T00:58:00Z", now: "2026-10-25T01:03:00Z", fr: "à 02:58", en: "at 2:58\u00a0AM" },
  { label: "nuit du 24 au 25 oct., veille 23:59 (été)", finishedAt: "2026-10-24T21:59:00Z", now: "2026-10-24T22:01:00Z", fr: "hier à 23:59", en: "yesterday at 11:59\u00a0PM" },
  { label: "nuit du 25 au 26 oct., veille 23:59 (hiver)", finishedAt: "2026-10-25T22:59:00Z", now: "2026-10-25T23:01:00Z", fr: "hier à 23:59", en: "yesterday at 11:59\u00a0PM" },
  { label: "25 oct., 12:30 (hiver)", finishedAt: "2026-10-25T11:30:00Z", now: "2026-10-25T11:35:00Z", fr: "à 12:30", en: "at 12:30\u00a0PM" },
];

describe("T181 : vrai texte produit à heures fixes, accepté par les expressions T103", () => {
  for (const c of CASES) {
    it(`${c.label} : « ${c.fr} » / « ${c.en.replace("\u00a0", " ")} »`, () => {
      const finishedAt = new Date(c.finishedAt);
      const now = new Date(c.now);
      const fr = text(finishedAt, now, "fr");
      const en = text(finishedAt, now, "en");
      // Texte exact (le moment est le bon, pas seulement de la bonne forme).
      expect(fr).toBe(`Revérifié ${c.fr}${FR_REST}`);
      expect(en).toBe(`Checked again ${c.en}${EN_REST}`);
      expect(fr).toMatch(FR_PARTIAL_CLEAN);
      expect(en).toMatch(EN_PARTIAL_CLEAN);
    });
  }

  it("balayage minute par minute autour des deux changements d'heure 2026 et 2027 (écart de 0 à 5 min entre fin et lecture) : toujours accepté", () => {
    const nights = ["2026-03-28T20:00:00Z", "2026-10-24T20:00:00Z", "2027-03-27T20:00:00Z", "2027-10-30T20:00:00Z"];
    let checked = 0;
    for (const start of nights) {
      const t0 = new Date(start).getTime();
      for (let m = 0; m < 30 * 60; m++) {
        const finishedAt = new Date(t0 + m * MINUTE);
        for (const elapsed of [0, 1500, 5 * MINUTE]) {
          const now = new Date(finishedAt.getTime() + elapsed);
          const fr = text(finishedAt, now, "fr");
          const en = text(finishedAt, now, "en");
          if (!FR_PARTIAL_CLEAN.test(fr)) expect.fail(`refusé à tort : ${JSON.stringify(fr)} (${finishedAt.toISOString()})`);
          if (!EN_PARTIAL_CLEAN.test(en)) expect.fail(`refusé à tort : ${JSON.stringify(en)} (${finishedAt.toISOString()})`);
          checked++;
        }
      }
    }
    expect(checked).toBe(4 * 30 * 60 * 3);
  });

  it("plus de 24 h de Paris avant (« le 28 mars à 23:59 ») : forme que T103 ne rencontre jamais, refusée", () => {
    // 28 mars 23:59 CET, lu le 30 mars à 00:00 CEST (23 h 01 réelles plus tard seulement).
    const finishedAt = new Date("2026-03-28T22:59:00Z");
    const now = new Date("2026-03-29T22:00:00Z");
    const fr = text(finishedAt, now, "fr");
    const en = text(finishedAt, now, "en");
    expect(fr).toBe(`Revérifié le 28 mars à 23:59${FR_REST}`);
    expect(en).toBe(`Checked again on Mar 28 at 11:59\u00a0PM${EN_REST}`);
    expect(fr).not.toMatch(FR_PARTIAL_CLEAN);
    expect(en).not.toMatch(EN_PARTIAL_CLEAN);
  });
});

describe("T181 : textes faux refusés", () => {
  const FR_BAD: [string, string][] = [
    ["ancienne forme sans moment", `Revérifié${FR_REST}`],
    ["moment vide", `Revérifié à ${FR_REST}`],
    ["« hier » sans heure", `Revérifié hier${FR_REST}`],
    ["heure sans zéro", `Revérifié à 0:05${FR_REST}`],
    ["24:00", `Revérifié à 24:00${FR_REST}`],
    ["minutes 60", `Revérifié à 12:60${FR_REST}`],
    ["« 12h30 »", `Revérifié à 12h30${FR_REST}`],
    ["heure à l'anglaise", `Revérifié à 12:30\u00a0PM${FR_REST}`],
    ["avant-hier", `Revérifié avant-hier à 23:59${FR_REST}`],
    ["« le … » (date)", `Revérifié le 28 mars à 23:59${FR_REST}`],
    ["« à » manquant", `Revérifié 12:30${FR_REST}`],
    ["« hier » sans « à »", `Revérifié hier 23:59${FR_REST}`],
    ["double espace", `Revérifié  à 12:30${FR_REST}`],
    ["espace ordinaire avant « : »", `Revérifié à 12:30${FR_REST.replace("\u00a0", " ")}`],
    ["fine insécable avant « : »", `Revérifié à 12:30${FR_REST.replace("\u00a0", "\u202f")}`],
    ["sans espace avant « : »", `Revérifié à 12:30${FR_REST.replace("\u00a0", "")}`],
    ["phrase de campagne après", `Revérifié à 12:30${FR_REST} La campagne «\u00a0Soldes\u00a0» n'est plus prévue sur cet écran.`],
    ["espace finale", `Revérifié à 12:30${FR_REST} `],
    ["texte avant", ` Revérifié à 12:30${FR_REST}`],
    ["heure en anglais dans la phrase française", `Revérifié yesterday at 11:59\u00a0PM${FR_REST}`],
  ];
  const EN_BAD: [string, string][] = [
    ["old form without moment", `Checked again${EN_REST}`],
    ["sans AM/PM", `Checked again at 12:30${EN_REST}`],
    ["24 h", `Checked again at 14:30${EN_REST}`],
    ["espace ordinaire avant PM", `Checked again at 12:30 PM${EN_REST}`],
    ["fine insécable avant PM (non rangée par `tidy`)", `Checked again at 12:30\u202fPM${EN_REST}`],
    ["sans espace avant PM", `Checked again at 12:30PM${EN_REST}`],
    ["minuscules", `Checked again at 12:30\u00a0pm${EN_REST}`],
    ["« 00:05 AM »", `Checked again at 00:05\u00a0AM${EN_REST}`],
    ["« 0:05 AM »", `Checked again at 0:05\u00a0AM${EN_REST}`],
    ["« 09:05 AM » (zéro en trop)", `Checked again at 09:05\u00a0AM${EN_REST}`],
    ["« 13:00 PM »", `Checked again at 13:00\u00a0PM${EN_REST}`],
    ["minutes 60", `Checked again at 11:60\u00a0PM${EN_REST}`],
    ["« on Mar 28 at … »", `Checked again on Mar 28 at 11:59\u00a0PM${EN_REST}`],
    ["« yesterday » sans heure", `Checked again yesterday${EN_REST}`],
    ["« at » manquant", `Checked again 12:30\u00a0PM${EN_REST}`],
    ["« yesterday » sans « at »", `Checked again yesterday 11:59\u00a0PM${EN_REST}`],
    ["espace avant « : »", `Checked again at 12:30\u00a0PM ${EN_REST}`],
    ["campaign sentence after", `Checked again at 12:30\u00a0PM${EN_REST} Campaign “Sales” is no longer scheduled on this screen.`],
    ["heure française", `Checked again à 12:30${EN_REST}`],
  ];

  for (const [label, bad] of FR_BAD) {
    it(`français, ${label} : refusé`, () => expect(bad).not.toMatch(FR_PARTIAL_CLEAN));
  }
  for (const [label, bad] of EN_BAD) {
    it(`anglais, ${label} : refusé`, () => expect(bad).not.toMatch(EN_PARTIAL_CLEAN));
  }

  it("témoins : les deux formes justes, écrites à la main, sont acceptées (les refus ci-dessus ne viennent pas d'une faute de frappe)", () => {
    expect(`Revérifié à 12:30${FR_REST}`).toMatch(FR_PARTIAL_CLEAN);
    expect(`Revérifié hier à 00:05${FR_REST}`).toMatch(FR_PARTIAL_CLEAN);
    expect(`Checked again at 12:30\u00a0PM${EN_REST}`).toMatch(EN_PARTIAL_CLEAN);
    expect(`Checked again yesterday at 1:05\u00a0AM${EN_REST}`).toMatch(EN_PARTIAL_CLEAN);
  });
});
