// QA T155 — reprises de T103, fonctions pures (pas de base, pas de Xibo).
// 1. `reconcileCheckView` : langue et `showCampaigns` obligatoires. Un appel
//    qui oublierait l'option (code JavaScript, ou `as never`) ne doit jamais
//    citer les campagnes : pas de valeur par défaut « vrai » cachée.
// 2. Guillemets français `admin.quoted` et `admin.drift.quotedName` : espace
//    insécable U+00A0 à l'intérieur, l'anglais garde “…” ; noms vides, avec
//    guillemets, `{name}` ou `$&` dedans.
// Date fixe seulement ici (test pur, avec son propre « maintenant »).
import { describe, expect, it } from "vitest";
import { adminTemplate, translateAdmin } from "@/i18n/admin";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { RECONCILE_RESULT_KEY, reconcileCheckView } from "@/server/admin/reconcile-check";
import { reconcileDriftText } from "@/server/alerts/types";

const NB = "\u00a0";
const NOW = new Date("2026-12-29T09:32:00Z");

type CheckJob = Parameters<typeof reconcileCheckView>[0];

const done = (result: unknown): CheckJob => ({
  id: "job-1",
  status: "succeeded",
  payload: { screenId: "s1", [RECONCILE_RESULT_KEY]: result },
  error: null,
  finishedAt: NOW,
  updatedAt: NOW,
});

const PARTIAL_NAMED = { outcome: "checked", drifts: 0, partial: true, campaigns: ["Happy hour", "Brunch"] };
const FR_PARTIAL = translateAdmin("fr", "admin.check.partial", {
  when: translateAdmin("fr", "admin.check.atTime", { time: "10:32" }),
  rest: translateAdmin("fr", "admin.check.partialClean"),
});

describe("T155 QA — reconcileCheckView sans valeur par défaut", () => {
  it("quatre paramètres déclarés, aucun avec valeur par défaut (Function.length compte jusqu'au premier défaut)", () => {
    expect(reconcileCheckView.length).toBe(4);
  });

  it("types : langue et option obligatoires (contrôlé par le typecheck de `npm run check`)", () => {
    const job = done(PARTIAL_NAMED);
    // Jamais exécuté : seul le typecheck compte (une valeur par défaut remise rend ces lignes « inutiles » → erreur).
    const typeOnly = () => [
      // @ts-expect-error -- T155 : langue et option obligatoires
      reconcileCheckView(job, NOW),
      // @ts-expect-error -- T155 : option obligatoire
      reconcileCheckView(job, NOW, "fr"),
      // @ts-expect-error -- T155 : `showCampaigns` obligatoire dans l'option
      reconcileCheckView(job, NOW, "fr", {}),
      // @ts-expect-error -- T155 : `showCampaigns` est un vrai booléen
      reconcileCheckView(job, NOW, "fr", { showCampaigns: undefined }),
    ];
    expect(typeof typeOnly).toBe("function");
  });

  it("option oubliée à l'exécution ({} ou showCampaigns indéfini) : jamais de nom de campagne", () => {
    for (const options of [{}, { showCampaigns: undefined }] as const) {
      for (const locale of ["fr", "en"] as const) {
        const view = reconcileCheckView(done(PARTIAL_NAMED), NOW, locale, options as never);
        expect(view.state).toBe("partial");
        expect(view.text).not.toContain("Happy hour");
        expect(view.text).not.toContain("Brunch");
        expect(view.text).not.toMatch(/[«“]/);
      }
    }
  });

  it("option absente à l'exécution : erreur ou texte sans nom, jamais les campagnes", () => {
    for (const locale of ["fr", "en"] as const) {
      let text: string | undefined;
      try {
        text = reconcileCheckView(done(PARTIAL_NAMED), NOW, locale, undefined as never).text;
      } catch {
        text = undefined;
      }
      if (text !== undefined) expect(text).not.toContain("Happy hour");
    }
  });

  it("vrai → noms cités (FR insécables, EN “…”) ; faux → la phrase « partielle » seule, texte exact", () => {
    const shown = reconcileCheckView(done(PARTIAL_NAMED), NOW, "fr", { showCampaigns: true }).text;
    expect(shown).toBe(
      `${FR_PARTIAL} Les campagnes «${NB}Happy hour${NB}», «${NB}Brunch${NB}» ne sont plus prévues sur cet écran, mais leur dernière mise à jour a échoué${NB}: elles passent peut-être encore.`,
    );
    expect(reconcileCheckView(done(PARTIAL_NAMED), NOW, "fr", { showCampaigns: false }).text).toBe(FR_PARTIAL);
    const en = reconcileCheckView(done(PARTIAL_NAMED), NOW, "en", { showCampaigns: true }).text;
    expect(en.endsWith(" Campaigns “Happy hour”, “Brunch” are no longer scheduled on this screen, but their last update failed: they may still be showing.")).toBe(true);
    expect(en).not.toContain(NB + "“");
    expect(reconcileCheckView(done(PARTIAL_NAMED), NOW, "en", { showCampaigns: false }).text).not.toMatch(/Happy hour|Brunch|“/);
  });

  it("showCampaigns ne change rien hors « partielle » : mêmes textes avec vrai et faux", () => {
    const jobs: CheckJob[] = [
      done({ outcome: "checked", drifts: 0 }),
      done({ outcome: "checked", drifts: 2 }),
      done({ outcome: "checked", drifts: 1, campaigns: ["Happy hour"] }),
      done({ outcome: "busy" }),
      done({ outcome: "not_ready" }),
      done(null),
      { ...done(null), status: "pending" },
      { ...done(null), status: "running" },
      { ...done(null), status: "failed", error: "Vérification impossible : écran absent." },
    ];
    for (const job of jobs) {
      for (const locale of ["fr", "en"] as const) {
        const yes = reconcileCheckView(job, NOW, locale, { showCampaigns: true });
        const no = reconcileCheckView(job, NOW, locale, { showCampaigns: false });
        expect(no).toEqual(yes);
        expect(yes.text).not.toContain("Happy hour");
      }
    }
  });
});

describe("T155 QA — guillemets français à insécables, anglais inchangé", () => {
  it("dictionnaire : textes exacts (FR U+00A0 des deux côtés, EN “…” sans espace)", () => {
    expect(adminFr["admin.quoted"]).toBe(`«${NB}{name}${NB}»`);
    expect(adminFr["admin.drift.quotedName"]).toBe(` «${NB}{name}${NB}»`);
    expect(adminEn["admin.quoted"]).toBe("“{name}”");
    expect(adminEn["admin.drift.quotedName"]).toBe(" “{name}”");
    // L'espace avant le guillemet ouvrant (après « La campagne ») reste une espace ordinaire : la ligne peut se couper là.
    expect(adminTemplate("fr", "admin.drift.quotedName").charCodeAt(0)).toBe(0x20);
  });

  it("aucune espace ordinaire ni fine collée aux guillemets dans ces deux textes français", () => {
    for (const key of ["admin.quoted", "admin.drift.quotedName"] as const) {
      const text = translateAdmin("fr", key, { name: "Soldes" });
      expect(text).not.toMatch(/« |\u202f»|«\u202f| »/);
      expect(text.trim()).toBe(`«${NB}Soldes${NB}»`);
    }
  });

  it("nom contenant des guillemets, `{name}` ou `$&` : repris tel quel, une seule fois", () => {
    for (const name of ["Soldes « été »", "Promo “jour”", "{name}", "$& $1 $$", "  ", "a\u00a0b"]) {
      expect(translateAdmin("fr", "admin.quoted", { name })).toBe(`«${NB}${name}${NB}»`);
      expect(translateAdmin("en", "admin.quoted", { name })).toBe(`“${name}”`);
      expect(translateAdmin("fr", "admin.drift.quotedName", { name })).toBe(` «${NB}${name}${NB}»`);
      expect(translateAdmin("en", "admin.drift.quotedName", { name })).toBe(` “${name}”`);
    }
  });

  it("« Revérifier » : nom avec guillemets dedans, cité entre insécables (FR) et “…” (EN)", () => {
    const job = done({ outcome: "checked", drifts: 0, partial: true, campaigns: ["Soldes « été » & co"] });
    expect(reconcileCheckView(job, NOW, "fr", { showCampaigns: true }).text).toContain(
      `La campagne «${NB}Soldes « été » & co${NB}» n'est plus prévue`,
    );
    expect(reconcileCheckView(job, NOW, "en", { showCampaigns: true }).text).toContain("Campaign “Soldes « été » & co” is no longer");
  });

  it("« Revérifier » : noms vides ou faits d'espaces ignorés, jamais de guillemets vides", () => {
    const job = done({ outcome: "checked", drifts: 0, partial: true, campaigns: ["", "   ", "\u00a0"] });
    for (const locale of ["fr", "en"] as const) {
      const text = reconcileCheckView(job, NOW, locale, { showCampaigns: true }).text;
      expect(text).not.toMatch(/«\s*»|“\s*”/);
      expect(text).not.toMatch(/[«“]/);
    }
  });

  it("page « Écarts avec Xibo » : phrases d'écart à guillemets insécables (FR), “…” (EN), rien de vide", () => {
    const cases: [Record<string, unknown>, string, string][] = [
      [{ kind: "widget_missing", mediaName: "Promo" }, `Le média «${NB}Promo${NB}» publié manque`, "The published file “Promo” is missing"],
      [{ kind: "campaign_event_missing", campaignName: "Soldes" }, `La campagne «${NB}Soldes${NB}» est active`, "The campaign “Soldes” is active"],
      [{ kind: "express_event_missing", mediaName: "Flash" }, `La diffusion express «${NB}Flash${NB}» est en cours`, "The express broadcast “Flash” is live"],
    ];
    for (const [details, fr, en] of cases) {
      expect(reconcileDriftText(details, "fr")).toContain(fr);
      expect(reconcileDriftText(details, "en")).toContain(en);
      // Sans nom (vide, espaces) : pas de guillemets, pas de double espace.
      for (const empty of ["", "   "]) {
        const key = "campaignName" in details ? "campaignName" : "mediaName";
        for (const locale of ["fr", "en"] as const) {
          const text = reconcileDriftText({ ...details, [key]: empty }, locale);
          expect(text).not.toMatch(/[«“]/);
          expect(text).not.toMatch(/ {2}|\u00a0 | \u00a0/);
        }
      }
    }
  });
});
