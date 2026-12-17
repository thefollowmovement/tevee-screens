// Ce qui est au programme d'un écran « maintenant » (T69), pour sa carte sur
// « Mes écrans ». Calcul pur : les créneaux viennent de `load.ts`.

/** Un passage possible sur un écran à l'instant présent. */
export interface ScreenNowEntry {
  /** Campagne ou diffusion express. */
  sourceId: string;
  name: string;
  /** Du plus fort au plus faible : `express` passe devant tout, `replace` devant le contenu habituel, `rotation` avec lui. */
  level: "express" | "replace" | "rotation";
  /** Faux : mise à jour des écrans pas aboutie, une version est peut-être à l'antenne. */
  sure: boolean;
}

export interface ScreenNow {
  names: string[];
  sure: boolean;
  /** Diffusions express peut-être encore là, en plus des passages sûrs de `names` (T75b). */
  maybe?: string[];
}

/**
 * Ce que la carte doit dire à la place du contenu habituel ; null : le contenu
 * habituel passe (éventuellement avec une campagne « dans la rotation »), ou
 * rien s'il est vide. Un passage incertain au-dessus d'un passage sûr rend le
 * tout incertain. Deux diffusions express, la nouvelle sûre et l'ancienne dont
 * le retrait n'a pas abouti : l'écran les montre peut-être toutes les deux
 * (`maybe`, T75b), sauf si elles portent le même nom : il n'est dit qu'une fois. Le mode d'avant d'une campagne pas à jour n'est pas connu :
 * une rotation incertaine compte comme pouvant remplacer le contenu habituel.
 */
export function screenNow(entries: readonly ScreenNowEntry[], hasUsualContent: boolean): ScreenNow | null {
  const doubtful: string[] = [];
  for (const level of ["express", "replace", "rotation"] as const) {
    if (level === "rotation" && hasUsualContent) break;
    const here = entries.filter((e) => (e.level === "rotation" && !e.sure ? "replace" : e.level) === level);
    const sure = here.filter((e) => e.sure).map((e) => e.name);
    const unsure = here.filter((e) => !e.sure).map((e) => e.name);
    if (sure.length > 0) {
      const maybe = unsure.filter((name) => !sure.includes(name));
      return {
        names: [...doubtful, ...sure],
        sure: doubtful.length === 0,
        ...(level === "express" && maybe.length > 0 && { maybe }),
      };
    }
    doubtful.push(...unsure);
  }
  return doubtful.length > 0 ? { names: doubtful, sure: false } : null;
}
