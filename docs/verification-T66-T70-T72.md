# Vérification commune de T66, T70 et T72 (à supprimer avant la fusion)

Fichier provisoire, écrit par le Chef le 2026-12-17. Code vérifié : commit `6bd4e7d8bf7c0ec6e01376ed8cfdfa2b5f98914c` de `feat/T66-T70-T72-integration` (`develop` + T66 + T70 + T72, dans cet ordre, conflit de `docs/decisions.md` résolu).

Relecteur APPROUVÉ et QA VALIDÉ pour les trois tickets.

## Déjà fait
- 690 fichiers de tests verts sur 725, aucun rouge. Parmi eux, 26 ont tourné sur la version juste avant une petite correction de `src/components/screen-picker.tsx` : ce sont des tests du serveur et du programme de fond qui n'affichent aucune page.
- `npm run lint` et `npm run typecheck` verts sur cette même version d'avant ; à relancer (2 minutes).

## Reste à faire
1. Si `develop` n'a changé que dans `docs/` : lancer seulement les 35 fichiers ci-dessous. Sinon, tout relancer.
2. `npm run lint`, `npm run typecheck`, `npm run build`.
3. Tout vert : supprimer ce fichier, fusionner la branche dans `develop` (les trois fusions `--no-ff` y sont déjà ; garder le backlog et le journal de `develop`), passer T66, T70 et T72 à « Fait ».

Commande : `npx vitest run --reporter=default --maxWorkers=2 <fichiers>` (2 processus au lieu d'un : environ deux fois plus rapide, mémoire suffisante si rien d'autre ne tourne).

## Fichiers de tests restants
- `mock-xibo/control-skip.qa.test.ts`
- `src/app/(client)/diffusion-express/row-actions.t61.sans-js.test.tsx`
- `src/app/(client)/mediatheque/media-actions.t58b.sans-js.test.tsx`
- `src/app/(client)/planning/planning-view.t72.test.tsx`
- `src/app/admin/name-wrap.t14r.test.ts`
- `src/app/error.t40.qa.test.tsx`
- `src/app/page.qa.test.tsx`
- `src/ci.t14c.test.ts`
- `src/components/use-retry.t46.test.tsx`
- `src/i18n/error-page.t40.test.ts`
- `src/i18n/locales.test.ts`
- `src/server/admin/client-desactive-acces.t32.qa.test.ts`
- `src/server/auth/express-prepared.t10b2a.test.ts`
- `src/server/auth/ouvrir-espace.t14f.test.ts`
- `src/server/campaigns/calendar.test.ts`
- `src/server/campaigns/overview.test.ts`
- `src/server/db/client.test.ts`
- `src/server/db/migration-echec.t63.qa.test.ts`
- `src/server/express/display.t10b1b.test.ts`
- `src/server/media/entetes-fichiers.t36.test.ts`
- `src/server/media/nom-fichier.t14t.qa.test.ts`
- `src/server/planning/screen-now.t69.test.ts`
- `src/server/publish/period.t16b1.test.ts`
- `src/server/screens/assign-boundary.qa.test.ts`
- `src/server/screens/overview.t38.test.ts`
- `src/server/text.t14n.test.ts`
- `src/server/text.t14y.test.ts`
- `src/server/xibo/client-folder.t54.test.ts`
- `src/server/xibo/usage-layouts.t14zc.test.ts`
- `src/test-utils/jargon.t39.qa.test.ts`
- `src/test-utils/jargon.t42.qa.test.ts`
- `src/test-utils/jargon.t44.qa.test.ts`
- `src/test-utils/jargon.t44.test.ts`
- `src/worker/base-en-retard.t63.test.ts`
- `src/worker/horloge-banc.t38.test.ts`
