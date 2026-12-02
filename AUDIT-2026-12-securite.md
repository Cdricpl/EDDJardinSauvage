# Audit de sécurité — EDD Jardin Sauvage — décembre 2026

**Date :** 2 décembre 2026 · **Version auditée :** `v2026.12.01-1` (`main`, commit `235914e`)
**Version livrée :** `v2026.12.02-1`

Périmètre : règles Firestore (la vraie barrière, côté serveur), injection de HTML dans
l'interface, exports (PDF de secours, CSV), bibliothèques externes.

**Méthode.** Les règles ont été rejouées dans l'**émulateur Firestore officiel**, avec un
compte administrateur, deux employées et un compte Firebase sans fiche, contre les règles
**en production** puis contre les nouvelles. Les failles de l'interface ont chacune un test
Playwright qui **échoue sur l'ancien code** et passe avec la correction.

---

## 1. Corrigé

### F1 — Une employée pouvait écraser la journée d'une collègue · **MAJEUR** · règles Firestore
La règle d'écriture de `day_entries` vérifiait que le *contenu* écrit portait l'identifiant de
l'employée, mais pas **quel document** elle écrivait. Les identifiants des collègues sont
lisibles par toute l'équipe (fiches `profiles`), et une journée a pour adresse `{identifiant}_{date}` : il
suffisait d'écrire sur `{collègue}_2026-09-10` avec son propre identifiant pour que la journée
**disparaisse de la feuille de la collègue** (et apparaisse sur la sienne).

| Émulateur | règles en production | nouvelles règles |
|---|---|---|
| employée écrit **sa** journée | autorisé | autorisé |
| employée écrase la journée d'une collègue | **AUTORISÉ** | refusé |

Correction : l'adresse du document doit être `{son identifiant}_{date}`. L'application écrit
déjà toujours à cette adresse : aucun usage normal n'est touché.

### F2 — Une employée pouvait ajouter un enfant · **MAJEUR** · règles Firestore
L'application réserve l'ajout d'enfants à l'administration, mais la règle l'ouvrait à toute
employée active (vestige d'une version antérieure). Un enfant fictif aurait **gonflé les
présences déclarées à l'ONE et les critères d'agrément**.

| Émulateur | règles en production | nouvelles règles |
|---|---|---|
| employée ajoute un enfant | **AUTORISÉ** | refusé |
| administration ajoute un enfant | autorisé | autorisé |

### F3 — Le motif d'écart s'exécutait dans l'impression de secours · **MOYEN** · `js/app.js`
Quand la bibliothèque PDF ne se charge pas, la fiche de prestations est imprimée via un cadre
**de la même origine que l'application**. Le motif d'écart — **tapé par l'employé(e)** — y était
écrit tel quel. Un motif piégé (`<img src=x onerror=…>`) s'exécutait alors **avec les droits de
l'administration** qui imprime : élévation de privilèges possible.
Condition : que le PDF échoue (réseau, bloqueur). Rare, mais le chemin est réel.
Corrigé (et, par cohérence, les impressions de secours du récapitulatif et des statistiques).

### F4 — Le CSV pouvait exécuter une formule · **MOYEN** · `js/app.js` (`toCSV`)
Un motif commençant par `=` (par ex. `=HYPERLINK(...)`) devenait une **formule Excel** à
l'ouverture du CSV par l'administration. Une telle cellule est désormais précédée d'une
apostrophe (invisible dans Excel). Les durées comme `-3h15` ou `+1h00` ne sont pas touchées.

### F5 — Messages d'erreur insérés sans échappement · **FAIBLE**
Six messages d'erreur étaient insérés tels quels dans la page. Ils viennent du programme ou de
Firebase, pas d'un utilisateur : risque faible, échappés par cohérence.

---

## 2. Vérifié, rien à corriger

- **Lecture réservée aux membres** : un compte Firebase sans fiche ne lit rien (testé sur
  les bénévoles). Personne ne peut se promouvoir administrateur (testé).
- **Prestations** : une employée ne lit que les siennes.
- **Bibliothèques** : Chart.js et jsPDF sont servis par le site lui-même (`js/vendor/`), plus
  par un CDN tiers. Firebase vient de `gstatic.com` (Google), à une version figée.
- **Clé `apiKey` dans `js/config.js`** : publique par conception chez Firebase, ce n'est pas une
  fuite ; la sécurité repose sur les règles.

## 3. Restent ouverts — décisions déjà prises ou à prendre

- **Dépôt public contenant `import-enfants-2025-2026.json`** (noms, dates de naissance, écoles
  de 12 enfants) — voir P1 de `AUDIT-2026-10.md`. **Toujours le point le plus sensible.**
- **Les soldes d'heures et emails des collègues** restent lisibles par toute l'équipe via l'API
  (R4 de septembre).
- **Une employée peut écrire les champs « horaire prévu » de ses propres journées**, et des
  présences à n'importe quelle date (R2 + R3 de septembre) — écarté par l'administration en
  septembre, décision maintenue.

## ⚠️ Action requise
Les corrections F1 et F2 ne protègent rien tant que `firebase/firestore.rules` n'est pas
**publié dans la console Firebase** (Firestore Database → Règles → coller → Publier).
