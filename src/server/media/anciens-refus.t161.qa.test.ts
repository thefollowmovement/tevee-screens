// QA T161 (tour 1) : anciens refus « Ce média est encore utilisé : … »
// enregistrés en base avant T112, libellé « en échec » d'une diffusion express,
// anglais « removed from screens ». Cas limites : les trois sortes d'espace
// (ordinaire, insécable, fine insécable) à chaque place, liste d'endroits vide
// ou très longue, textes qui ressemblent à un ancien refus sans en être un,
// heure de Paris (minuit, changement d'heure de mars et d'octobre), isolation
// entre clients et espace d'un client ouvert par l'équipe Tevee.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stateLabel } from "@/app/(client)/mediatheque/format";
import { translate } from "@/i18n";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { createFixture, type Fixture } from "@/server/auth/test-fixtures";
import { jobs } from "@/server/db/schema";
import { describeUsageIn, MEDIA_IN_USE_ENDING, MediaInUseError, mediaInUseText } from "./delete";
import { clientMessageForJob, knownMediaMessageKey, listLibrary, localizeMediaMessage } from "./library";

const NBSP = "\u00a0";
const NNBSP = "\u202f";
const SPACES = [" ", NBSP, NNBSP] as const;
const plain = (text: string) => text.replace(/[\u00a0\u202f]/g, " ");

/** Fins écrites par le worker avant T112, en toutes lettres (historique de src/server/media/delete.ts). */
const T39_END =
  ". Retirez-le d'abord des écrans et des campagnes ; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.";
const T40_END =
  ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.";
const NOW_END =
  ". Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans.";
const PRE_T39_END = ". Retirez-le d'abord de ces endroits.";

/** La fin, avec `space` devant « ; ». */
const withSpace = (end: string, space: string) => end.replace(/[ \u00a0\u202f];/, `${space};`);

const start = (space: string, places: string) => `Ce média est encore utilisé${space}: ${places}`;
const job = (error: string | null, type: "delete_media" | "upload_media" = "delete_media") => ({ type, error });
const STILL_USED_EN = en["mediaError.stillUsed"];
const DELETE_FAILED_FR = translate("fr", "mediaError.deleteFailedGeneric");

const LONG_LIST = Array.from({ length: 400 }, (_, i) => `la campagne « Promo n°${i} »`).join(", ");
const PLACES = [
  "",
  "l'écran « Vitrine »",
  LONG_LIST,
  // Noms saisis qui contiennent une ancienne fin (ou la fin actuelle) : seule la vraie fin compte.
  `la campagne « x${T40_END} »`,
  `la campagne « y${NOW_END} »`,
  `l'écran « ${T39_END}${T40_END} »`,
];

describe("QA T161 (1) — ancien refus : toutes les sortes d'espace", () => {
  it("chaque ancienne fin, avec chaque espace devant « : » et devant « ; », chaque liste : fin actuelle, début et endroits gardés", () => {
    let checked = 0;
    for (const former of [T39_END, T40_END]) {
      for (const before of SPACES) {
        for (const after of SPACES) {
          for (const places of PLACES) {
            const head = start(before, places);
            const stored = `${head}${withSpace(former, after)}`;
            for (const raw of [stored, `\n  ${stored}  \r\n`, `${NBSP}${stored}${NNBSP}`]) {
              const shown = clientMessageForJob(job(raw));
              expect(shown, `${before === " " ? "ord" : before === NBSP ? "nbsp" : "fine"} / ${places.slice(0, 30)}`).toBe(
                `${head}${NOW_END}`,
              );
              expect(shown).not.toMatch(/ne peut pas être supprimé\.$/);
              expect(localizeMediaMessage("fr", shown, "mediaError.deleteFailedGeneric")).toBe(shown);
              expect(localizeMediaMessage("en", shown, "mediaError.deleteFailedGeneric")).toBe(STILL_USED_EN);
              // Lu sans passer par la tâche (ancien texte brut) : l'anglais montre aussi le texte actuel.
              expect(localizeMediaMessage("en", raw.trim(), "mediaError.deleteFailedGeneric")).toBe(STILL_USED_EN);
              // Relire le texte montré ne le change plus.
              expect(clientMessageForJob(job(shown))).toBe(shown);
              checked++;
            }
          }
        }
      }
    }
    expect(checked).toBe(2 * 3 * 3 * PLACES.length * 3);
  });

  it("refus actuel (fabriqué par le code), même avec des noms qui contiennent une ancienne fin : montré tel quel", () => {
    for (const name of ["Vitrine", `x${T40_END}`, `y${T39_END}`, ""]) {
      const text = mediaInUseText([{ kind: "screen", id: "e1", name }]);
      expect(text.endsWith(MEDIA_IN_USE_ENDING)).toBe(true);
      expect(clientMessageForJob(job(text))).toBe(text);
    }
    expect(clientMessageForJob(job(mediaInUseText([])))).toBe(mediaInUseText([]));
  });

  it("nom saisi qui finit par une ancienne fin, puis ancienne fin : seule la dernière est remplacée", () => {
    const head = start(NBSP, `la campagne « z${T40_END}`);
    expect(clientMessageForJob(job(`${head}${T40_END}`))).toBe(`${head}${NOW_END}`);
    // Ancienne fin répétée deux fois de suite (nom de campagne « … » absent) : la première reste écrite telle quelle.
    const twice = `${start(" ", "l'écran « Vitrine »")}${T39_END}${T39_END}`;
    expect(clientMessageForJob(job(twice))).toBe(`${start(" ", "l'écran « Vitrine »")}${T39_END}${NOW_END}`);
  });
});

describe("QA T161 (1) — textes qui ressemblent à un ancien refus sans en être un : jamais réécrits", () => {
  const head = start(NBSP, "l'écran « Vitrine »");
  const LOOKALIKES: [string, string][] = [
    ["apostrophe typographique", T40_END.replace("Retirez-le d'abord", "Retirez-le d’abord")],
    ["sans le point final", T40_END.slice(0, -1)],
    ["majuscule", T40_END.replace("il ne peut", "Il ne peut")],
    ["féminin", T40_END.replace("supprimé.", "supprimée.")],
    ["phrase ajoutée après", `${T40_END} Merci.`],
    ["espace finale insécable gardée au milieu", `${T40_END}${NBSP}Merci.`],
    ["tabulation devant « ; »", T40_END.replace(`${NBSP};`, "\t;")],
    ["deux espaces devant « ; »", T40_END.replace(`${NBSP};`, "  ;")],
    ["sans espace devant « ; »", T40_END.replace(`${NBSP};`, ";")],
    ["espace étroite U+2009 (non reconnue)", T40_END.replace(NBSP, "\u2009")],
    ["fin d'avant T39 (toujours vraie)", PRE_T39_END],
    ["fin coupée au début", T40_END.slice(2)],
  ];

  it.each(LOOKALIKES)("%s : texte en base montré tel quel en français (lisible), traduit en anglais", (_name, end) => {
    const stored = `${head}${end}`;
    const shown = clientMessageForJob(job(stored));
    expect(shown).toBe(stored);
    expect(localizeMediaMessage("en", shown, "mediaError.deleteFailedGeneric")).toBe(STILL_USED_EN);
  });

  it("ancienne fin sans le début « Ce média est encore utilisé : » : rien n'est réécrit, message générique", () => {
    for (const stored of [
      T40_END.slice(2),
      `Ce média est encore utilisé${T40_END}`,
      `Ce média est encore utilisé:${T40_END}`,
      `ce média est encore utilisé${NBSP}: l'écran « Vitrine »${T40_END}`,
      `Xibo : Ce média est encore utilisé${NBSP}: l'écran « Vitrine »${T40_END}`,
      // Ancien texte de la clé `mediaError.stillUsed` (sans liste) : jamais enregistré dans une tâche, pas reconnu.
      "Ce média est encore utilisé. Retirez-le d'abord des écrans et des campagnes, même terminées, puis supprimez-le de nouveau. S'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.",
    ]) {
      expect(clientMessageForJob(job(stored)), stored).toBe(DELETE_FAILED_FR);
      expect(clientMessageForJob(job(stored))).not.toMatch(/ne peut pas être supprimé/);
    }
  });

  it("tâche sans message, vide ou faite d'espaces : message générique de suppression", () => {
    for (const error of [null, "", "   ", `${NBSP}${NNBSP}`]) expect(clientMessageForJob(job(error))).toBe(DELETE_FAILED_FR);
  });

  it("l'ancien refus reste reconnu comme « encore utilisé » (même clé), le nouveau aussi", () => {
    for (const end of [T39_END, T40_END, NOW_END]) {
      expect(knownMediaMessageKey(`${start(" ", "")}${end}`)).toBe("mediaError.stillUsed");
    }
  });
});

describe("QA T161 (3) — libellé « en échec » : heure de Paris et changement d'heure", () => {
  const usage = (status: string, iso: string) => {
    const startsAt = new Date(iso);
    return { kind: "express", id: "x", startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000), status } as const;
  };
  const FAILED_FR = "(en échec, pas encore retirée des écrans)";
  const FAILED_EN = "(failed, not yet removed from screens)";

  it.each([
    ["minuit du Nouvel An (23:00 UTC)", "2026-12-31T23:00:00Z", "1 janvier 2027 à 00:00", "Jan 1, 2027, 12:00 AM"],
    ["dernière minute avant minuit", "2026-12-31T22:59:00Z", "31 décembre 2026 à 23:59", "Dec 31, 2026, 11:59 PM"],
    ["mars 2027, juste avant le saut d'heure", "2027-03-28T00:59:00Z", "28 mars 2027 à 01:59", "Mar 28, 2027, 1:59 AM"],
    ["mars 2027, juste après le saut d'heure", "2027-03-28T01:00:00Z", "28 mars 2027 à 03:00", "Mar 28, 2027, 3:00 AM"],
    ["octobre 2027, 02:30 heure d'été", "2027-10-31T00:30:00Z", "31 octobre 2027 à 02:30 (heure d'été)", "Oct 31, 2027, 2:30 AM (summer time)"],
    ["octobre 2027, 02:30 heure d'hiver", "2027-10-31T01:30:00Z", "31 octobre 2027 à 02:30 (heure d'hiver)", "Oct 31, 2027, 2:30 AM (winter time)"],
    ["octobre 2027, 03:00 (une seule fois)", "2027-10-31T02:00:00Z", "31 octobre 2027 à 03:00", "Oct 31, 2027, 3:00 AM"],
  ])("%s", (_name, iso, frDate, enDate) => {
    expect(plain(describeUsageIn("fr", usage("failed", iso)))).toBe(`la diffusion express du ${frDate} ${FAILED_FR}`);
    expect(plain(describeUsageIn("en", usage("failed", iso)))).toBe(`express broadcast of ${enDate} ${FAILED_EN}`);
  });

  it("statut inconnu (valeur inattendue) : libellé neutre, jamais « en échec » ni « terminée »", () => {
    for (const status of ["", "FAILED", "Failed", "unknown"]) {
      const text = describeUsageIn("fr", usage(status, "2026-11-27T17:00:00Z"));
      expect(plain(text)).toBe("la diffusion express du 27 novembre 2026 à 18:00");
    }
  });

  it("refus avec plusieurs diffusions dans tous les états : chacune son libellé, dans l'ordre donné, deux langues", () => {
    const list = [
      usage("pending", "2027-01-10T17:00:00Z"),
      usage("active", "2026-12-29T08:00:00Z"),
      usage("ended", "2026-11-26T09:00:00Z"),
      usage("cancelled", "2026-11-26T12:00:00Z"),
      usage("failed", "2026-11-26T15:00:00Z"),
    ];
    const error = new MediaInUseError(list);
    expect(error.placesIn("fr").map(plain)).toEqual([
      "la diffusion express du 10 janvier 2027 à 18:00",
      "la diffusion express du 29 décembre 2026 à 09:00",
      "la diffusion express du 26 novembre 2026 à 10:00 (terminée, pas encore retirée des écrans)",
      "la diffusion express du 26 novembre 2026 à 13:00 (terminée, pas encore retirée des écrans)",
      `la diffusion express du 26 novembre 2026 à 16:00 ${FAILED_FR}`,
    ]);
    expect(error.placesIn("en").map(plain)).toEqual([
      "express broadcast of Jan 10, 2027, 6:00 PM",
      "express broadcast of Dec 29, 2026, 9:00 AM",
      "express broadcast of Nov 26, 2026, 10:00 AM (finished, not yet removed from screens)",
      "express broadcast of Nov 26, 2026, 1:00 PM (finished, not yet removed from screens)",
      `express broadcast of Nov 26, 2026, 4:00 PM ${FAILED_EN}`,
    ]);
    expect(error.message.endsWith(NOW_END)).toBe(true);
    // Le refus actuel est lu tel quel, et sa traduction est le texte anglais actuel.
    expect(clientMessageForJob(job(error.message))).toBe(error.message);
    expect(localizeMediaMessage("en", error.message, "mediaError.deleteFailedGeneric")).toBe(STILL_USED_EN);
  });
});

describe("QA T161 (4) — anglais : une seule forme « removed from screens »", () => {
  it("aucun texte anglais (application et équipe Tevee) ne garde « removed from the screens »", async () => {
    const { adminEn } = await import("@/i18n/admin/en");
    for (const [key, text] of [...Object.entries(en), ...Object.entries(adminEn)]) {
      expect(text, key).not.toMatch(/removed from the screens/i);
    }
  });

  it("le libellé « en échec » existe dans les deux langues, avec la date, et le dit sans jargon", () => {
    expect(fr["mediaPlace.expressFailed"]).toBe("la diffusion express du {date} (en échec, pas encore retirée des écrans)");
    expect(en["mediaPlace.expressFailed"]).toBe("express broadcast of {date} (failed, not yet removed from screens)");
    expect(fr["mediaPlace.expressFailed"]).not.toMatch(/terminée/);
    expect(en["mediaPlace.expressFailed"]).not.toMatch(/finished/);
  });
});

describe("QA T161 (1) — médiathèque avec l'ancien refus en base (PGlite)", () => {
  let f: Fixture;
  beforeEach(async () => {
    f = await createFixture();
  });
  afterEach(async () => {
    await f?.handle.close();
  });

  const deps = () => ({ data: f.data, storageDir: "/nonexistent-t161-qa" });

  it("A lit le texte actuel (fr/en), l'équipe Tevee dans l'espace de A aussi ; B ne voit ni le média ni le texte", async () => {
    const stored = `${start(" ", "l'écran « Vitrine », la campagne « Été »")}${T39_END}`;
    await f.handle.db.insert(jobs).values({
      type: "delete_media",
      clientId: f.ids.A,
      status: "failed",
      payload: { mediaId: f.ids.mediaA },
      error: stored,
      finishedAt: new Date(),
    });
    const expected = `${start(" ", "l'écran « Vitrine », la campagne « Été »")}${NOW_END}`;
    for (const ctx of [f.ctx.a, f.ctx.adminAsA]) {
      const item = (await listLibrary(ctx, {}, deps())).find((m) => m.id === f.ids.mediaA);
      expect(item?.state).toEqual({ kind: "delete_failed", message: expected, technical: stored, blocked: false });
      expect(stateLabel(item!.state, "fr")).toBe(`Échec de la suppression${NBSP}: ${expected}`);
      expect(stateLabel(item!.state, "en")).toBe(`Deletion failed: ${STILL_USED_EN}`);
    }
    const ofB = await listLibrary(f.ctx.b, {}, deps());
    expect(ofB.some((m) => m.id === f.ids.mediaA)).toBe(false);
    expect(JSON.stringify(ofB)).not.toContain("Vitrine");
  });

  it("même ancien texte enregistré par une tâche du client B citant le média de A : jamais associé au média de A", async () => {
    await f.handle.db.insert(jobs).values({
      type: "delete_media",
      clientId: f.ids.B,
      status: "failed",
      payload: { mediaId: f.ids.mediaA },
      error: `${start(NBSP, "l'écran « Four »")}${T40_END}`,
      finishedAt: new Date(),
    });
    const item = (await listLibrary(f.ctx.a, {}, deps())).find((m) => m.id === f.ids.mediaA);
    expect(item?.state.kind).not.toBe("delete_failed");
    expect(JSON.stringify(item)).not.toContain("Four");
  });
});
