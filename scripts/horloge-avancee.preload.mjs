// T38 : avance `Date` de TEST_AVANCE_JOURS jours dans ce processus. Chargé par
// `node --import` AVANT Vitest (voir vitest.config.mts), et non comme fichier de
// setup : Vitest garde sa propre référence à `Date` dès son démarrage et la
// remet à chaque `vi.useRealTimers()`, ce qui annulerait l'avance.
import { AVANCE_ENV, joursAvance } from "./horloge-avancee.mjs";

const avanceMs = joursAvance(process.env[AVANCE_ENV]) * 86_400_000;

if (avanceMs !== 0) {
  const DateReelle = Date;
  const maintenantReel = DateReelle.now;
  const maintenant = () => maintenantReel() + avanceMs;
  // `Date.now` est remplacé sur place : PGlite s'en sert pour `now()`.
  DateReelle.now = maintenant;
  // Proxy plutôt que sous-classe : les dates créées par Node (fichiers…)
  // restent des `instanceof Date`.
  const DateAvancee = new Proxy(DateReelle, {
    construct: (cible, args, nouvelle) => Reflect.construct(cible, args.length === 0 ? [maintenant()] : args, nouvelle),
    apply: (cible) => new cible(maintenant()).toString(),
  });
  DateReelle.prototype.constructor = DateAvancee;
  globalThis.Date = DateAvancee;
}
