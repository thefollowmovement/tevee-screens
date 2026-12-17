// QA T74 : plus aucun texte ne dit un écran « momentanément indisponible », dans
// aucune langue ; les nouveaux statuts de « Diffusion express » existent dans les
// deux langues, diffèrent entre eux et n'affirment ni un échec ni une réussite.
import { expect, it } from "vitest";
import { en } from "./en";
import { fr } from "./fr";

const entries = (d: object) => Object.entries(d as Record<string, unknown>).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)] as const);

it("aucun texte sur un écran ou son état n'est « momentanément indisponible »", () => {
  expect(entries(fr).filter(([, v]) => /[ée]cran/i.test(v) && /momentan[ée]ment|indisponible/i.test(v))).toEqual([]);
  expect(entries(en).filter(([, v]) => /screen/i.test(v) && /temporarily|unavailable/i.test(v))).toEqual([]);
});

it("« inconnu pour l'instant » et « Peut-être en cours » dans les deux langues", () => {
  const f = fr as Record<string, string>;
  const e = en as unknown as Record<string, string>;
  for (const key of ["screens.statesUnknown", "screens.someStatesUnknown", "alert.offlineUnknown"]) {
    expect(f[key]).toContain("inconnu pour l'instant");
    expect(e[key]).toContain("unknown for now");
  }
  expect(f["alert.offlineUnknown"]).toContain("{name}");
  expect(e["alert.offlineUnknown"]).toContain("{name}");
  for (const d of [f, e]) {
    const labels = ["live", "preparing", "updating", "uncertain", "stopping", "failed"].map((s) => d[`expressStatus.${s}`]);
    expect(new Set(labels).size).toBe(6);
    for (const key of ["express.unconfirmed", "express.uncertain"]) {
      expect(d[key]).toMatch(/peut-être|may (already )?be playing/);
      expect(d[key]).not.toMatch(/xibo|\bAPI\b|HTTP|\b[45]\d\d\b|serveur|server|worker/i);
    }
  }
});
