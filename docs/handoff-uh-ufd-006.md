# UH-UFD-006 : droits et cycle de vie des données

## État

| Élément | Valeur |
| --- | --- |
| Branche | `mission/uh-ufd-006-rights-lifecycle` |
| Worktree | `C:\Users\jeremy\Documents\AI\ufd-worktrees\ufd-006` |
| Départ | `5fea75f` |
| Code et tests | `a693e1e` |
| Publication | commits locaux seulement : ni push, ni merge, ni rebase |

Uniquement des fichiers nouveaux, aucune dépendance, aucun lien avec UH-UFD-005.
Contrat et exemples : [rights-integration.md](rights-integration.md).

## Audit de l'existant

- Droits : trois valeurs (`eligible`, `pending`, `private-use-only`) dans `dataset-library.mjs`
  et `collection/rights.mjs`. Elles restent en vigueur et ne sont pas modifiées.
- Provenance : champs des manifestes et `acquisitionSnapshot`.
- Lignée : `run.splitId`, puis les lignes `train` et `validation` du split.
- Réutilisation : ces structures sont traduites par `ufd-adapter.mjs`, sans les réécrire.

## Décisions

- Le moteur est pur et la date de référence est injectée à sa création, pas dans la requête.
- La politique ne peut que restreindre. Aucune licence n'est interprétée.
- La confirmation d'usage privé d'UFD ne vaut que pour `consult` et `retain`. Elle refuse
  `commercial` et `redistribute`. Ce choix est prudent et reste à valider.

## Tests

Windows 10, Node 24.14.0, `node --test`.

- Base sur `5fea75f`, avant développement : 104 tests, 104 réussis.
- Après : 124 tests, 124 réussis, 0 ignoré (20 nouveaux, données synthétiques).
- Linux : **non testé**.

La contre-revue a trouvé quatre défauts que les 16 premiers tests ne voyaient pas, reproduits
par un test puis corrigés avant le commit :

1. un refus ou une mention `unknown` hors portée aboutissait à `allowed` sans permission ;
2. un refus pouvait être levé par `revoke-statement`, et un consentement retiré contourné par
   une autre permission ;
3. la casse permettait d'éviter un refus lié à un territoire, une finalité ou une licence ;
4. le plan de suppression oubliait les copies d'une source déclarée supprimée.

Une contre-revue indépendante reste nécessaire.

## Limites connues

- Non intégré : aucun comportement d'UFD ne change.
- Aucune vérification du contenu des preuves : seules leur nature et leur référence comptent.
- `context` (finalité, territoire, commercial, distant) est déclaratif.
- Le plan de suppression part de la rétention, des révocations et des marquages. Une
  permission expirée seule n'y figure pas, ni une donnée en quarantaine.
- Les fichiers temporaires des entraînements et les copies hors catalogue sont inconnus du plan.
- `release` lève à la fois une quarantaine et les restrictions.
- Le journal n'est pas signé. Lignée limitée à 64 niveaux.
- Performances non mesurées sur de grands catalogues.
- Ce moteur n'est pas un avis juridique.

## Prochaines étapes (Codex)

1. Contre-revue du module.
2. Conception du stockage des permissions, preuves et événements.
3. Branchement aux points listés dans le contrat, après le travail SSH.
