# Droits et cycle de vie : contrat d'intégration

Module `src/rights/`. Il est pur : aucune lecture ni écriture de fichier, aucun réseau, aucune
dépendance. Exemple exécutable : `node demo/rights-example.mjs`.

## Décision

```js
const engine = createRightsEngine({ policy, catalog, now: () => new Date().toISOString() });
const decision = engine.decide({
  subjectId, use: 'train',
  context: { commercial: false, remote: false, purpose, territory: 'FR', attribution: false },
});
```

- `use` : `consult`, `retain`, `transform`, `annotate`, `train`, `validate`, `evaluate`,
  `commercial`, `redistribute`, `remote-transfer`, `publish-model`.
- `commercial` et `remote` sont obligatoires. À `true`, ils ajoutent les usages `commercial` et
  `remote-transfer` à ceux qui doivent être autorisés.
- `outcome` : `allowed`, `review-required` ou `denied`. **Seul `allowed` permet d'agir.**
- La décision porte aussi `reasons`, `appliedRules`, `evidence`, `missing`, `obligations`,
  `state`, `policy` (avec son empreinte) et `referenceDate`.

## Catalogue

```js
{
  subjects: [{
    id, kind,              // original, transformed, temporary, dataset, model
    parents: [], sha256, licenseClaim, personalData, tags, location, retention: { expiresAt },
    evidence: [{ id, kind, reference, recordedBy: { type, id }, recordedAt, sha256 }],
    statements: [{ id, uses: [], effect, evidence: [], conditions: {} }],
  }],
  events: [{ id, subjectId, type, at, by, reason, uses, statementId, evidenceId }],
}
```

- `effect` : `grant`, `deny`, `unknown`.
- `conditions` : `notBefore`, `expiresAt`, `purposes`, `territories`, `excludedTerritories`,
  `requiresAttribution`, `requiresConsent`.
- Événements : `restrict`, `quarantine`, `release`, `revoke`, `revoke-statement` (permissions
  seulement), `withdraw-consent`, `mark-deletion`, `declare-deleted`. À date égale, ils sont
  appliqués dans l'ordre de leurs identifiants.
- Tout champ inconnu est refusé.

## Règles

1. Un refus applicable l'emporte. Un refus dont la portée ne peut pas être vérifiée s'applique.
2. Sans permission enregistrée : `review-required`, ou `denied` si la politique l'impose.
3. Une permission exige une preuve : `contract`, `written-permission`, `consent`,
   `license-verification` ou `owner-attestation`, enregistrée par une personne ou une
   organisation. `license-claim`, `source-metadata`, `model-output` et tout enregistrement
   `automated` ne prouvent rien.
4. Des données personnelles exigent en plus une preuve `consent`.
5. Les restrictions d'une source suivent ses dérivés. Un dérivé `transformed` exige aussi que
   sa source autorise `transform`.
6. Une politique ne sait qu'ajouter des refus (`deny`) ou des revues (`review`).

## Obligations de l'hôte

Le moteur fait confiance à ce que l'hôte lui fournit. L'hôte doit :

- fixer lui-même `now` et `context`, jamais à partir de la réponse d'un agent IA ;
- protéger le catalogue et la politique en écriture : qui peut y écrire peut forger une preuve ;
- recréer le moteur après tout changement : il travaille sur une copie du catalogue, et une
  révocation ultérieure lui est invisible.

## Autres fonctions

- `planDeletion({ catalog, now, subjectIds })` : `items` (`delete`, `keep-shared-content`,
  `already-declared`), `datasets` à reconstruire, `models` à examiner, `lineageGaps`,
  `untraceableModels`. `executed` vaut toujours `false`.
- `journalEntry(decision, previous)` et `verifyJournal(entries, head)` : format chaîné par
  SHA-256. La persistance et la conservation de la tête sont à la charge de l'hôte.
- `subjectFromUfdRow(row, { recordedAt })` et `lineageFromUfd({ plans, runs })`.

## Intégration UFD

Le journal local enregistre les déclarations humaines, leur justification et les décisions appliquées. Une décision est rattachée au dataset, à l'identifiant du fichier et à son empreinte. Les anciens manifestes et résultats sont conservés. Les licences de catalogue et les métadonnées déclarées dans un import constituent des indices. Le réexamen d’un usage requiert une décision humaine explicite. Le consentement au stockage privé déjà enregistré autorise la consultation et la conservation locales.

| Opération | Contrôles |
| --- | --- |
| Entraînement et validation | Droits distincts sur les exemples sélectionnés et sur chaque fichier utilisé |
| Évaluation finale | Droit d’évaluer vérifié dans le coffre de références. Les moteurs reçoivent les mêmes entrées isolées |
| SSH | Droits d’usage, de conservation et de transfert, autorisation du fournisseur, du projet, de la version et du budget |
| Export | Manifeste d’entraînement local soumis aux droits d’entraînement ou de validation. Export de redistribution soumis à une autorisation distincte et aux obligations d’attribution |
| Publication d’un modèle | Vérification des droits de publication sur les sources d’entraînement et de validation. Les modèles utilisant une base externe nécessitent une vérification séparée de cette base |
| Cycle de vie | Expiration, refus, attribution et mise en attente de suppression. La mise en attente conserve les octets et les traces locales partagées |

La vue Datasets permet de saisir une décision pour les fichiers actuellement associés. L’API accepte aussi une sélection d’identifiants. La publication externe et la suppression physique locale restent des opérations à part. Les journaux sont protégés par le même périmètre local que la bibliothèque de données. UFD-007 ancre le journal chaîné dans le registre local signé. La documentation Compute Manager précise les garanties et les limites du nettoyage distant.

## Contrat des droits des modèles pour UH-UFD-012 et UH-UFD-013

Le registre fournit des objets au catalogue de `createRightsEngine`. Il conserve les identifiants stables et les références de preuve. Le moteur UFD-006 rend toutes les décisions. Le registre, les adaptateurs et l’orchestrateur consomment ces décisions sans ajouter de règle d’autorisation. Seul le résultat `allowed` autorise l’opération.

| Objet | Identité et filiation requises |
| --- | --- |
| `model` | Identifiant de famille. Porte les permissions et restrictions communes |
| `model-revision` | Révision, SHA-256 et parent de type `model` |
| `adapter` ou `derived-model` | Révision, SHA-256 et au moins une révision de base ou un modèle dérivé identifié |
| `artifact` | SHA-256 et rattachement à une révision, un adaptateur ou un dérivé identifié |

Pour un usage opérationnel, l’appelant calcule ou vérifie l’empreinte réelle et transmet `expectedSha256` à `decide({ subjectId, use, expectedSha256, context })`. Les permissions et preuves restent propres à chaque objet. Une preuve d’un objet empreinté vise la même empreinte. Une preuve de licence exige aussi `licenseStatus: 'verified'` et la déclaration correspondante. Une licence déclarée seule appelle une revue. Une contradiction explicite, une empreinte divergente ou un refus applicable bloque l’opération. Un contrat ou une autorisation écrite peut établir séparément un droit.

`infer`, `evaluate`, `modify` et `redistribute` sont distincts. `context.commercial` et `context.remote` ajoutent respectivement `commercial` et `remote-transfer`. Suivre les obligations d’attribution dans la décision. Les restrictions des parents s’appliquent. Pour une source de données, les opérations dérivées d’inférence, de modification et de redistribution examinent respectivement les droits de consultation, de transformation et de publication du modèle.

L’appelant revérifie avant exécution, transfert ou publication, puis enregistre la décision dans la piste signée existante. Le journal lie les décisions sur modèles à leur type, leur version et leur empreinte lorsqu’elles sont connues. Les lots 012 et 013 raccorderont leur catalogue et leurs points d’exécution à ce contrat. Les parcours historiques d’inférence continuent à utiliser leurs contrôles actuels.
