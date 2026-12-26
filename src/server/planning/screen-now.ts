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

/** Sans répétition, dans l'ordre. */
const once = (names: readonly string[]) => [...new Set(names)];

/**
 * Ce que la carte doit dire à la place du contenu habituel ; null : le contenu
 * habituel passe (éventuellement avec une campagne « dans la rotation »), ou
 * rien s'il est vide. Un passage incertain au-dessus d'un passage sûr rend le
 * tout incertain. Deux diffusions express, la nouvelle sûre et l'ancienne dont
 * le retrait n'a pas abouti : l'écran les montre peut-être toutes les deux
 * (`maybe`, T75b). Le mode d'avant d'une campagne pas à jour n'est pas connu :
 * une rotation incertaine compte comme pouvant remplacer le contenu habituel.
 * Chaque nom n'est dit qu'une fois (T77b) : deux passages du même nom sont le
 * même pour le commerçant, et un nom sûr n'est jamais « peut-être ».
 */
export function screenNow(entries: readonly ScreenNowEntry[], hasUsualContent: boolean): ScreenNow | null {
  const doubtful: string[] = [];
  for (const level of ["express", "replace", "rotation"] as const) {
    if (level === "rotation" && hasUsualContent) break;
    const here = entries.filter((e) => (e.level === "rotation" && !e.sure ? "replace" : e.level) === level);
    const sure = here.filter((e) => e.sure).map((e) => e.name);
    const unsure = here.filter((e) => !e.sure).map((e) => e.name);
    if (sure.length > 0) {
      const names = once([...doubtful, ...sure]);
      const maybe = once(unsure.filter((name) => !sure.includes(name)));
      return {
        names,
        // Un seul nom, dont un passage sûr : quel que soit le passage à l'écran, c'est lui.
        sure: doubtful.length === 0 || names.length === 1,
        ...(level === "express" && maybe.length > 0 && { maybe }),
      };
    }
    doubtful.push(...unsure);
  }
  return doubtful.length > 0 ? { names: once(doubtful), sure: false } : null;
}
