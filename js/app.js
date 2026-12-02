/* ------------------------------------------------------------------
 * app.js — Interface et logique de l'application.
 * Utilise Store (js/store.js) : fonctionne en mode démo ou cloud.
 * ------------------------------------------------------------------ */

/* Version affichée dans l'entête : permet de vérifier d'un coup d'œil que
 * l'appareil utilise bien la dernière version publiée.
 * ⚠️ À incrémenter à CHAQUE déploiement, en même temps que `CACHE` dans sw.js. */
const APP_VERSION = 'v2026.12.02-1';

let STORE = null, MODE = 'demo', ME = null;
let VIEW = 'sheet';
let SEL_EMP = null;                 // employée sélectionnée (vue admin)
let APPLYING = false;               // garde anti-réentrance du pré-remplissage (feuille)
let APPLYING_KIDS = false;          // garde anti-réentrance du pré-encodage des présences enfants
let APPLYING_BENEVOLES = false;     // même garde, pour le pré-encodage des présences bénévoles
let CHART = null;                   // instance Chart.js courante (détruite avant réutilisation)
const PREFILLED_KIDS = new Set();   // mois déjà pré-encodés cette session (anti-boucle)
const PREFILLED_BENEVOLES = new Set(); // idem, pour les bénévoles
const PREFILLED_SHEETS = new Set(); // feuilles déjà pré-remplies cette session (anti-boucle)
let CUR = (() => { const d = new Date(); return { y: d.getFullYear(), m: d.getMonth() + 1 }; })();

/* Le système démarre en AOÛT 2026 : aucun mois antérieur n'est accessible, et
 * rien de ce qui précède n'entre dans les calculs. Ce qui a été presté avant
 * est repris une seule fois via le « solde de départ » de chaque employée
 * (onglet Utilisateurs), et non mois par mois. */
const MIN_YM = { y: 2026, m: 8 };
// (`pad` est défini plus bas : on formate ici sans l'utiliser.)
const MIN_ISO = `${MIN_YM.y}-${String(MIN_YM.m).padStart(2, '0')}-01`;
/* Premier jour d'accueil des enfants. Aucun enfant n'est présent le 23 août 2026
 * ni avant : ces jours ne sont ni pré-encodés, ni encodables, et ils n'entrent
 * pas dans les statistiques (sinon la moyenne serait faussée par des jours
 * d'ouverture fictifs). */
const KIDS_MIN_ISO = '2026-08-24';
// Formaté une seule fois : l'infobulle « aucun accueil avant… » est posée sur
// chaque cellule de la grille (près de 700 par mois), ce qui rappelait ce
// formatage autant de fois pour une valeur qui ne change jamais.
const KIDS_MIN_LISIBLE = new Date(KIDS_MIN_ISO).toLocaleDateString('fr-FR');
/* ---- Année scolaire : du 1er août au 31 juillet ----
 * Les statistiques et les critères d'agrément portent sur l'année SCOLAIRE,
 * pas sur l'année civile : le dossier d'agrément se raisonne en septembre-juin,
 * et couper au 31 décembre séparait en deux un même cycle d'accueil. */
const anneeScolaireDe = (y, m) => (m >= 8 ? y : y - 1);
const debutAnnee   = (a) => `${a}-08-01`;
const finAnnee     = (a) => `${a + 1}-07-31`;
const libelleAnnee = (a) => `${a}-${a + 1}`;
// Mois dans l'ordre scolaire, avec l'année civile à laquelle chacun appartient.
const moisAnnee = (a) => [8, 9, 10, 11, 12, 1, 2, 3, 4, 5, 6, 7]
  .map((m) => ({ m, y: m >= 8 ? a : a + 1 }));

const ymNum = (y, m) => y * 12 + (m - 1);
/* Borne HAUTE : juin, fin de l'année scolaire en cours. Sans elle, le bouton ▶
 * n'avait aucune limite — quatorze clics menaient à octobre 2027, où le
 * pré-encodage écrivait des présences plus d'un an à l'avance. De juillet à
 * décembre, l'année scolaire en cours se termine en juin de l'année suivante. */
/* ANNEE = année scolaire OUVERTE, décidée par l'administration (bouton
 * « Nouvelle année ») et mémorisée côté serveur, pas déduite de l'horloge :
 * une année ne se clôture pas toute seule un 31 juillet à minuit, elle se
 * clôture quand l'administration a fini de la vérifier. */
let ANNEE = MIN_YM.y;              // année scolaire ouverte (2026 = 2026-2027)
let ANNEE_VUE = MIN_YM.y;          // année scolaire affichée (peut être passée)

// Bornes de navigation : l'année AFFICHÉE, jamais avant la mise en service ni
// après la fin de l'année ouverte.
const borneBasse = () => {
  const d = { y: ANNEE_VUE, m: 8 };
  return ymNum(d.y, d.m) < ymNum(MIN_YM.y, MIN_YM.m) ? { ...MIN_YM } : d;
};
const borneHaute = () => ({ y: ANNEE_VUE + 1, m: 7 });
const atOrBeforeMin = () => ymNum(CUR.y, CUR.m) <= ymNum(borneBasse().y, borneBasse().m);
const atOrAfterMax = () => ymNum(CUR.y, CUR.m) >= ymNum(borneHaute().y, borneHaute().m);
function clampMonth() {
  const bas = borneBasse(), haut = borneHaute();
  if (ymNum(CUR.y, CUR.m) < ymNum(bas.y, bas.m)) { CUR.y = bas.y; CUR.m = bas.m; return; }
  if (ymNum(CUR.y, CUR.m) > ymNum(haut.y, haut.m)) { CUR.y = haut.y; CUR.m = haut.m; }
}
// Une année scolaire close n'est plus modifiable par les employées.
const anneeClose = () => ANNEE_VUE < ANNEE;
// L'année ouverte est terminée : l'administration doit ouvrir la suivante.
const anneeAEcheance = () => todayISO() > finAnnee(ANNEE);
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
/* Mode « en ligne » (données partagées + envoi d'emails de réinitialisation). */
const isCloud = () => MODE === 'firebase';
/* Échappe un texte avant de l'insérer dans du HTML.
 * Le risque n'est pas l'administratrice qui tape son propre texte, mais un
 * fichier de sauvegarde corrompu ou d'origine incertaine : `importAll` écrit
 * les noms tels quels, et ils repartent ensuite dans le DOM. Un nom contenant
 * « < » cassait l'affichage ; il s'affiche maintenant littéralement. */
const echapper = (v) => String(v == null ? '' : v)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/* ---------------- Helpers temps ---------------- */
const pad = (n) => String(n).padStart(2, '0');
const daysInMonth = (y, m) => new Date(y, m, 0).getDate();
const monthName = (y, m) => new Date(y, m - 1, 1).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' });
const DOW = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];

/* Implantations scolaires (critère d'agrément : au moins deux, dont les principales). */
const SCHOOLS = ['Saint-Remacle', 'ARAHF'];
// Même liste, sous le nom qu'elle porte dans les critères d'agrément. Écrite une
// seule fois : dupliquée, ajouter une implantation dans l'une laissait l'autre
// en arrière, et le critère d'agrément devenait faux sans prévenir.
const REQUIRED_SCHOOLS = SCHOOLS;

/* Responsables à contacter pour toute correction d'une fiche enfant.
 * Les employées ne modifient pas ces fiches : elles signalent le changement. */
const ADMINS_CONTACT = 'Stéphanie Lejeune ou PIELTAIN Cédric';

/* Statuts de présence d'un enfant. Un enregistrement ancien, sans statut,
 * vaut « présent » (c'était le seul état possible à l'origine). */
const PRES_ETATS = {
  present:     { sym: '✓', cls: 'pres-p',  mot: 'présent' },
  absent:      { sym: '✗', cls: 'pres-a',  mot: 'absence justifiée' },
  unjustified: { sym: '!', cls: 'pres-nj', mot: 'absence injustifiée' },
};
// Enchaînement au clic : vide → présent → absence justifiée → injustifiée → vide.
const PRES_SUIVANT = { undefined: 'present', present: 'absent', absent: 'unjustified', unjustified: null };
const statutDe = (a) => (!a.status || a.status === 'present') ? 'present'
  : (a.status === 'unjustified' ? 'unjustified' : 'absent');

/* Nom affiché d'un enfant : « DUPONT Victor ». Défini au niveau global — il
 * sert aussi bien à la grille qu'à l'export PDF de la fiche. */
const kidLabel = (k) => `${k.last_name ? k.last_name.toUpperCase() + ' ' : ''}${k.first_name || ''}`.trim();

/* Statuts de présence d'un bénévole — deux états seulement (pas de nuance
 * « justifiée / injustifiée » comme pour les enfants : on veut juste savoir
 * si le bénévole était là son jour habituel). */
const BEN_ETATS = {
  present: { sym: '✓', cls: 'pres-p', mot: 'présent' },
  absent:  { sym: '✗', cls: 'pres-a', mot: 'absent' },
};
const BEN_SUIVANT = { undefined: 'present', present: 'absent', absent: null };
const benevoleLabel = (b) => `${b.last_name ? b.last_name.toUpperCase() + ' ' : ''}${b.first_name || ''}`.trim();

/* Pastille d'initiales devant chaque enfant : repère visuel qui aide à
 * retrouver sa ligne dans une grille de 31 colonnes. La couleur est tirée du
 * nom, donc stable d'un mois à l'autre et d'un appareil à l'autre. */
const AVATAR_COLORS = ['#34568b', '#7d5ba6', '#2f7d4f', '#c07a1e', '#b23a3a', '#2a7d8c', '#8a1f1f', '#4a6fa5'];
function avatarColor(nom) {
  let h = 0;
  for (let i = 0; i < nom.length; i++) h = (h * 31 + nom.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}
function initials(k) {
  const a = (k.last_name || k.first_name || '?').trim()[0] || '?';
  const b = (k.first_name || '').trim()[0] || '';
  return (a + b).toUpperCase();
}

/* Année scolaire suivie par l'enfant (colonne « Année » de l'horaire papier). */
const GRADES = ['M1', 'M2', 'M3', '1re', '2e', '3e', '4e', '5e', '6e'];
function gradeOptions(value) {
  const opts = ['<option value="">— non précisée —</option>']
    .concat(GRADES.map((g) => `<option value="${g}"${g === value ? ' selected' : ''}>${g}</option>`));
  if (value && !GRADES.includes(value)) opts.push(`<option value="${value}" selected>${value}</option>`);
  return opts.join('');
}
function schoolOptions(value) {
  const opts = ['<option value="">— non précisé —</option>']
    .concat(SCHOOLS.map((s) => `<option value="${s}"${s === value ? ' selected' : ''}>${s}</option>`));
  // Conserve une valeur personnalisée éventuelle (ex. import).
  if (value && !SCHOOLS.includes(value)) opts.push(`<option value="${value}" selected>${value}</option>`);
  return opts.join('');
}
// Âge (en années) à une date donnée, depuis une date de naissance "AAAA-MM-JJ".
function ageAt(birthdate, dateISO) {
  if (!birthdate || !dateISO) return null;
  const b = new Date(birthdate), d = new Date(dateISO);
  if (isNaN(b) || isNaN(d)) return null;
  let a = d.getFullYear() - b.getFullYear();
  const m = d.getMonth() - b.getMonth();
  if (m < 0 || (m === 0 && d.getDate() < b.getDate())) a--;
  return a;
}
// Numéro de semaine ISO (pour compter les semaines d'ouverture).
function isoWeekKey(dateISO) {
  const d = new Date(dateISO); if (isNaN(d)) return dateISO;
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((t - yearStart) / 86400000) + 1) / 7);
  return `${t.getUTCFullYear()}-S${String(week).padStart(2, '0')}`;
}

/* Encodage par heure de début/fin — menu déroulant limité aux quarts d'heure. */
function timeToMin(t) { if (!t) return null; const [h, m] = t.split(':').map(Number); return h * 60 + m; }
function minToTime(min) { return `${pad(Math.floor(min / 60))}:${pad(min % 60)}`; }
// Liste des heures autorisées : uniquement les quarts d'heure (minutes 00/15/30/45).
const TIME_LIST = (() => { const o = []; for (let m = 6 * 60; m <= 21 * 60; m += 15) o.push(minToTime(m)); return o; })();
// Chaîne d'options construite UNE seule fois (la feuille du mois affiche ~140
// menus de 61 options : la reconstruire à chaque fois coûtait cher au rendu).
const TIME_OPTIONS_BASE = '<option value="">--:--</option>' +
  TIME_LIST.map((t) => `<option value="${t}">${t}</option>`).join('');
function timeOptionsHTML(value) {
  if (!value) return TIME_OPTIONS_BASE;
  return TIME_OPTIONS_BASE.replace(`<option value="${value}">`, `<option value="${value}" selected>`);
}

/* Menus d'heures REMPLIS À LA DEMANDE.
 * Au départ un menu ne contient QUE sa valeur affichée ; ses 61 options ne sont
 * créées qu'au premier clic (ou à la tabulation) dessus. Sans cela la feuille du
 * mois fabriquait ~8 500 balises <option> à CHAQUE affichage — d'où les saccades
 * au changement de mois ou d'employée. Avec ce remplissage différé il en reste
 * moins de 150 : le rendu est plusieurs fois plus rapide, et l'utilisation reste
 * strictement identique (menu déroulant natif, mêmes heures). */
function timeStubHTML(value) {
  return value ? `<option value="${value}" selected>${value}</option>` : '<option value="">--:--</option>';
}
function hydrateTimeSelect(sel) {
  if (!sel || sel.dataset.full) return;
  const v = sel.value;
  sel.dataset.full = '1';
  sel.innerHTML = timeOptionsHTML(v);
  /* `sel.value = v` échouerait pour une heure absente de TIME_LIST — 14:07 venu
   * d'un import, d'une ancienne saisie ou d'une restauration : le menu se
   * vidait, et la donnée réelle disparaissait au simple fait de l'ouvrir.
   * setTimeValue ajoute l'option manquante, comme il le fait déjà ailleurs. */
  setTimeValue(sel, v);
}
// Affecte une valeur par programme, même si le menu n'est pas encore rempli.
function setTimeValue(sel, v) {
  if (!sel) return;
  v = v || '';
  if (v && ![...sel.options].some((o) => o.value === v)) sel.add(new Option(v, v));
  sel.value = v;
}
// Délégation posée UNE seule fois sur #app (survit aux re-rendus innerHTML).
function wireLazyTimes() {
  const app = document.getElementById('app');
  if (!app || app.dataset.lazyWired) return;
  app.dataset.lazyWired = '1';
  const hyd = (ev) => {
    const t = ev.target;
    if (!t || !t.closest) return;
    hydrateTimeSelect(t.closest('select.time'));
    hydrateBreakSelect(t.closest('select.brk'));
  };
  ['pointerdown', 'focusin', 'keydown'].forEach((e) => app.addEventListener(e, hyd, true));
}
function timeSelect(k, date, value, disabled) {
  return `<select class="cell time" data-k="${k}" data-date="${date}" ${disabled ? 'disabled' : ''}>${timeStubHTML(value || '')}</select>`;
}
// Heures PRÉVUES : durée définie par l'admin via heure de début/fin prévue.
function plannedMinutes(e) {
  const s = timeToMin(e.planned_start), f = timeToMin(e.planned_end);
  if (s != null && f != null) return Math.max(0, f - s);
  return e.planned_minutes || 0; // compat anciennes données
}
/* Temps de midi : pause NON comptée dans les prestations. En temps normal il
 * n'y en a pas ; certains jours seulement, l'employée prend une pause qui ne
 * doit pas être payée. On la déduit donc des heures prestées.
 * Choix limité aux quarts d'heure, jusqu'à 6 h, comme le reste de la feuille :
 * une interruption longue en milieu de journée doit pouvoir être encodée ici,
 * sinon il ne reste qu'à trafiquer l'horaire réel — ce qui réclamerait alors une
 * justification écrite pour un écart parfaitement normal. */
const BREAK_LIST = (() => { const o = []; for (let m = 0; m <= 6 * 60; m += 15) o.push(m); return o; })();
const breakMinutes = (e) => Math.max(0, Number(e && e.break_minutes) || 0);
function fmtBreak(min) { return !min ? '—' : (min < 60 ? `${min} min` : fmtHM(min)); }
function breakOptionsHTML(v) {
  return BREAK_LIST.concat(BREAK_LIST.includes(v) ? [] : [v])
    .sort((a, b) => a - b)
    .map((m) => `<option value="${m}"${m === v ? ' selected' : ''}>${fmtBreak(m)}</option>`).join('');
}
/* Rempli à la demande, comme les menus d'heures (voir hydrateTimeSelect).
 * En passant de 2 h à 6 h le menu est passé de 9 à 25 choix : posés d'emblée sur
 * chaque jour du mois, cela ajoutait ~500 balises <option> à chaque affichage de
 * la feuille — exactement ce que le remplissage différé des heures avait supprimé.
 * Au repos le menu ne contient donc que sa valeur ; ses 25 choix arrivent au
 * premier clic (ou à la tabulation). */
function breakSelect(date, value, disabled) {
  const v = Math.max(0, Number(value) || 0);
  return `<select class="cell brk${v ? ' brk-on' : ''}" data-k="break_minutes" data-date="${date}" ${disabled ? 'disabled' : ''}><option value="${v}" selected>${fmtBreak(v)}</option></select>`;
}
function hydrateBreakSelect(sel) {
  if (!sel || sel.dataset.full) return;
  const v = Math.max(0, Number(sel.value) || 0);
  sel.dataset.full = '1';
  sel.innerHTML = breakOptionsHTML(v);
  sel.value = String(v);
}
// Heures ENCODÉES, avant déduction du temps de midi.
function grossWorked(e) {
  const s = timeToMin(e.start_time), f = timeToMin(e.end_time);
  if (s != null && f != null) return Math.max(0, f - s);
  if (!e.worked_touched) return plannedMinutes(e);
  return e.worked_minutes || 0;
}
// Heures PRESTÉES effectives : les heures encodées, moins le temps de midi.
/* Journées non ordinaires. « Récupération » consomme des heures du solde ;
 * « Congé » et « Maladie » comptent comme prestées, le solde ne bouge pas. */
const JOUR_TYPES = { recup: 'Récupération', conge: 'Congé', maladie: 'Maladie' };
const JOUR_COURTS = { recup: 'Récup.', conge: 'Congé', maladie: 'Maladie' };
const estJourType = (e) => !!(e && JOUR_TYPES[e.jour_type]);

/* Le type de journée l'emporte sur les heures encodées : une journée récupérée
 * vaut 0 h quoi qu'il y ait dans les menus, un congé vaut la durée prévue.
 * Avant, une journée entière récupérée était INENCODABLE : effacer les deux
 * heures la faisait compter comme entièrement prestée. */
function effectiveWorked(e) {
  if (e.jour_type === 'recup') return 0;
  if (e.jour_type === 'conge' || e.jour_type === 'maladie') return plannedMinutes(e);
  return Math.max(0, grossWorked(e) - breakMinutes(e));
}
/* Écart qui doit être JUSTIFIÉ par écrit : celui qui subsiste une fois le temps
 * de midi mis de côté. Une pause encodée explique déjà l'écart qu'elle crée —
 * demander en plus une phrase serait redondant. Seule une différence entre
 * l'horaire prévu et l'horaire réellement encodé appelle une explication. */
function deltaAJustifier(e) {
  // Une journée typée porte déjà sa raison : ne pas réclamer en plus une phrase.
  if (estJourType(e)) return 0;
  return grossWorked(e) - plannedMinutes(e);
}
// Menu du type de journée, dans la colonne « Journée ».
/* Un motif posé un jour SANS horaire prévu ne change rien au solde : la
 * journée vaut 0 h prévue, 0 h prestée. Une récupération y paraît prise alors
 * qu'elle ne coûte rien (cas réel : jours de congé scolaire sans horaire). On le
 * signale, sur la ligne et au-dessus du tableau. */
const typeSansPrevu = (e) => estJourType(e) && !plannedMinutes(e);
const TITRE_SANS_PREVU = "Aucun horaire prévu ce jour-là : ce motif ne change rien au solde.";
function jourTypeSelect(date, value, disabled, sansPrevu) {
  const v = JOUR_TYPES[value] ? value : '';
  const opts = ['', 'recup', 'conge', 'maladie']
    .map((k) => `<option value="${k}"${k === v ? ' selected' : ''}>${k ? JOUR_COURTS[k] : '—'}</option>`).join('');
  return `<select class="cell jtype${v ? ' jtype-on' : ''}${sansPrevu ? ' err' : ''}" data-k="jour_type" data-date="${date}" ${disabled ? 'disabled' : ''}${sansPrevu ? ` title="${TITRE_SANS_PREVU}"` : ''}>${opts}</select>`;
}
function fmtHM(min) {
  const sign = min < 0 ? '-' : '';
  min = Math.abs(Math.round(min));
  return `${sign}${Math.floor(min / 60)}h${pad(min % 60)}`;
}
// Écart signé : « + » explicite pour le positif (indice non basé uniquement sur la couleur).
function fmtDelta(min) { return !min ? '—' : (min > 0 ? '+' : '') + fmtHM(min); }
/* Lit une durée saisie à la main : « 12h30 », « 12:30 », « 12h », « 12 »,
 * précédée au besoin de « - » pour des heures à récupérer. Renvoie des minutes,
 * ou null si la saisie n'est pas exploitable (on préfère refuser que deviner).
 * Les décimales sont volontairement rejetées : « 12.30 » voudrait dire 12h18
 * pour l'ordinateur et 12h30 pour l'utilisatrice. */
function parseHM(txt) {
  const s = String(txt == null ? '' : txt).trim().replace(/\s+/g, '');
  if (!s || s === '-' || s === '+') return 0;
  const m = s.match(/^([+-]?)(\d{1,3})(?:[h:](\d{1,2})?)?$/i);
  if (!m) return null;
  const min = Number(m[3] || 0);
  if (min > 59) return null;
  const total = Number(m[2]) * 60 + min;
  return m[1] === '-' ? -total : total;
}
function toast(msg, kind = 'ok') {
  const t = document.getElementById('toast');
  t.textContent = msg; t.className = 'toast ' + kind; t.style.display = 'block';
  clearTimeout(t._t); t._t = setTimeout(() => (t.style.display = 'none'), 3000);
}

/* ---------------- Téléchargement de fichiers (sans dépendance) ---------------- */
function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type: type || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; document.body.appendChild(a); a.click();
  a.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// Transforme un tableau de lignes (tableaux) en CSV (séparateur « ; » pour Excel FR).
function toCSV(rows) {
  const esc = (v) => {
    let s = v == null ? '' : String(v);
    /* Une cellule qui commence par = ou @ (ou + / - suivi d'autre chose qu'une
     * durée comme « -3h15 ») est exécutée comme une FORMULE par Excel. Le motif d'écart
     * est tapé par l'employé(e) et le CSV ouvert par l'administration : on
     * neutralise par une apostrophe, que le tableur n'affiche pas. */
    if (/^[=@\t\r]/.test(s) || /^[+-](?![\d\s:h]*$)/.test(s)) s = "'" + s;
    return /[";\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return '﻿' + rows.map((r) => r.map(esc).join(';')).join('\r\n'); // BOM = accents OK dans Excel
}
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
// Sauvegarde complète (JSON) — partagée par la carte « Données » et le bouton 💾 de l'entête.
async function backupJSON() {
  try {
    const data = await STORE.exportAll();
    const nom = `edd-sauvegarde_${todayISO()}.json`;
    downloadFile(nom, JSON.stringify(data, null, 2), 'application/json');
    toast(`Sauvegarde téléchargée : ${nom} (dossier Téléchargements)`);
  } catch (e) { toast('Export impossible : ' + e.message, 'error'); }
}

/* ================================================================
 * Chargement À LA DEMANDE des bibliothèques d'affichage
 * ----------------------------------------------------------------
 * Chart.js (70 Ko) et jsPDF + autoTable (127 Ko) pèsent 194 Ko compressés à
 * elles seules, et ne servent QU'À l'onglet Statistiques et aux boutons
 * « Export PDF ». Chargées au démarrage comme avant, elles retardaient le
 * premier affichage d'environ une seconde à chaque ouverture de l'application,
 * y compris pour une éducatrice qui ne fait qu'encoder ses présences.
 * On les télécharge donc au moment où elles servent réellement.
 *
 * Les replis existants (« Graphique indisponible », impression navigateur)
 * restent en place et prennent le relais si le chargement échoue malgré tout.
 * ================================================================ */
/* Bibliothèques HÉBERGÉES AVEC L'APPLICATION (dossier js/vendor), et non plus
 * demandées à un CDN au moment du clic. Mesuré en octobre : quand
 * cdn.jsdelivr.net était bloqué (filtre réseau, bloqueur de publicité) AUCUN
 * PDF ne sortait, 5 fois sur 5 ; quand il était lent, le PDF arrivait après
 * 12 s, hors de l'activation utilisateur, et Chrome le classait en
 * téléchargement « automatique » — le suivant déclenchait « Ce site tente de
 * télécharger plusieurs fichiers », et un refus bloquait ensuite tout en silence.
 * Mêmes bibliothèques, mêmes versions qu'avant (licence MIT), fichiers copiés tels
 * que publiés : seule l'adresse change. La version figure dans le NOM du fichier :
 * le service worker sert ces fichiers « cache d'abord » sur leur adresse exacte,
 * une montée de version doit donc changer l'adresse. */
const CDN = {
  chart:     'js/vendor/chart-4.5.1.umd.min.js',
  jspdf:     'js/vendor/jspdf-2.5.1.umd.min.js',
  autotable: 'js/vendor/jspdf.plugin.autotable-3.8.2.min.js',
};
// On mémorise la PROMESSE : deux clics rapprochés ne téléchargent qu'une fois.
const SCRIPTS = new Map();
function chargerScript(url) {
  if (SCRIPTS.has(url)) return SCRIPTS.get(url);
  const p = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = url; el.async = true;
    el.onload = () => resolve();
    el.onerror = () => reject(new Error('Téléchargement impossible : ' + url));
    document.head.appendChild(el);
  }).catch((e) => { SCRIPTS.delete(url); throw e; });   // un échec doit pouvoir être retenté
  SCRIPTS.set(url, p);
  return p;
}
// Renvoient `false` si la bibliothèque reste indisponible : l'appelant bascule
// alors sur son repli, comme il le faisait déjà quand le CDN était injoignable.
async function assurerChart() {
  if (window.Chart) return true;
  try { await chargerScript(CDN.chart); }
  catch (e) { console.warn('[chart]', e.message); }
  return !!window.Chart;
}
async function assurerPdf() {
  if (window.jspdf && window.jspdf.jsPDF) return true;
  try {
    await chargerScript(CDN.jspdf);
    await chargerScript(CDN.autotable);   // le plugin s'accroche à jsPDF : il vient APRÈS
  } catch (e) { console.warn('[jspdf]', e.message); }
  return !!(window.jspdf && window.jspdf.jsPDF);
}
// Les exports PDF partent d'un clic, hors du cycle de rendu : on réutilise la
// barre de chargement existante pour que l'attente du téléchargement se voie.
async function avecBarre(travail) {
  const bar = document.getElementById('loadbar');
  if (bar) bar.classList.add('on');
  try { return await travail(); }
  finally { if (bar) bar.classList.remove('on'); }
}
/* Enregistre le PDF et DIT ce qui vient d'être téléchargé : les boutons
 * s'appelaient tous « Export PDF », et rien n'indiquait ensuite quel fichier
 * était arrivé, ni où. */
function enregistrerPdf(doc, nom) {
  doc.save(nom);
  toast(`PDF téléchargé : ${nom} (dossier Téléchargements)`);
}
/* Repli d'impression quand jsPDF reste indisponible. Il ouvrait une NOUVELLE
 * FENÊTRE après un `await` : hors de l'activation utilisateur, Chrome la bloquait
 * comme pop-up (« Impression bloquée par le navigateur »). On écrit désormais le
 * document dans un cadre invisible de la page et on lance l'impression de ce
 * cadre : aucun bloqueur de fenêtres surgissantes ne s'en mêle. */
function feuilleImpression() {
  const cadre = document.createElement('iframe');
  cadre.setAttribute('aria-hidden', 'true');
  cadre.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  document.body.appendChild(cadre);
  const d = cadre.contentWindow.document;
  d.open();
  return {
    document: d,
    async imprimer() {
      d.close();
      // Le logo doit être chargé, sinon il manque sur la page imprimée.
      await Promise.all([...d.images].map((i) => (i.complete ? null
        : new Promise((ok) => { i.onload = i.onerror = ok; }))));
      cadre.contentWindow.focus();
      cadre.contentWindow.print();
      setTimeout(() => cadre.remove(), 60000);   // laissé le temps de la boîte d'impression
    },
  };
}

/* Relit l'année scolaire ouverte (réglage partagé). Par défaut : la première. */
async function chargerAnnee({ replacer = true } = {}) {
  let a = MIN_YM.y;
  try { a = Number((await STORE.getReglages()).annee_scolaire) || MIN_YM.y; }
  catch (e) { console.warn('[annee]', e && e.message); }
  ANNEE = Math.max(MIN_YM.y, a);
  /* Au démarrage et à l'ouverture d'une année, on se place sur l'année ouverte :
   * conserver l'année précédemment affichée paraissait plus courtois, mais au
   * démarrage cette valeur vaut encore la première année, et l'application
   * s'ouvrait alors sur une année close sans que personne l'ait demandé.
   * En revanche, sur une simple mise à jour temps réel (`replacer: false`), on
   * ne déplace personne : quelqu'un qui consulte une année passée doit y
   * rester. On corrige seulement une année devenue impossible. */
  if (replacer || ANNEE_VUE > ANNEE || ANNEE_VUE < MIN_YM.y) ANNEE_VUE = ANNEE;
  clampMonth();
}

/* ---------------- Dates de contrat ----------------
 * Facultatives (AAAA-MM-JJ). Une employée engagée en cours d'année n'a rien à
 * encoder avant son premier jour, ni après une fin de contrat : ces jours ne
 * sont ni pré-remplis, ni modifiables, ni comptés. Sans date : aucune limite. */
const horsContrat = (prof, iso) => !!prof && (
  (!!prof.contrat_debut && iso < prof.contrat_debut) || (!!prof.contrat_fin && iso > prof.contrat_fin));
const dateLongue = (iso) => new Date(`${iso}T12:00:00`)
  .toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }).replace(/^1 /, '1er ');
function contratLibelle(prof) {
  if (!prof) return '';
  const { contrat_debut: d, contrat_fin: f } = prof;
  if (d && f) return `du ${dateLongue(d)} au ${dateLongue(f)}`;
  if (d) return `à partir du ${dateLongue(d)}`;
  if (f) return `jusqu'au ${dateLongue(f)}`;
  return '';
}
// Le mois (y, m) contient-il au moins un jour sous contrat ?
function moisSousContrat(prof, y, m) {
  const debut = `${y}-${pad(m)}-01`, fin = `${y}-${pad(m)}-${pad(daysInMonth(y, m))}`;
  return !(prof && ((prof.contrat_debut && fin < prof.contrat_debut) || (prof.contrat_fin && debut > prof.contrat_fin)));
}
const profilDe = async (empId) => (await STORE.listProfiles()).find((x) => x.id === empId);

/* ---------------- Calculs mensuels + solde reporté ---------------- */
// Solde de départ d'une employée : les heures supplémentaires (ou à récupérer)
// accumulées AVANT la mise en service du programme. Saisi une seule fois par
// l'administratrice, il sert de point de départ au tout premier mois.
async function openingMinutes(empId, annee) {
  const p = (await STORE.listProfiles()).find((x) => x.id === empId);
  if (!p) return 0;
  // Première année : le solde saisi une fois par l'administration.
  // Années suivantes : le solde reporté au moment d'ouvrir l'année.
  if (annee === MIN_YM.y) return Number(p.opening_minutes) || 0;
  const report = (p.soldes || {})[String(annee)];
  /* UN REPORT ABSENT N'EST PAS UN REPORT NUL. Les reports sont écrits au moment
   * d'ouvrir l'année, pour les employées actives À CE MOMENT-LÀ. Une employée
   * engagée (ou réactivée) ensuite n'en a donc aucun : son « solde de départ »,
   * saisi par l'administration, était alors purement et simplement ignoré, et sa
   * feuille annonçait un report de 0. Mesuré : 10 h de départ affichées 0h00.
   * Faute de report enregistré, on repart du solde de départ — ce que fait déjà
   * soldeRecalcule. Un report enregistré, même NUL, reste prioritaire : c'est la
   * valeur figée voulue, et `Number(0) || 0` la rendrait indiscernable d'un trou. */
  if (report == null) return Number(p.opening_minutes) || 0;
  return Number(report) || 0;
}
/* Recalcule ce que le solde reporté DEVRAIT valoir au 1er août d'une année,
 * d'après les prestations réellement encodées. Le report enregistré, lui, est
 * figé au moment où l'année a été ouverte : c'est voulu (une valeur stable et
 * vérifiable), mais une correction apportée ensuite à une année close ne
 * remonte pas — d'où le bouton « Recalculer » de l'onglet Utilisateurs.
 * On repart du solde de départ et on ré-additionne année par année : corriger
 * seulement la dernière laisserait un écart ancien figé dans tous les reports. */
async function soldeRecalcule(empId, annee) {
  const prof = (await STORE.listProfiles()).find((x) => x.id === empId);
  if (!prof) return 0;
  let solde = Number(prof.opening_minutes) || 0;          // au 1er août 2026
  if (annee <= MIN_YM.y) return solde;
  const all = await STORE.entriesForEmployee(empId);
  const fin = finAnnee(annee - 1);                        // tout ce qui précède l'année visée
  all.forEach((e) => {
    if (e.entry_date < MIN_ISO || e.entry_date > fin || horsContrat(prof, e.entry_date)) return;
    solde += effectiveWorked(e) - plannedMinutes(e);
  });
  return solde;
}
async function monthSummary(empId, y, m) {
  const annee = anneeScolaireDe(y, m);
  // Début de l'année scolaire du mois demandé : le cumul repart de là, sur le
  // solde reporté. Les prestations des années précédentes sont déjà comprises
  // dans ce solde — les recompter ferait double emploi.
  const depart = debutAnnee(annee) > MIN_ISO ? debutAnnee(annee) : MIN_ISO;
  const [all, prof] = await Promise.all([STORE.entriesForEmployee(empId), profilDe(empId)]);
  const firstOfMonth = `${y}-${pad(m)}-01`;
  let planned = 0, worked = 0, carryIn = await openingMinutes(empId, annee);
  /* Le pré-remplissage écrit le MOIS ENTIER, jours à venir compris : les totaux
   * annoncent donc un mois complet dès son premier jour. L'écart, lui, reste
   * juste (prévu et presté montent ensemble), et c'est lui qui fait le solde —
   * on ne touche donc pas au calcul. On compte seulement, à côté, ce qui est
   * réellement presté à ce jour, pour pouvoir le dire sous les totaux. */
  const auj = todayISO();
  let workedToDate = 0, aVenir = false;
  all.forEach((e) => {
    const w = effectiveWorked(e), p = plannedMinutes(e);
    if (e.entry_date < depart || horsContrat(prof, e.entry_date)) return;
    if (e.entry_date < firstOfMonth) carryIn += (w - p);
    else if (e.entry_date.startsWith(`${y}-${pad(m)}`)) {
      planned += p; worked += w;
      if (e.entry_date <= auj) workedToDate += w; else if (p || w) aVenir = true;
    }
  });
  const delta = worked - planned;
  return { planned, worked, delta, carryIn, closing: carryIn + delta, workedToDate, aVenir };
}

/* ================================================================
 * Raccourci sur l'ordinateur (PWA)
 * ----------------------------------------------------------------
 * Il ne s'agit pas d'une installation classique : le navigateur crée un
 * raccourci qui ouvre le programme dans sa propre fenêtre, sans barre
 * d'adresse. Rien n'est déposé dans « Programmes », et le désinstaller
 * revient à supprimer le raccourci.
 * Chrome et Edge proposent cela via une icône discrète dans la barre
 * d'adresse, que personne ne remarque : d'où ce bouton explicite.
 * ================================================================ */
let INSTALL_PROMPT = null;
const dejaInstalle = () =>
  (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
  || window.navigator.standalone === true;

window.addEventListener('beforeinstallprompt', (ev) => {
  ev.preventDefault();          // on déclenche nous-mêmes, au clic
  INSTALL_PROMPT = ev;
  majBoutonInstaller();
});
window.addEventListener('appinstalled', () => {
  INSTALL_PROMPT = null;
  majBoutonInstaller();
  toast('Raccourci créé. Vous pouvez ouvrir le programme depuis votre bureau.');
});

function majBoutonInstaller() {
  const b = document.getElementById('installBtn');
  if (!b) return;
  // Masqué seulement si le programme tourne DÉJÀ depuis son raccourci.
  b.style.display = dejaInstalle() ? 'none' : '';
}

// Marche à suivre quand le navigateur n'offre pas d'installation automatique.
function marcheASuivreInstallation() {
  const ua = navigator.userAgent;
  if (/Firefox/i.test(ua)) {
    return "Firefox ne crée pas de raccourci automatiquement.\n\n"
      + "Le plus simple : ouvrez ce programme dans Chrome ou Edge, puis cliquez sur « Installer ».\n\n"
      + "Sinon, réduisez la fenêtre et faites glisser l'adresse du site (dans la barre d'adresse) "
      + "vers votre bureau : cela crée un raccourci classique.";
  }
  if (/iPhone|iPad|iPod/i.test(ua)) {
    return "Sur iPhone / iPad :\n\n"
      + "1. Touchez le bouton Partager (le carré avec une flèche vers le haut)\n"
      + "2. Choisissez « Sur l'écran d'accueil »";
  }
  if (/Macintosh/i.test(ua) && /Safari/i.test(ua) && !/Chrome/i.test(ua)) {
    return "Sur Safari (Mac) :\n\nMenu « Fichier » → « Ajouter au Dock ».";
  }
  return "Dans Chrome ou Edge :\n\n"
    + "1. Cliquez sur le menu ⋮ (en haut à droite du navigateur)\n"
    + "2. Choisissez « Installer EDD Jardin Sauvage »\n"
    + "   (parfois rangé sous « Enregistrer et partager » ou « Applications »)\n\n"
    + "Une icône dans la barre d'adresse propose parfois directement l'installation.";
}

async function installerRaccourci() {
  if (dejaInstalle()) { toast('Le programme est déjà ouvert depuis son raccourci.'); return; }
  if (!INSTALL_PROMPT) { alert(marcheASuivreInstallation()); return; }
  try {
    INSTALL_PROMPT.prompt();
    const { outcome } = await INSTALL_PROMPT.userChoice;
    INSTALL_PROMPT = null;
    if (outcome !== 'accepted') toast('Installation annulée — vous pourrez la refaire plus tard.');
  } catch (e) {
    INSTALL_PROMPT = null;
    alert(marcheASuivreInstallation());
  }
}

/* ================================================================
 * Démarrage
 * ================================================================ */
async function boot() {
  const created = await createStore();
  STORE = created.store; MODE = created.mode;
  /* L'année scolaire ouverte n'est PAS lue ici : les règles Firestore refusent
   * toute lecture à un visiteur non identifié, et la session n'est restaurée
   * qu'au `getCurrentUser()` plus bas. Lue trop tôt, la lecture échouait
   * (« Missing or insufficient permissions » dans la console), l'erreur était
   * avalée, et l'année retombait sur sa valeur par défaut : l'application
   * s'ouvrait sur la première année, close, quelle que soit l'année réellement
   * ouverte. Elle est donc lue dans `afterLogin`, une fois connectée. */
  const vEl = document.getElementById('appVersion');
  if (vEl) vEl.textContent = APP_VERSION;
  document.getElementById('modeBadge').textContent = MODE === 'firebase' ? '🔥 Firebase' : '🧪 Démo (local)';
  document.getElementById('modeBadge').className = 'badge ' + (MODE === 'firebase' ? 'validated' : 'pending');

  // Temps réel : re-rendu groupé (debounce) pour éviter les rendus en rafale,
  // et jamais pendant une saisie active (sinon on volerait le focus du champ).
  STORE.onChange(debounce(async () => {
    if (!ME) return;
    const ae = document.activeElement;
    if (ae && /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(ae.tagName) && ae.closest('#app')) return;
    /* L'année scolaire ouverte peut avoir changé depuis le chargement : sans
     * cette relecture, une éducatrice dont l'onglet restait ouvert ne voyait
     * jamais l'année que l'administration venait d'ouvrir — il fallait
     * recharger la page. La lecture est mémorisée, elle ne coûte un aller-retour
     * que si le réglage a réellement changé. */
    await chargerAnnee({ replacer: false });
    render();
  }, 800));

  try {
    ME = await STORE.getCurrentUser();
  } catch (e) {
    // Compte authentifié mais sans fiche dans l'équipe : on le dit, on ne
    // laisse pas une erreur de permission brute à l'écran.
    if (e && e.code === 'non-autorise') { try { await STORE.signOut(); } catch {} return showNonAutorise(e.message); }
    throw e;
  }
  if (ME) await afterLogin(); else renderLogin();
}

async function afterLogin() {
  /* L'annee ouverte doit etre connue AVANT le premier rendu : le mois affiche et
   * les droits en dependent. La liste des employees, elle, ne depend pas de
   * l'annee — elle sert seulement a choisir la feuille ouverte par defaut. Les
   * enchainer faisait payer deux allers-retours l'un apres l'autre au demarrage
   * (~180 ms de trop, mesure sur une capture reelle) ; groupees, on n'en attend
   * plus qu'un. */
  if (ME.role === 'employee') {
    await chargerAnnee();
    SEL_EMP = ME.id;
  } else {
    const [, profs] = await Promise.all([chargerAnnee(), STORE.listProfiles()]);
    const firstEmp = profs.find((p) => p.role === 'employee' && p.active);
    SEL_EMP = firstEmp ? firstEmp.id : ME.id;
  }
  VIEW = 'sheet';
  document.body.dataset.role = ME.role;   // thème couleur : admin=bleu, employée=vert
  /* On MASQUE l'ecran de connexion sans le vider. Il etait auparavant efface du
   * DOM aussitot apres la connexion, pour empecher le telephone de proposer
   * d'enregistrer le mot de passe en boucle — mais cela empechait aussi le
   * navigateur de l'ordinateur de le proposer une seule fois, au bon moment.
   * Avec un vrai formulaire, la proposition arrive a la soumission et n'a plus
   * de raison de se repeter. */
  const loginEl = document.getElementById('login');
  loginEl.style.display = 'none';
  document.getElementById('appShell').style.display = 'block';
  document.getElementById('meName').textContent = ME.full_name + (ME.role === 'admin' ? ' (Admin)' : '');
  // Bouton de sauvegarde rapide dans l'entête (accessible partout) — admin uniquement.
  const backupBtn = document.getElementById('backupBtn');
  if (ME.role === 'admin') { backupBtn.style.display = ''; backupBtn.onclick = () => backupJSON(); }
  else { backupBtn.style.display = 'none'; }
  // Raccourci sur l'ordinateur : proposé à TOUT LE MONDE, employées comprises.
  const installBtn = document.getElementById('installBtn');
  if (installBtn) { installBtn.onclick = () => installerRaccourci(); majBoutonInstaller(); }
  startIdleTimer();   // déconnexion auto après 15 min d'inactivité
  buildNav();
  render();
}

/* ---------------- Connexion ---------------- */
function renderLogin() {
  document.getElementById('appShell').style.display = 'none';
  const el = document.getElementById('login');
  el.style.display = 'flex';
  document.body.removeAttribute('data-role');
  el.innerHTML = `
    <div class="card login-card">
      <img src="assets/logo.png" onerror="this.onerror=null;this.src='assets/logo.svg'" alt="Jardin Sauvage" class="logo-login" />
      <h1>EDD Jardin Sauvage</h1>
      <p class="muted">Gestion des horaires, prestations et présences</p>
      <!-- Un vrai formulaire, avec un bouton « submit » : c'est ce que les
           gestionnaires de mots de passe des navigateurs attendent pour proposer
           d'enregistrer l'identifiant. Sans lui, il fallait retaper son mot de
           passe a chaque connexion — plusieurs fois par jour, la deconnexion
           automatique tombant au bout de 15 minutes. -->
      <form id="loginForm">
        <label for="email">Email</label>
        <input id="email" type="email" autocomplete="username" value="${MODE === 'demo' ? 'admin@ecole.be' : ''}" placeholder="votre email" />
        <label for="pwd">Mot de passe</label>
        <input id="pwd" type="password" autocomplete="current-password" value="${MODE === 'demo' ? 'admin123' : ''}" placeholder="votre mot de passe" />
        <div id="loginMsg"></div>
        <button class="big" id="loginBtn" type="submit">Se connecter</button>
      </form>
      <p class="center" style="margin-top:10px"><a href="#" id="forgotLink" class="muted small">Mot de passe oublié ?</a></p>
      ${MODE === 'demo' ? `<p class="muted small" style="margin-top:6px">
        Mode démo — comptes de test :<br>
        admin@ecole.be / admin123 · flora@ecole.be / flora123 · sarah@ecole.be / sarah123</p>` : ''}
      <p class="muted small" style="margin-top:14px">${APP_VERSION}</p>
    </div>`;
  const loginMsg = (html, kind = 'error') => {
    document.getElementById('loginMsg').innerHTML = `<div class="msg ${kind}">${html}</div>`;
  };
  // Message informatif après une déconnexion automatique pour inactivité.
  try {
    if (sessionStorage.getItem('autoLogout')) {
      sessionStorage.removeItem('autoLogout');
      loginMsg('Vous avez été déconnecté après 15 minutes d\'inactivité. Reconnectez-vous.', 'ok');
    }
  } catch {}
  const go = async () => {
    try {
      ME = await STORE.signIn(document.getElementById('email').value.trim(), document.getElementById('pwd').value);
      await afterLogin();
    } catch (e) { loginMsg(e.message); }
  };
  /* `submit` et non plus `onclick` : la touche Entree fonctionne depuis les deux
   * champs, et le navigateur voit passer une vraie connexion. */
  document.getElementById('loginForm').onsubmit = (e) => { e.preventDefault(); go(); };
  document.getElementById('forgotLink').onclick = async (e) => {
    e.preventDefault();
    const email = document.getElementById('email').value.trim();
    if (!email) { loginMsg('Entrez d\'abord votre email, puis cliquez sur « Mot de passe oublié ».'); return; }
    if (!isCloud()) { loginMsg('La réinitialisation par email est disponible en mode cloud uniquement.'); return; }
    try {
      await STORE.sendPasswordReset(email);
      loginMsg('Un email de réinitialisation a été envoyé à ' + email + ' (pensez à vérifier les spams).', 'ok');
    } catch (err) { loginMsg(err.message); }
  };
}

/* ---------------- Navigation ---------------- */
function buildNav() {
  // L'onglet Statistiques reste réservé à l'administration tant qu'il n'est pas finalisé.
  const items = ME.role === 'admin'
    ? [['sheet', '<span class="ic ic-calendrier" aria-hidden="true"></span> Feuille du mois'], ['recap', '<span class="ic ic-graphique" aria-hidden="true"></span> Récapitulatif'], ['children', '<span class="ic ic-enfant" aria-hidden="true"></span> Enfants'],
       ['benevoles', '<span class="ic ic-main" aria-hidden="true"></span> Bénévoles'], ['stats', '<span class="ic ic-courbe" aria-hidden="true"></span> Statistiques'], ['employees', '<span class="ic ic-personnes" aria-hidden="true"></span> Utilisateurs']]
    : [['sheet', '<span class="ic ic-calendrier" aria-hidden="true"></span> Ma feuille'], ['recap', '<span class="ic ic-graphique" aria-hidden="true"></span> Mon récap'], ['children', '<span class="ic ic-enfant" aria-hidden="true"></span> Enfants'], ['benevoles', '<span class="ic ic-main" aria-hidden="true"></span> Bénévoles']];
  document.getElementById('nav').innerHTML = items.map(
    ([v, l]) => `<button class="navbtn ${v === VIEW ? 'active' : ''}" data-v="${v}">${l}</button>`).join('');
  document.querySelectorAll('.navbtn').forEach((b) => b.onclick = () => { VIEW = b.dataset.v; buildNav(); render(); });
}

/* ---------------- Barre de sélection mois / employée ---------------- */
async function toolbar(showEmployee, actionHTML) {
  let empSel = '';
  if (showEmployee && ME.role === 'admin') {
    const profs = (await STORE.listProfiles()).filter((p) => p.role === 'employee');
    empSel = `<select id="empSel">${profs.map((p) =>
      `<option value="${p.id}" ${p.id === SEL_EMP ? 'selected' : ''}>${echapper(p.full_name)}${p.active ? '' : ' (archivé(e))'}</option>`).join('')}</select>`;
  }
  const now = new Date();
  const onCurrentMonth = CUR.y === now.getFullYear() && CUR.m === now.getMonth() + 1;
  const bas = borneBasse(), haut = borneHaute();
  /* Sélecteur d'année scolaire : n'apparaît QUE s'il existe une année passée.
   * Tant qu'il n'y en a qu'une, il n'aurait rien à proposer et encombrerait la
   * barre — les années passées se consultent « en cas de besoin ». */
  let anneeSel = '';
  if (ANNEE > MIN_YM.y) {
    const options = [];
    for (let a = ANNEE; a >= MIN_YM.y; a--) {
      options.push(`<option value="${a}" ${a === ANNEE_VUE ? 'selected' : ''}>${libelleAnnee(a)}${a < ANNEE ? ' (close)' : ''}</option>`);
    }
    anneeSel = `<select id="anneeSel" title="Année scolaire">${options.join('')}</select>`;
  }
  return `<div class="toolbar">
    <button class="small" id="prevM" ${atOrBeforeMin() ? `disabled title="${monthName(bas.y, bas.m)} = premier mois de l'année"` : ''}><span class="ic ic-precedent" aria-hidden="true"></span></button>
    <strong style="min-width:170px;text-align:center;text-transform:capitalize">${monthName(CUR.y, CUR.m)}</strong>
    <button class="small" id="nextM" ${atOrAfterMax() ? `disabled title="${monthName(haut.y, haut.m)} = dernier mois de l'année"` : ''}><span class="ic ic-suivant" aria-hidden="true"></span></button>
    <button class="small secondaire" id="todayM" ${onCurrentMonth ? 'disabled title="Vous êtes déjà sur le mois en cours"' : 'title="Revenir au mois en cours"'}><span class="ic ic-aujourdhui" aria-hidden="true"></span> Aujourd'hui</button>
    ${anneeSel}
    ${empSel}
    <span style="flex:1"></span>
    ${actionHTML || ''}
  </div>
  ${anneeClose() ? `<div class="msg" style="margin:0 0 12px">📁 Année scolaire <strong>${libelleAnnee(ANNEE_VUE)}</strong> — close, en consultation.
     ${ME.role === 'admin' ? "Vous pouvez encore la corriger ; les employé(e)s n'y ont plus accès en écriture."
                           : 'Cette année n\'est plus modifiable. Contactez l\'administration si une correction est nécessaire.'}</div>` : ''}
  ${(!anneeClose() && anneeAEcheance()) ? `<div class="msg error" style="margin:0 0 12px">📅 L'année scolaire <strong>${libelleAnnee(ANNEE)}</strong> est terminée depuis le ${finAnnee(ANNEE)}.
     ${ME.role === 'admin' ? "Ouvrez l'année suivante dans l'onglet 👥 <strong>Utilisateurs</strong> pour continuer à encoder."
                           : "L'administration doit ouvrir la nouvelle année avant de pouvoir encoder au-delà."}</div>` : ''}`;
}
function wireToolbar() {
  const p = document.getElementById('prevM'), n = document.getElementById('nextM'),
        t = document.getElementById('todayM'), s = document.getElementById('empSel');
  if (p) p.onclick = () => { if (atOrBeforeMin()) return; CUR.m--; if (CUR.m < 1) { CUR.m = 12; CUR.y--; } clampMonth(); render(); };
  if (n) n.onclick = () => { if (atOrAfterMax()) return; CUR.m++; if (CUR.m > 12) { CUR.m = 1; CUR.y++; } clampMonth(); render(); };
  if (t) t.onclick = () => {
    // « Aujourd'hui » ramène aussi sur l'année ouverte : sinon, depuis une année
    // close, le mois courant serait hors bornes et aussitôt ramené à juillet.
    ANNEE_VUE = ANNEE;
    const d = new Date(); CUR.y = d.getFullYear(); CUR.m = d.getMonth() + 1; clampMonth(); render();
  };
  if (s) s.onchange = () => { SEL_EMP = s.value; render(); };
  const a = document.getElementById('anneeSel');
  if (a) a.onchange = () => {
    ANNEE_VUE = Number(a.value);
    // On se place en août, premier mois de l'année choisie.
    CUR.y = ANNEE_VUE; CUR.m = 8; clampMonth(); render();
  };
}

/* ================================================================
 * Rendu principal (avec filet de sécurité : jamais d'écran blanc)
 * ================================================================ */
async function render() {
  const map = { sheet: viewSheet, recap: viewRecap, children: viewChildren, benevoles: viewBenevoles, stats: viewStats, employees: viewEmployees };
  // Libère le graphique avant tout nouveau rendu (il sera recréé par viewStats si besoin) :
  // évite d'accumuler des instances Chart.js orphelines en mémoire.
  if (CHART) { try { CHART.destroy(); } catch {} CHART = null; }
  // Remet à zéro les gestionnaires délégués : chaque vue pose les siens, sinon
  // celui de la feuille resterait actif sous l'onglet Enfants.
  const appEl = document.getElementById('app');
  if (appEl) {
    appEl.onchange = null; appEl.onclick = null;
    /* Trois onglets s'élargissent : Enfants et Bénévoles (31 colonnes de jours)
     * et la Feuille du mois. Mesuré sur ordinateur : avec la largeur de lecture
     * habituelle (1060 px), la feuille et ses 11 colonnes débordaient de 40 px —
     * il fallait la faire défiler pour lire la justification, écrasée à 131 px,
     * alors qu'il restait jusqu'à 860 px d'écran inutilisés de part et d'autre. */
    appEl.classList.toggle('wide', VIEW === 'children' || VIEW === 'benevoles' || VIEW === 'sheet');
  }
  wireLazyTimes();
  majHauteurEntete();
  const bar = document.getElementById('loadbar');
  if (bar) bar.classList.add('on');
  try {
    await (map[VIEW] || viewSheet)();
  } catch (e) {
    console.error('[render:' + VIEW + ']', e);
    showFatal(e && e.message ? e.message : String(e));
  } finally {
    if (bar) bar.classList.remove('on');
  }
}

function showFatal(msg) {
  /* `#app` est à l'intérieur de `#appShell`, masqué tant qu'on n'est pas
   * connecté : une erreur au démarrage s'écrivait donc dans un conteneur
   * INVISIBLE, et l'utilisatrice ne voyait qu'une page blanche. On bascule sur
   * l'écran de connexion, lui toujours affichable, dans ce cas. */
  const shell = document.getElementById('appShell');
  const visible = shell && shell.style.display !== 'none';
  const contenu = `<div class="card">
    <div class="msg error"><strong>Une erreur est survenue.</strong><br>${echapper(msg)}</div>
    <p class="muted small">Vos données sont en sécurité. Réessayez, ou rechargez l'application.</p>
    <button onclick="location.reload()">Recharger</button>
  </div>`;
  if (visible) { document.getElementById('app').innerHTML = contenu; return; }
  const login = document.getElementById('login');
  if (login) { login.style.display = 'flex'; login.innerHTML = `<div class="login-card">${contenu}</div>`; }
}

/* Écran dédié pour un compte authentifié qui n'appartient pas à l'équipe.
 * Ce n'est ni une panne ni une erreur de mot de passe : il n'y a rien à
 * réessayer, il faut que l'administration crée l'accès. */
function showNonAutorise(msg) {
  const shell = document.getElementById('appShell');
  if (shell) shell.style.display = 'none';
  const login = document.getElementById('login');
  if (!login) return;
  login.style.display = 'flex';
  login.innerHTML = `
    <div class="card login-card">
      <img src="assets/logo.png" onerror="this.onerror=null;this.src='assets/logo.svg'" alt="Jardin Sauvage" class="logo-login" />
      <h1>Accès non autorisé</h1>
      <div class="msg error" style="margin-top:14px">${echapper(msg || "Ce compte n'est pas autorisé à utiliser le programme.")}</div>
      <p class="muted small">Les accès sont créés par l'administration : ${ADMINS_CONTACT}.</p>
      <button class="big" id="retourConnexion">Retour à la connexion</button>
      <p class="muted small" style="margin-top:14px">${APP_VERSION}</p>
    </div>`;
  const b = document.getElementById('retourConnexion');
  if (b) b.onclick = () => location.reload();
}

/* Écran dédié quand l'application ne peut pas joindre le serveur au démarrage.
 * Distinct d'une erreur : il n'y a rien à réparer, il faut du réseau. */
function showHorsLigne() {
  const shell = document.getElementById('appShell');
  if (shell) shell.style.display = 'none';
  const login = document.getElementById('login');
  if (!login) return;
  login.style.display = 'flex';
  login.innerHTML = `
    <div class="card login-card">
      <img src="assets/logo.png" onerror="this.onerror=null;this.src='assets/logo.svg'" alt="Jardin Sauvage" class="logo-login" />
      <h1>Connexion Internet requise</h1>
      <p class="muted">Les horaires et les présences sont enregistrés sur le serveur.
        L'application a besoin d'une connexion pour les lire et les enregistrer.</p>
      <div class="msg error" style="margin-top:14px">Aucune connexion détectée.</div>
      <p class="muted small">Vérifiez le wifi ou les données mobiles, puis réessayez.
        Rien n'est perdu : aucune saisie n'est conservée sur l'appareil.</p>
      <button class="big" id="retryBtn">Réessayer</button>
      <p class="muted small" style="margin-top:14px">${APP_VERSION}</p>
    </div>`;
  const b = document.getElementById('retryBtn');
  if (b) b.onclick = () => location.reload();
}

/* ---------------- Vue : Feuille mensuelle (type Excel) ---------------- */
function texteSansPrevu(n) {
  return `${n} jour(s) marqué(s) Récup., Congé ou Maladie sans horaire prévu : sans effet sur le solde. `
    + (ME.role === 'admin'
      ? "Inscrivez l'horaire prévu de ces jours, ou remettez « — » si personne n'était attendu."
      : "Signalez-le à l'administration, qui inscrira l'horaire prévu.");
}
async function viewSheet() {
  const app = document.getElementById('app');
  const empId = SEL_EMP;
  /* Ces quatre lectures ne dependent pas les unes des autres : les enchainer
   * faisait payer quatre allers-retours reseau (100-300 ms chacun) la ou un
   * seul suffit. Groupees, l'onglet s'ouvre en une attente au lieu de quatre. */
  const [month, entries, tpl, editableProf] = await Promise.all([
    STORE.getMonth(empId, CUR.y, CUR.m),
    STORE.entriesForMonth(empId, CUR.y, CUR.m),
    STORE.getTemplate(empId),   // lu aussi par l'employée : il sert au pré-remplissage
    currentEmpProfile(empId),
  ]);

  /* Pré-remplissage automatique du mois à partir de l'horaire type.
   *
   * Deux conditions ont été assouplies, parce que ensemble elles produisaient un
   * mois définitivement bancal (mesuré) :
   *   - il était réservé à l'ADMINISTRATION : une employée qui ouvrait le mois
   *     neuf avant elle ne voyait aucun horaire prévu ;
   *   - il exigeait un mois totalement VIDE : dès qu'elle encodait un seul jour,
   *     le mois cessait d'être vide et n'était plus JAMAIS pré-rempli, même
   *     quand l'administration l'ouvrait ensuite. Résultat à l'écran :
   *     « +4h00 d'écart non justifié » sur une journée parfaitement normale
   *     (l'horaire prévu valant zéro), et tout le mois à ressaisir à la main.
   *
   * Désormais : il suffit qu'AUCUN jour du mois n'ait d'horaire prévu, et
   * l'employée peut le déclencher sur SA propre feuille. Elle ne décide rien :
   * on recopie l'horaire type, que seule l'administration peut définir. Un mois
   * où l'administration a déjà posé des horaires n'est jamais retouché, et les
   * jours déjà modifiés gardent leur horaire réel (voir applyTemplate).
   *
   * Verrou : on ne tente le pré-remplissage qu'UNE fois par mois, par employée et
   * par session. Indispensable : sinon un échec d'écriture (règle serveur, quota,
   * réseau coupé) laisserait le mois vide, et le `render()` de fin relancerait
   * aussitôt viewSheet → pré-remplissage → render()… en boucle, jusqu'à figer
   * l'appareil. Le pré-encodage des présences enfants a la même protection. */
  const sheetKey = `${empId}|${CUR.y}-${pad(CUR.m)}`;
  const aucunHorairePrevu = entries.every((e) => !plannedMinutes(e));
  const peutPreremplir = ME.role === 'admin' || (empId === ME.id && editableProf.active);
  if (peutPreremplir && month.status === 'open' && !anneeClose() && aucunHorairePrevu && templateHasSlots(tpl)
      && !APPLYING && !PREFILLED_SHEETS.has(sheetKey)) {
    PREFILLED_SHEETS.add(sheetKey);   // marqué comme tenté AVANT l'écriture (anti-boucle)
    APPLYING = true;
    try { await applyTemplate(empId, CUR.y, CUR.m, tpl, true); }
    catch (e) { console.error('[auto-prefill]', e); toast('Pré-remplissage impossible : ' + e.message, 'error'); }
    finally { APPLYING = false; }
    return render();
  }

  /* Mois entièrement hors contrat (engagée plus tard, ou partie) : pas de
   * grille vide à remplir, seulement l'explication. */
  if (!moisSousContrat(editableProf, CUR.y, CUR.m)) {
    app.innerHTML = `${await toolbar(true)}
      <div class="card">
        <h2 style="margin:0 0 8px">Feuille mensuelle</h2>
        <div class="msg" id="horsContratMsg">Contrat de <strong>${echapper(editableProf.full_name || '')}</strong>
          ${contratLibelle(editableProf)} : rien à encoder pour ${monthName(CUR.y, CUR.m)}.</div>
      </div>`;
    wireToolbar();
    return;
  }

  const byDate = {}; entries.forEach((e) => (byDate[e.entry_date] = e));
  const dim = daysInMonth(CUR.y, CUR.m);

  /* L'administration garde la main sur une année close (correction d'après
   * coup) ; les employées n'y écrivent plus, comme sur un mois validé. */
  const canEditPlanned = ME.role === 'admin';
  const monthEditable = month.status === 'open' && !anneeClose();
  const canEditWorked = ME.role === 'admin' || (empId === ME.id && monthEditable && editableProf.active);

  const statusBadge = { open: '<span class="badge open">En cours</span>',
    validated: '<span class="badge validated">✓ Validé</span>' }[month.status];

  let rows = '';
  let warnings = 0, sansPrevu = 0;
  for (let d = 1; d <= dim; d++) {
    const date = `${CUR.y}-${pad(CUR.m)}-${pad(d)}`;
    const dow = new Date(CUR.y, CUR.m - 1, d).getDay();
    /* Jour hors contrat : rien à encoder, rien de compté. Aucune cellule
     * modifiable sur la ligne, donc ni sauvegarde ni mise à jour possibles. */
    if (horsContrat(editableProf, date)) {
      rows += `<tr class="hors-contrat${(dow === 0 || dow === 6) ? ' weekend' : ''}">
        <td class="nowrap">${pad(d)}/${pad(CUR.m)}</td><td>${DOW[dow]}</td>
        <td colspan="9" class="small">Hors contrat</td></tr>`;
      continue;
    }
    const e = byDate[date] || { planned_start: '', planned_end: '', start_time: '', end_time: '', worked_touched: false, justification: '' };
    const planned = plannedMinutes(e);
    const worked = effectiveWorked(e);
    const delta = worked - planned;
    const modified = !!e.worked_touched;
    const typeJour = estJourType(e);          // récupération, congé ou maladie
    const needJustif = deltaAJustifier(e) !== 0 && !e.justification;
    if (needJustif) warnings++;
    if (typeSansPrevu(e)) sansPrevu++;
    // Valeurs réelles affichées : par défaut = prévu (pré-remplissage) si non modifié.
    const realStart = e.start_time || (!modified ? (e.planned_start || '') : '');
    const realEnd = e.end_time || (!modified ? (e.planned_end || '') : '');
    const cls = [(dow === 0 || dow === 6) ? 'weekend' : '', modified ? 'modified' : ''].filter(Boolean).join(' ');
    rows += `<tr${cls ? ` class="${cls}"` : ''}>
      <td class="nowrap">${pad(d)}/${pad(CUR.m)}${modified ? ' <span class="dot" title="Jour modifié">●</span>' : ''}</td>
      <td>${DOW[dow]}</td>
      <td class="grp-plan">${timeSelect('planned_start', date, e.planned_start || '', !canEditPlanned)}</td>
      <td class="grp-plan">${timeSelect('planned_end', date, e.planned_end || '', !canEditPlanned)}</td>
      <td class="grp-real">${timeSelect('start_time', date, realStart, !canEditWorked || typeJour)}</td>
      <td class="grp-real">${timeSelect('end_time', date, realEnd, !canEditWorked || typeJour)}</td>
      <td class="grp-real">${breakSelect(date, typeJour ? 0 : e.break_minutes, !canEditWorked || typeJour)}</td>
      <td class="nowrap c-worked"><strong>${worked ? fmtHM(worked) : '—'}</strong></td>
      <td class="c-delta ${delta > 0 ? 'pos' : delta < 0 ? 'neg' : ''}">${fmtDelta(delta)}</td>
      <td class="c-jtype">${jourTypeSelect(date, e.jour_type, !canEditWorked, typeSansPrevu(e))}</td>
      <td class="c-justif"><input class="cell wide ${needJustif ? 'err' : ''}" data-k="justification" data-date="${date}" value="${echapper(e.justification)}" ${canEditWorked ? '' : 'disabled'} placeholder="${needJustif ? 'Justification requise' : ''}"/></td>
    </tr>`;
  }

  const sum = await monthSummary(empId, CUR.y, CUR.m);
  let adminControls = '';
  if (ME.role === 'admin') {
    adminControls = `
      <button class="small" id="tplBtn"><span class="ic ic-horloge" aria-hidden="true"></span> Horaire type</button>
      <button class="small ${month.status === 'validated' ? 'gray' : 'green'}" id="validBtn">
        ${month.status === 'validated' ? '<span class="ic ic-annuler" aria-hidden="true"></span> Repasser en cours' : '✓ Valider le mois'}</button>`;
  }

  app.innerHTML = `${await toolbar(true)}
    ${ME.role === 'admin' ? templateCardHTML(tpl, month) : ''}
    <div class="card">
      <div class="row-between">
        <h2 style="margin:0">Feuille mensuelle ${statusBadge}</h2>
        <div>${adminControls} <button class="small" id="pdfBtn" title="Télécharge en PDF la feuille de prestations de ${echapper((editableProf && editableProf.full_name) || '')} pour ${monthName(CUR.y, CUR.m)}"><span class="ic ic-document" aria-hidden="true"></span> PDF — Prestations de ${echapper((editableProf && editableProf.full_name) || '')}, ${monthName(CUR.y, CUR.m)}</button></div>
      </div>
      <div class="msg error" id="warnBanner" ${warnings ? '' : 'style="display:none"'}>${warnings} jour(s) avec un écart non justifié.</div>
      <div class="msg error" id="sansPrevuBanner" ${sansPrevu ? '' : 'style="display:none"'}>${texteSansPrevu(sansPrevu)}</div>
      ${!monthEditable && empId === ME.id && ME.role === 'employee'
        ? '<div class="msg">Ce mois est validé : vous ne pouvez plus le modifier. Contactez l\'administrateur si besoin.</div>' : ''}
      <div class="table-wrap">
        <table class="grid" id="sheetTable">
          <thead>
            <tr>
              <th rowspan="2">Date</th><th rowspan="2">Jour</th>
              <th colspan="2" class="grp-plan-h">Horaire prévu (admin)</th>
              <th colspan="3" class="grp-real-h">Horaire réel</th>
              <th rowspan="2">Presté</th><th rowspan="2">Écart</th>
              <th rowspan="2" title="Journée entière récupérée, en congé ou de maladie">Journée</th>
              <th rowspan="2">Justification</th>
            </tr>
            <tr>
              <th class="grp-plan-h">Début</th><th class="grp-plan-h">Fin</th>
              <th class="grp-real-h">Début</th><th class="grp-real-h">Fin</th>
              <th class="grp-real-h" title="Pause de midi non comptée dans les heures prestées">Midi</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <div class="stat-grid" style="margin-top:16px">
        <div class="stat"><div class="num" id="tPlanned">${fmtHM(sum.planned)}</div><div class="lbl">Total prévu</div></div>
        <div class="stat"><div class="num" id="tWorked">${fmtHM(sum.worked)}</div><div class="lbl">Total presté</div></div>
        <div class="stat"><div class="num ${sum.delta >= 0 ? 'pos' : 'neg'}" id="tDelta">${fmtDelta(sum.delta)}</div><div class="lbl">Écart du mois</div></div>
        <div class="stat"><div class="num" id="tCarry">${fmtHM(sum.carryIn)}</div><div class="lbl">Solde reporté</div></div>
        <div class="stat"><div class="num ${sum.closing >= 0 ? 'pos' : 'neg'}" id="tClosing">${fmtHM(sum.closing)}</div><div class="lbl">Solde cumulé</div></div>
      </div>
      ${sum.aVenir ? `<p class="muted small" style="margin-top:10px">
        ⏳ <strong>Jours à venir compris</strong> dans les totaux ci-dessus : ils sont comptés à
        l'horaire prévu tant qu'ils n'ont pas eu lieu. Réellement presté au ${new Date().toLocaleDateString('fr-FR')} :
        <strong>${fmtHM(sum.workedToDate)}</strong>.
      </p>` : ''}
      <p class="muted small">
        <span class="legend"><span class="sw grp-plan-h"></span> Horaire prévu (défini par l'admin)</span>
        <span class="legend"><span class="sw grp-real-h"></span> Horaire réel (encodé par l'employé(e))</span>
        <span class="legend"><span class="dot">●</span> jour modifié</span>
        <span class="legend"><span class="pos">▲ vert = heures supplémentaires</span> / <span class="neg">▼ rouge = heures récupérées</span></span><br>
        Heures par tranches de 15 min. Enregistrement automatique.<br>
        Colonne <strong>Journée</strong> : pour une journée <strong>entière</strong> non prestée.
        <strong>Récup.</strong> compte 0 h et fait baisser le solde d'autant ;
        <strong>Congé</strong> et <strong>Maladie</strong> comptent comme prestées, le solde ne bouge pas.
        Pour une récupération de quelques heures seulement, raccourcissez simplement l'horaire réel.
      </p>
    </div>`;
  wireToolbar();

  if (ME.role === 'admin') wireTemplateCard(empId, month);

  // --- Mise à jour ciblée (sans reconstruire la table = fluide, focus préservé) ---
  const baseCarry = sum.carryIn;
  const setTile = (id, txt, positive) => {
    const el = document.getElementById(id); if (!el) return;
    el.textContent = txt;
    if (positive !== undefined) { el.classList.toggle('pos', positive); el.classList.toggle('neg', !positive); }
  };
  function refreshRow(tr, date) {
    const e = byDate[date] || {};
    const planned = plannedMinutes(e), worked = effectiveWorked(e), delta = worked - planned;
    const modified = !!e.worked_touched;
    const needJustif = deltaAJustifier(e) !== 0 && !e.justification;
    const weekend = new Date(date.slice(0, 4), Number(date.slice(5, 7)) - 1, Number(date.slice(8))).getDay();
    tr.className = [(weekend === 0 || weekend === 6) ? 'weekend' : '', modified ? 'modified' : ''].filter(Boolean).join(' ');
    const [, mo, dd] = date.split('-');
    tr.children[0].innerHTML = `${dd}/${mo}${modified ? ' <span class="dot" title="Jour modifié">●</span>' : ''}`;
    tr.querySelector('.c-worked').innerHTML = `<strong>${worked ? fmtHM(worked) : '—'}</strong>`;
    const ec = tr.querySelector('.c-delta');
    ec.textContent = fmtDelta(delta);
    ec.className = 'c-delta ' + (delta > 0 ? 'pos' : delta < 0 ? 'neg' : '');
    const jinp = tr.querySelector('.c-justif input');
    if (jinp) { jinp.classList.toggle('err', needJustif); jinp.placeholder = needJustif ? 'Justification requise' : ''; }
    /* Journée typée : l'horaire réel est sans objet, on le grise. Il faut aussi
     * remettre les menus à ce que contient la base — l'utilisatrice vient
     * peut-être d'effacer un type, auquel cas le prévu réapparaît. */
    const typeJour = estJourType(e);
    const jsel = tr.querySelector('.c-jtype select');
    if (jsel) {
      jsel.value = e.jour_type || ''; jsel.classList.toggle('jtype-on', typeJour);
      jsel.classList.toggle('err', typeSansPrevu(e));
      if (typeSansPrevu(e)) jsel.title = TITRE_SANS_PREVU; else jsel.removeAttribute('title');
    }
    const modifiable = !!(jsel && !jsel.disabled);
    tr.querySelectorAll('[data-k="start_time"], [data-k="end_time"], [data-k="break_minutes"]')
      .forEach((el) => { el.disabled = !modifiable || typeJour; });
    if (!typeJour) {
      setTimeValue(tr.querySelector('[data-k="start_time"]'), e.start_time || e.planned_start || '');
      setTimeValue(tr.querySelector('[data-k="end_time"]'), e.end_time || e.planned_end || '');
    } else {
      setTimeValue(tr.querySelector('[data-k="start_time"]'), '');
      setTimeValue(tr.querySelector('[data-k="end_time"]'), '');
    }
    /* Journée typée : le temps de midi est masqué (« — ») mais conservé en base ;
     * il réapparaît tel quel si l'on revient à une journée ordinaire. */
    const bsel = tr.querySelector('[data-k="break_minutes"]');
    const midi = typeJour ? 0 : breakMinutes(e);
    if (bsel) { bsel.value = String(midi); bsel.classList.toggle('brk-on', midi > 0); }
  }
  function refreshTotals() {
    let P = 0, W = 0, warn = 0, sansP = 0;
    for (let d = 1; d <= dim; d++) {
      const date = `${CUR.y}-${pad(CUR.m)}-${pad(d)}`;
      const e = byDate[date]; if (!e || horsContrat(editableProf, date)) continue;
      const p = plannedMinutes(e), w = effectiveWorked(e); P += p; W += w;
      if (deltaAJustifier(e) !== 0 && !e.justification) warn++;
      if (typeSansPrevu(e)) sansP++;
    }
    const delta = W - P, closing = baseCarry + delta;
    setTile('tPlanned', fmtHM(P)); setTile('tWorked', fmtHM(W));
    setTile('tDelta', fmtDelta(delta), delta >= 0); setTile('tCarry', fmtHM(baseCarry));
    setTile('tClosing', fmtHM(closing), closing >= 0);
    const wb = document.getElementById('warnBanner');
    if (wb) { wb.textContent = warn + ' jour(s) avec un écart non justifié.'; wb.style.display = warn ? '' : 'none'; }
    const sb = document.getElementById('sansPrevuBanner');
    if (sb) { sb.textContent = texteSansPrevu(sansP); sb.style.display = sansP ? '' : 'none'; }
  }
  const flashSaved = (el) => { el.classList.add('saved'); setTimeout(() => el.classList.remove('saved'), 700); };

  // Sauvegarde automatique des cellules (avec pré-remplissage et calcul début/fin).
  // Un SEUL écouteur délégué sur #app : attacher ~140 écouteurs à chaque rendu
  // coûtait cher pour rien (l'événement « change » remonte naturellement).
  app.onchange = async (ev) => {
    const el = ev.target;
    if (!el || !el.matches || !el.matches('input.cell, select.cell')) return;
    const date = el.dataset.date, k = el.dataset.k;
    const prev = byDate[date] || {};
    const patch = { employee_id: empId, entry_date: date };

    if (k === 'planned_start' || k === 'planned_end') {
      // L'admin définit l'horaire prévu (référence).
      const ps = k === 'planned_start' ? el.value : (prev.planned_start || '');
      const pe = k === 'planned_end' ? el.value : (prev.planned_end || '');
      patch.planned_start = ps; patch.planned_end = pe;
      const s = timeToMin(ps), f = timeToMin(pe);
      if (s != null && f != null && f <= s) {
        toast("L'heure de fin doit être après le début.", 'error');
        // Rien n'est enregistré : l'écran doit revenir à ce que contient la base,
        // sinon il affiche une heure que personne n'a jamais sauvegardée et
        // l'utilisatrice croit sa correction prise en compte.
        setTimeValue(el, prev[k] || '');
        return;
      }
      patch.planned_minutes = (s != null && f != null) ? Math.max(0, f - s) : 0;
      // Pré-remplissage : tant que l'employée n'a pas modifié, le réel suit le prévu.
      if (!prev.worked_touched) {
        patch.start_time = ps; patch.end_time = pe;
        patch.worked_minutes = patch.planned_minutes;
      }
    } else if (k === 'start_time' || k === 'end_time') {
      // L'employée (ou l'admin) modifie l'horaire réel.
      // On lit les DEUX sélecteurs réels de la ligne (ce qui est affiché).
      const tr = el.closest('tr');
      const start = tr.querySelector('[data-k="start_time"]').value;
      const end = tr.querySelector('[data-k="end_time"]').value;
      const s = timeToMin(start), f = timeToMin(end);
      if (s != null && f != null && f <= s) {
        toast("L'heure de fin doit être après le début.", 'error');
        setTimeValue(el, prev[k] || '');   // idem : l'écran suit la base
        return;
      }
      const bothEmpty = !start && !end;
      const differsFromPlanned = start !== (prev.planned_start || '') || end !== (prev.planned_end || '');
      if (bothEmpty || !differsFromPlanned) {
        // Réel effacé (--:--) ou identique au prévu → jour non « modifié » (retour au pré-rempli).
        patch.start_time = bothEmpty ? '' : start;
        patch.end_time = bothEmpty ? '' : end;
        patch.worked_touched = false;
        patch.worked_minutes = bothEmpty ? plannedMinutes(prev) : Math.max(0, (f || 0) - (s || 0));
      } else {
        patch.start_time = start; patch.end_time = end;
        patch.worked_touched = true;
        patch.worked_minutes = (s != null && f != null) ? Math.max(0, f - s) : 0;
      }
    } else if (k === 'jour_type') {
      /* Journée entière récupérée, en congé ou de maladie. L'horaire réel n'a
       * plus de sens : on l'efface, et `worked_touched` protège la journée du
       * pré-remplissage automatique. Le calcul se fait dans effectiveWorked,
       * qui court-circuite les heures d'après le type. */
      const t = JOUR_TYPES[el.value] ? el.value : '';
      patch.jour_type = t;
      if (t) {
        patch.start_time = ''; patch.end_time = '';
        /* Le temps de midi n'est PAS effacé : il est simplement sans objet tant
         * qu'un motif est posé (`effectiveWorked` ne le regarde pas), et masqué
         * à l'écran comme les heures réelles. L'effacer faisait perdre la saisie :
         * en revenant à « — », la journée repartait avec 30 minutes de trop. */
        patch.worked_touched = true;
        patch.worked_minutes = (t === 'recup') ? 0 : plannedMinutes(prev);
      } else {
        // Retour à une journée ordinaire : l'horaire réel redevient le prévu,
        // exactement comme un jour jamais modifié.
        patch.start_time = prev.planned_start || '';
        patch.end_time = prev.planned_end || '';
        patch.worked_touched = false;
        patch.worked_minutes = plannedMinutes(prev);
      }
    } else if (k === 'break_minutes') {
      // Temps de midi : simple déduction des heures prestées, l'horaire encodé
      // ne change pas. Un jour SANS pause reste un jour non « modifié ».
      patch.break_minutes = Math.max(0, Number(el.value) || 0);
    } else if (k === 'justification') {
      patch.justification = el.value;
    }
    try {
      const saved = await STORE.upsertEntry(patch);
      byDate[date] = saved;                      // état local à jour
      const tr = el.closest('tr');
      // Si l'admin change le prévu d'un jour non modifié, refléter dans le réel affiché.
      if ((k === 'planned_start' || k === 'planned_end') && !saved.worked_touched) {
        setTimeValue(tr.querySelector('[data-k="start_time"]'), saved.start_time);
        setTimeValue(tr.querySelector('[data-k="end_time"]'), saved.end_time);
      }
      if (k === 'break_minutes') el.classList.toggle('brk-on', !!patch.break_minutes);
      refreshRow(tr, date);
      refreshTotals();
      flashSaved(el);
      if (k === 'jour_type' && typeSansPrevu(saved)) {
        toast(`${JOUR_TYPES[saved.jour_type]} le ${date.slice(8)}/${date.slice(5, 7)} : aucun horaire prévu ce jour-là, le solde ne change pas.`, 'error');
      }
    } catch (e) {
      console.error('[sheet:save]', e);
      toast('Enregistrement impossible : ' + e.message, 'error');
    }
  };

  if (ME.role === 'admin') {
    // Bascule validation : un mois validé n'est plus modifiable par l'employée
    // (seul l'admin peut encore intervenir). « Repasser en cours » réouvre.
    const vb = document.getElementById('validBtn');
    if (vb) vb.onclick = async () => {
      try {
        const next = month.status === 'validated' ? 'open' : 'validated';
        await STORE.setMonthStatus(empId, CUR.y, CUR.m, next);
        toast(next === 'validated' ? 'Mois validé' : 'Mois repassé en cours');
        render();
      } catch (e) { toast('Erreur : ' + e.message, 'error'); }
    };
  }
  document.getElementById('pdfBtn').onclick = () => avecBarre(() => exportSheetPDF(empId)).catch((e) => toast('Export impossible : ' + e.message, 'error'));
}

async function currentEmpProfile(id) {
  // Le nom de repli évite un plantage des exports PDF si la fiche a disparu
  // (compte supprimé dans la console Firebase, sauvegarde partielle restaurée).
  return (await STORE.listProfiles()).find((p) => p.id === id)
    || { active: true, full_name: 'Employé(e) inconnu(e)' };
}

/* ---------------- Horaire type (template hebdomadaire) ---------------- */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Lun..Dim
const DOW_FULL = ['Dimanche', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'];

function templateHasSlots(tpl) {
  return tpl && Object.values(tpl).some((s) => s && s.start && s.end);
}
function templateCardHTML(tpl, month) {
  const tin = (id, v) => `<select class="time" id="${id}" style="width:110px">${timeStubHTML(v || '')}</select>`;
  const rows = WEEK_ORDER.map((w) => {
    const s = (tpl && tpl[w]) || {};
    return `<tr>
      <td>${DOW_FULL[w]}</td>
      <td>${tin(`tpl_${w}_s`, s.start)}</td>
      <td>${tin(`tpl_${w}_e`, s.end)}</td>
    </tr>`;
  }).join('');
  return `<div class="card hidden" id="tplCard">
    <h3 style="margin-top:0">🗓️ Horaire type hebdomadaire</h3>
    <p class="muted small">Définis l'horaire habituel de cet(te) employé(e). Il sert à
      <strong>pré-remplir automatiquement les nouveaux mois</strong>. Laisse « --:-- » pour un jour non travaillé.</p>
    <div class="table-wrap"><table class="grid" style="max-width:420px">
      <thead><tr><th>Jour</th><th>Début</th><th>Fin</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <div id="tplMsg"></div>
    <div style="margin-top:12px; display:flex; gap:10px; flex-wrap:wrap">
      <button id="tplSave"><span class="ic ic-disquette" aria-hidden="true"></span> Enregistrer l'horaire type</button>
      <button class="green" id="tplApply" ${month.status !== 'open' ? 'disabled title="Mois validé"' : ''}>
        ⤵️ Appliquer au mois affiché</button>
    </div>
    <p class="muted small" style="margin-top:8px">
      « Appliquer » remplit le mois courant avec cet horaire (les jours déjà modifiés gardent leur horaire réel).
      ${month.status !== 'open' ? '<strong>Ce mois est validé : il ne sera pas modifié.</strong>' : ''}</p>
  </div>`;
}
function wireTemplateCard(empId, month) {
  const btn = document.getElementById('tplBtn');
  if (btn) btn.onclick = () => document.getElementById('tplCard').classList.toggle('hidden');

  const save = document.getElementById('tplSave');
  if (save) save.onclick = async () => {
    const slots = {};
    for (const w of WEEK_ORDER) {
      const s = document.getElementById(`tpl_${w}_s`).value, e = document.getElementById(`tpl_${w}_e`).value;
      if (s && e) {
        if (timeToMin(e) <= timeToMin(s)) {
          document.getElementById('tplMsg').innerHTML = `<div class="msg error">${DOW_FULL[w]} : la fin doit être après le début.</div>`;
          return;
        }
        slots[w] = { start: s, end: e };
      }
    }
    try { await STORE.setTemplate(empId, slots); PREFILLED_SHEETS.clear(); toast('Horaire type enregistré'); render(); }
    catch (e) { document.getElementById('tplMsg').innerHTML = `<div class="msg error">${echapper(e.message)}</div>`; }
  };

  const apply = document.getElementById('tplApply');
  if (apply) apply.onclick = async () => {
    if (month.status !== 'open') { toast('Mois validé — non modifié', 'error'); return; }
    const tpl = await STORE.getTemplate(empId);
    if (!templateHasSlots(tpl)) { toast("Définis d'abord un horaire type.", 'error'); return; }
    if (!confirm(`Appliquer l'horaire type à ${monthName(CUR.y, CUR.m)} ? Les jours déjà modifiés sont préservés.`)) return;
    try { await applyTemplate(empId, CUR.y, CUR.m, tpl, false); }
    catch (e) { toast("Application impossible : " + e.message, 'error'); }
  };
}

// Remplit un mois avec l'horaire type. Ne touche jamais un mois validé,
// ni l'horaire réel d'un jour déjà modifié (worked_touched).
async function applyTemplate(empId, y, m, slots, silent) {
  const [month, prof] = await Promise.all([STORE.getMonth(empId, y, m), profilDe(empId)]);
  if (month.status !== 'open') { if (!silent) toast('Mois validé — non modifié', 'error'); return; }
  const existing = {};
  (await STORE.entriesForMonth(empId, y, m)).forEach((e) => (existing[e.entry_date] = e));
  const dim = daysInMonth(y, m);
  // On construit tous les jours à écrire puis on les envoie en UN SEUL lot (rapide, moins de latence).
  const patches = [];
  for (let d = 1; d <= dim; d++) {
    const w = new Date(y, m - 1, d).getDay();
    const slot = slots[w];
    if (!slot || !slot.start || !slot.end) continue; // jour non travaillé → ignoré
    const date = `${y}-${pad(m)}-${pad(d)}`;
    if (horsContrat(prof, date)) continue;            // pas encore (ou plus) sous contrat
    const dur = Math.max(0, timeToMin(slot.end) - timeToMin(slot.start));
    const ex = existing[date] || {};
    const patch = { employee_id: empId, entry_date: date, planned_start: slot.start, planned_end: slot.end, planned_minutes: dur };
    if (!ex.worked_touched) { patch.start_time = slot.start; patch.end_time = slot.end; patch.worked_minutes = dur; }
    patches.push(patch);
  }
  if (patches.length) await STORE.upsertEntries(patches);
  if (!silent) { toast('Horaire type appliqué au mois'); render(); }
}

/* ---------------- Vue : Récapitulatif (toutes employées pour l'admin) ---------------- */
async function viewRecap() {
  const app = document.getElementById('app');
  const profs = (await STORE.listProfiles()).filter((p) => ME.role === 'admin' ? p.role === 'employee' : p.id === ME.id);
  // Chargement des soldes EN PARALLÈLE (récap plus rapide que l'attente séquentielle).
  const data = await Promise.all(profs.map(async (p) => {
    // Le solde et le statut du mois sont independants : groupes eux aussi.
    const [s, mo] = await Promise.all([
      monthSummary(p.id, CUR.y, CUR.m),
      STORE.getMonth(p.id, CUR.y, CUR.m),
    ]);
    return { p, s, mo };
  }));
  const rows = data.map(({ p, s, mo }) => `<tr>
      <td>${echapper(p.full_name)}${p.active ? '' : ' <span class="badge open">archivé(e)</span>'}</td>
      <td>${fmtHM(s.planned)}</td><td>${fmtHM(s.worked)}</td>
      <td class="${s.delta >= 0 ? 'pos' : 'neg'}">${fmtDelta(s.delta)}</td>
      <td>${fmtHM(s.carryIn)}</td>
      <td class="${s.closing >= 0 ? 'pos' : 'neg'}"><strong>${fmtDelta(s.closing)}</strong></td>
      <td>${!moisSousContrat(p, CUR.y, CUR.m) ? '<span class="muted">Hors contrat</span>'
        : ({ open: 'En cours', validated: '✓ Validé' }[mo.status] || 'En cours')}</td>
    </tr>`).join('');
  const pdfBtn = ME.role === 'admin' ? `<button class="small" id="recapPdfBtn" title="Télécharge en PDF le récapitulatif des heures de tous les employé(e)s pour ${monthName(CUR.y, CUR.m)}"><span class="ic ic-document" aria-hidden="true"></span> PDF — Récapitulatif des heures, ${monthName(CUR.y, CUR.m)}</button>` : '';
  app.innerHTML = `${await toolbar(false)}
    <div class="card">
      <div class="row-between"><h2 style="margin:0">Récapitulatif — ${monthName(CUR.y, CUR.m)}</h2>${pdfBtn}</div>
      <div class="table-wrap"><table>
        <thead><tr><th>Employé(e)</th><th>Prévu</th><th>Presté</th><th>Écart mois</th><th>Solde reporté</th><th>Solde cumulé</th><th>Statut</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <p class="muted small">Le solde cumulé = solde reporté + écart du mois. Un solde positif = heures supplémentaires ; négatif = heures à récupérer.</p>
    </div>`;
  wireToolbar();
  if (ME.role === 'admin') {
    const b = document.getElementById('recapPdfBtn');
    if (b) b.onclick = () => avecBarre(() => exportRecapPDF(data)).catch((e) => toast('Export impossible : ' + e.message, 'error'));
  }
}

/* ---------------- Vue : Enfants (liste nominative + présences) ---------------- */
/* ---------------- Stages et fermetures ----------------
 * Une période suspend la grille habituelle des enfants inscrits. Sans elle, le
 * pré-encodage marquait « présent » tous les enfants à leurs jours habituels,
 * congés et jours fériés compris (mesuré : les 3 enfants de démonstration
 * « présents » le 11 novembre) — et ces présences fictives gonflaient les
 * statistiques et les chiffres déclarés à l'ONE. */
const PERIODE_LIB = { stage: 'Stage', fermeture: 'Fermé' };
const dateCourte = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
const libellePeriode = (p) => `${PERIODE_LIB[p.type]}${p.intitule ? ' — ' + p.intitule : ''} (du ${dateCourte(p.debut)} au ${dateCourte(p.fin)})`;
const classePeriode = (p) => (p ? (p.type === 'stage' ? ' periode-stage' : ' periode-fermee') : '');
const titrePeriode = (p) => (p ? ` title="${echapper(libellePeriode(p))}"` : '');
// Rappel, sous le titre de la grille, des périodes qui touchent le mois affiché.
function periodesDuMoisHTML(periodes, debutMois, finMois) {
  const du = periodes.filter((p) => p.debut <= finMois && p.fin >= debutMois);
  const indispo = STORE.periodesIndisponibles && ME.role === 'admin'
    ? `<div class="msg error">Les stages et fermetures ne peuvent pas encore être lus : les nouvelles
        règles Firestore (« periodes » et « stage_effectifs ») doivent être publiées dans la console
        Firebase.</div>` : '';
  if (!du.length) return indispo;
  return indispo + `<p class="periodes-mois">${du.map((p) =>
    `<span class="periode-tag${classePeriode(p)}">${p.type === 'stage' ? '🏕️' : '🚪'} ${echapper(libellePeriode(p))}</span>`).join(' ')}
    <span class="muted small">— la grille habituelle est suspendue ces jours-là.</span></p>`;
}
// Carte de l'administration : déclarer, voir et supprimer les périodes.
function carteperiodesHTML(periodes) {
  const liste = periodes.length
    ? periodes.map((p) => `<div class="row" style="align-items:center; gap:10px; margin-top:6px">
        <span class="periode-tag${classePeriode(p)}">${p.type === 'stage' ? '🏕️' : '🚪'} ${echapper(libellePeriode(p))}</span>
        <button class="rowbtn danger" data-delper="${echapper(p.id)}" title="Supprimer cette période" aria-label="Supprimer ${echapper(libellePeriode(p))}"><span class="ic ic-poubelle" aria-hidden="true"></span> </button>
      </div>`).join('')
    : '<p class="muted small" style="margin:6px 0 0">Aucune période déclarée.</p>';
  return `<div class="card sub hidden" id="perCard">
      <h3 style="margin-top:0">🏕️ Stages et fermetures</h3>
      <p class="muted small" style="margin-top:0">Pendant une période, la grille habituelle des enfants est suspendue
        et rien n'y est pré-encodé. <strong>Stage</strong> : on encode le <strong>nombre</strong> d'enfants présents
        chaque jour. <strong>Fermeture</strong> (congé, jour férié) : personne n'est compté.
        Supprimer une période fait réapparaître les présences déjà encodées ces jours-là.</p>
      <div class="row" style="align-items:end">
        <div style="flex:0 0 150px"><label for="perType">Type</label>
          <select id="perType"><option value="stage">Stage</option><option value="fermeture">Fermeture</option></select></div>
        <div style="flex:0 0 160px"><label for="perDebut">Du</label><input id="perDebut" type="date"/></div>
        <div style="flex:0 0 160px"><label for="perFin">Au</label><input id="perFin" type="date"/></div>
        <div><label for="perIntitule">Intitulé (facultatif)</label><input id="perIntitule" maxlength="80" placeholder="Stage d'automne, Toussaint, 11 novembre…"/></div>
        <div style="flex:0 0 auto"><button class="green" id="perAdd">+ Ajouter</button></div>
      </div>
      <div id="perList" style="margin-top:10px">${liste}</div>
    </div>`;
}
function brancherPeriodes() {
  const carte = document.getElementById('perCard');
  const bouton = document.getElementById('perToggle');
  if (!carte || !bouton) return;
  bouton.onclick = () => carte.classList.toggle('hidden');
  const debut = document.getElementById('perDebut');
  const fin = document.getElementById('perFin');
  debut.onchange = () => { if (!fin.value || fin.value < debut.value) fin.value = debut.value; };
  document.getElementById('perAdd').onclick = async () => {
    try {
      await STORE.savePeriode({ type: document.getElementById('perType').value,
        debut: debut.value, fin: fin.value, intitule: document.getElementById('perIntitule').value });
      toast('Période enregistrée');
      PREFILLED_KIDS.clear();
      render();
    } catch (e) { toast(e.message, 'error'); }
  };
  carte.querySelectorAll('[data-delper]').forEach((b) => b.onclick = async () => {
    if (!confirm('Supprimer cette période ? Les présences déjà encodées ces jours-là réapparaîtront dans la grille.')) return;
    try { await STORE.deletePeriode(b.dataset.delper); toast('Période supprimée'); render(); }
    catch (e) { toast('Suppression impossible : ' + e.message, 'error'); }
  });
}

/* Hauteur de la barre du haut (logo, Déconnexion), qui reste collée en haut de
 * l'écran : les en-têtes des grilles se collent JUSTE DESSOUS (voir --entete
 * dans styles.css). Mesurée plutôt qu'écrite en dur : elle dépend de la police
 * et du zoom de Windows. */
function majHauteurEntete() {
  const barre = document.querySelector('.topbar');
  if (barre) document.documentElement.style.setProperty('--entete', barre.offsetHeight + 'px');
}
window.addEventListener('resize', majHauteurEntete);

/* Repères de semaine des grilles Enfants et Bénévoles : `lundi` porte le trait
 * qui sépare deux semaines, `weekend` met en retrait le samedi et le dimanche
 * (EDD fermée, sauf grande exception : les cases restent cliquables). */
const jourCls = (day) => `${day.weekend ? ' weekend' : ''}${day.dow === 1 ? ' lundi' : ''}`;

async function viewChildren() {
  const app = document.getElementById('app');
  // Lectures independantes : groupees pour n'attendre qu'un aller-retour.
  // L'administration lit AUSSI les fiches archivees, pour pouvoir en réactiver
  // une retirée par erreur ; la grille, elle, ne montre que les enfants actifs.
  const debutMois = `${CUR.y}-${pad(CUR.m)}-01`;
  const finMois = `${CUR.y}-${pad(CUR.m)}-${pad(daysInMonth(CUR.y, CUR.m))}`;
  const [tousKids, att, periodes, effectifsMois] = await Promise.all([
    STORE.listKids(ME.role === 'admin'),
    STORE.kidAttendanceForMonth(CUR.y, CUR.m),
    STORE.listPeriodes(),
    STORE.stageEffectifsEntre(debutMois, finMois),
  ]);
  /* Stages et fermetures : ces jours-là, la grille des enfants inscrits est
   * suspendue (voir Util.periodeDu). Un jour de stage compte le NOMBRE encodé
   * pour le stage ; un jour de fermeture ne compte personne. */
  const periodeJour = (date) => Util.periodeDu(periodes, date);
  const effectif = new Map(effectifsMois.map((x) => [x.entry_date, Number(x.count) || 0]));
  const kids = tousKids.filter((k) => k.active !== false);
  const archives = tousKids.filter((k) => k.active === false);
  // Statut par (kid,date) : 'present' | 'absent'. Ancien enregistrement sans statut = présent.
  const stat = new Map();
  att.forEach((a) => stat.set(a.kid_id + '|' + a.entry_date, statutDe(a)));
  const getSt = (kid, date) => stat.get(kid + '|' + date);
  const dim = daysInMonth(CUR.y, CUR.m);
  const days = [];
  for (let d = 1; d <= dim; d++) {
    const dow = new Date(CUR.y, CUR.m - 1, d).getDay();
    days.push({ d, dow, date: `${CUR.y}-${pad(CUR.m)}-${pad(d)}`, weekend: dow === 0 || dow === 6 });
  }
  const isExpected = (kid, dow) => Array.isArray(kid.days) && kid.days.includes(dow);

  // Pré-encodage AUTOMATIQUE : pour le mois affiché (courant ou à venir), TOUS les
  // jours habituels de chaque enfant sont marqués « présent » s'ils ne sont pas déjà
  // notés (on n'écrase jamais une présence/absence saisie). L'éducatrice n'a plus
  // qu'à basculer les absences. Les mois passés ne sont pas remplis rétroactivement.
  //
  // Le pré-encodage n'a lieu qu'UNE SEULE FOIS par enfant et par mois, et cela est
  // MÉMORISÉ EN BASE (`kidPrefilledFor`). Sans cette mémoire, effacer une case
  // (3e état du cycle) supprime l'enregistrement, et une case effacée redevient
  // indiscernable d'une case jamais encodée : au chargement suivant le
  // pré-encodage la remettait à « présent », annulant la correction.
  const _now = new Date();
  const monthIsCurrentOrFuture = ymNum(CUR.y, CUR.m) >= ymNum(_now.getFullYear(), _now.getMonth() + 1);
  const prefillKey = `${CUR.y}-${pad(CUR.m)}`;
  // Verrou de session, en plus de la mémoire en base : sinon un échec d'écriture
  // (ou un retour temps réel) relancerait render() → pré-encodage → render()…
  // en boucle, saturant l'appareil.
  if (monthIsCurrentOrFuture && !anneeClose() && !APPLYING_KIDS && !PREFILLED_KIDS.has(prefillKey)) {
    PREFILLED_KIDS.add(prefillKey);   // marqué comme tenté AVANT l'écriture (anti-boucle)
    const dejaFait = new Set(await STORE.kidPrefilledFor(CUR.y, CUR.m));
    const aMarquer = kids.filter((k) => !dejaFait.has(k.id)).map((k) => k.id);
    const toWrite = [];
    kids.forEach((k) => {
      if (dejaFait.has(k.id)) return;               // mois déjà pré-encodé pour cet enfant
      days.forEach((day) => {
        if (day.date < KIDS_MIN_ISO) return;        // avant l'ouverture : aucun accueil
        if (periodeJour(day.date)) return;          // stage ou fermeture : personne n'est attendu
        if (!isExpected(k, day.dow)) return;
        if (stat.get(k.id + '|' + day.date)) return; // déjà présent/absent → on ne touche pas
        toWrite.push({ kid_id: k.id, entry_date: day.date, status: 'present' });
      });
    });
    if (aMarquer.length) {
      APPLYING_KIDS = true;
      // Les présences d'abord, le marqueur ensuite : si l'écriture échoue, le mois
      // n'est pas marqué et sera retenté à la prochaine session, jamais à demi-fait.
      try {
        if (toWrite.length) await STORE.setKidAttendances(toWrite);
        await STORE.markKidPrefilled(CUR.y, CUR.m, aMarquer);
      }
      catch (e) { console.error('[kids:auto-prefill]', e); }
      finally { APPLYING_KIDS = false; }
      if (toWrite.length) return render();   // redessine une seule fois avec les présences pré-encodées
    }
  }

  // Un enregistrement antérieur à l'ouverture ne compte nulle part, ni un
  // enregistrement résiduel un jour de stage ou de fermeture.
  const compte = (kidId, date) => (date >= KIDS_MIN_ISO && !periodeJour(date)
    && getSt(kidId, date) === 'present') ? 1 : 0;
  const kidPresentCount = (kid) => days.reduce((n, day) => n + compte(kid.id, day.date), 0);
  const dayPresentCount = (day) => {
    const per = periodeJour(day.date);
    if (per) return per.type === 'stage' ? (effectif.get(day.date) || 0) : 0;
    return kids.reduce((n, k) => n + compte(k.id, day.date), 0);
  };
  const totalPresent = days.reduce((s, day) => s + dayPresentCount(day), 0);

  // En-tête : numéro du jour au-dessus de son initiale. Le dimanche est mis en
  // évidence, c'est le repère qui permet de compter les semaines d'un coup d'œil.
  const headDays = days.map((day) =>
    `<th scope="col" class="daycol${jourCls(day)}${day.dow === 0 ? ' dim' : ''}${classePeriode(periodeJour(day.date))}"${titrePeriode(periodeJour(day.date))}><div class="dnum">${day.d}</div><div class="dini">${DOW[day.dow][0]}</div></th>`).join('');

  const cellHtml = (k, day) => {
    // Avant le premier jour d'accueil, la case est neutralisée : on ne peut rien
    // y cocher, et un éventuel enregistrement résiduel n'est pas affiché.
    if (day.date < KIDS_MIN_ISO) {
      return `<td class="daycell${jourCls(day)}"><span class="presbtn pres-off"
        title="Aucun accueil avant le ${KIDS_MIN_LISIBLE}"></span></td>`;
    }
    const per = periodeJour(day.date);
    if (per) {
      return `<td class="daycell${jourCls(day)}${classePeriode(per)}"><span class="presbtn pres-off"${titrePeriode(per)}></span></td>`;
    }
    const st = getSt(k.id, day.date);
    const expected = isExpected(k, day.dow);
    // Seuls les états SAISIS portent un symbole : ✓ vert, ✗ rouge. Une case non
    // définie reste vide — un tiret se confondait avec le ✓ d'un coup d'œil.
    const etat = PRES_ETATS[st];
    const cls = etat ? etat.cls : (expected ? 'pres-exp' : 'pres-v');
    const sym = etat ? etat.sym : '';
    const lbl = `${kidLabel(k)} le ${day.d}/${pad(CUR.m)} : ${etat ? etat.mot : 'non défini'}`;
    return `<td class="daycell${jourCls(day)}"><button type="button" class="presbtn ${cls}" data-kid="${k.id}" data-date="${day.date}" title="Cliquer : présent → absence justifiée → absence injustifiée → non défini" aria-label="${echapper(lbl)}">${sym}</button></td>`;
  };
  const kidRows = kids.length ? kids.map((k) => {
    const cells = days.map((day) => cellHtml(k, day)).join('');
    const nom = kidLabel(k);
    const esc = echapper(nom);
    const habituels = (k.days || []).length
      ? `<div class="kidmeta">Habituels : ${(k.days || []).slice().sort().map((w) => DOW[w]).join(' ')}</div>` : '';
    const lignes = [k.grade, k.school].filter(Boolean)
      .map((t) => `<div class="kidmeta">${echapper(t)}</div>`).join('');
    return `<tr>
      <th scope="row" class="kidname">
        <div class="kidcell">
          <span class="avatar" style="background:${avatarColor(nom)}" aria-hidden="true">${echapper(initials(k))}</span>
          <div class="kidinfo">
            <button type="button" class="kidnom" data-fiche="${echapper(k.id)}"
              title="Voir la fiche du mois de ${echapper(nom)}">${echapper(nom)}</button>
            ${lignes}${habituels}
          </div>
          ${ME.role === 'admin' ? `<div class="kidacts">
            <button class="iconbtn edit" data-editkid="${k.id}" aria-label="Modifier ${esc}" title="Modifier (nom, école, année, naissance, jours)"><span class="ic ic-crayon" aria-hidden="true"></span> </button>
            <button class="iconbtn del" data-arch="${k.id}" aria-label="Retirer ${esc} de la liste" title="Retirer de la liste"><span class="ic ic-poubelle" aria-hidden="true"></span> </button>
          </div>` : ''}
        </div>
      </th>
      ${cells}
      <td class="kidtot"><strong id="kidtot_${k.id}">${kidPresentCount(k)}</strong></td>
    </tr>`;
  }).join('') : `<tr><td colspan="${dim + 2}" class="muted" style="padding:16px">Aucun enfant. Cliquez sur « + Ajouter un enfant ».</td></tr>`;

  // Ligne des totaux, répétée en haut ET en bas de la grille : avec 12 enfants
  // et 31 colonnes, il faut pouvoir lire le total sans remonter jusqu'au pied.
  // Repérage par attribut (et non par id) puisque chaque total existe en double.
  const totalCells = () => days.map((day) =>
    `<td class="daycell${jourCls(day)}${classePeriode(periodeJour(day.date))}"><strong data-daytot="${day.d}">${dayPresentCount(day)}</strong></td>`).join('');
  const totalRow = `<tr class="totrow"><th scope="row" class="kidname">Total présents / jour</th>
    ${totalCells()}<td class="kidtot"><strong data-grandtot>${totalPresent}</strong></td></tr>`;
  /* Ligne « Enfants au stage » : n'apparaît que si le mois compte un jour de
   * stage. Un champ par jour de stage, encodé par l'équipe comme les présences. */
  const joursStage = days.filter((day) => (periodeJour(day.date) || {}).type === 'stage');
  const peutEncoder = !(anneeClose() && ME.role !== 'admin');
  const ligneStage = joursStage.length ? `<tr class="stagerow">
      <th scope="row" class="kidname">🏕️ Enfants au stage</th>
      ${days.map((day) => {
        const per = periodeJour(day.date);
        if (!per || per.type !== 'stage') return `<td class="daycell${jourCls(day)}${classePeriode(per)}"></td>`;
        const v = effectif.has(day.date) ? effectif.get(day.date) : '';
        return `<td class="daycell periode-stage${jourCls(day)}"><input type="number" class="stagecnt" min="0" max="999" step="1" inputmode="numeric"
          data-date="${day.date}" value="${v}" ${peutEncoder ? '' : 'disabled'}
          aria-label="Nombre d'enfants au stage le ${day.d}/${pad(CUR.m)}" title="Nombre d'enfants présents au stage ce jour-là"/></td>`;
      }).join('')}
      <td class="kidtot"><strong id="stageTot">${joursStage.reduce((n, day) => n + (effectif.get(day.date) || 0), 0)}</strong></td>
    </tr>` : '';
  const dayCheckboxes = WEEK_ORDER.map((w) => `<label class="daychk"><input type="checkbox" class="kd" data-w="${w}"/> ${DOW[w]}</label>`).join(' ');

  const legende = `<span class="pres-leg"><span class="presbtn pres-p" aria-hidden="true">✓</span> Présent</span>
    <span class="pres-leg"><span class="presbtn pres-a" aria-hidden="true">✗</span> Absence justifiée</span>
    <span class="pres-leg"><span class="presbtn pres-nj" aria-hidden="true">!</span> Absence injustifiée</span>
    <span class="pres-leg"><span class="presbtn pres-v" aria-hidden="true"></span> Non défini</span>`;

  const actionsEnfants = ME.role === 'admin'
    ? '<button class="small" id="listePdfBtn" title="Télécharge en PDF la liste des enfants inscrits, leur école et leurs jours habituels"><span class="ic ic-document" aria-hidden="true"></span> PDF — Liste des enfants</button>'
      + ` <button class="small" id="onePdfBtn" title="Télécharge en PDF le nombre d'enfants présents chaque jour de ${monthName(CUR.y, CUR.m)}, sans aucun nom, pour l'encodage sur le site de l'ONE"><span class="ic ic-document" aria-hidden="true"></span> PDF — ONE, ${monthName(CUR.y, CUR.m)}</button>`
      + ' <button class="small" id="perToggle" title="Déclarer un stage ou une fermeture (congé, jour férié)"><span class="ic ic-tente" aria-hidden="true"></span> Stages et fermetures</button>'
      + ' <button id="kToggle" class="addkid">+ Ajouter un enfant</button>'
    : '';
  app.innerHTML = `${await toolbar(false, actionsEnfants)}
    <div class="card">
      <h2 style="margin:0 0 4px">🧒 Présences des enfants — ${monthName(CUR.y, CUR.m)}</h2>
      ${periodesDuMoisHTML(periodes, debutMois, finMois)}
      ${ME.role === 'admin' ? carteperiodesHTML(periodes) : ''}
      ${ME.role === 'admin' ? `
      <div class="card sub hidden" id="addKidCard">
        <div class="row" style="align-items:end">
          <div><label for="kFirst">Prénom</label><input id="kFirst" placeholder="Prénom"/></div>
          <div><label for="kLast">Nom</label><input id="kLast" placeholder="Nom"/></div>
          <div><label for="kSchool">École</label><select id="kSchool">${schoolOptions('')}</select></div>
          <div style="flex:0 0 130px"><label for="kGrade">Année</label><select id="kGrade">${gradeOptions('')}</select></div>
          <div><label for="kBirth">Naissance</label><input id="kBirth" type="date"/></div>
        </div>
        <div style="margin-top:8px"><label>Jours habituels de présence</label><div class="daychks">${dayCheckboxes}</div></div>
        <div id="kMsg"></div>
        <div style="margin-top:10px; display:flex; gap:10px; flex-wrap:wrap">
          <button id="kAdd">+ Ajouter</button>
          <button class="gray" id="kCancel">Annuler</button>
        </div>
      </div>
      <div class="card hidden" id="editKidCard" style="background:#fbf6ec; margin-top:12px">
        <h3 style="margin-top:0">✏️ Modifier la fiche de l'enfant</h3>
        <input type="hidden" id="eId"/>
        <div class="row" style="align-items:end; max-width:900px">
          <div><label for="eFirst">Prénom</label><input id="eFirst"/></div>
          <div><label for="eLast">Nom</label><input id="eLast"/></div>
          <div><label for="eSchool">École</label><select id="eSchool">${schoolOptions('')}</select></div>
          <div style="flex:0 0 110px"><label for="eGrade">Année</label><select id="eGrade">${gradeOptions('')}</select></div>
          <div><label for="eBirth">Naissance</label><input id="eBirth" type="date"/></div>
        </div>
        <div style="margin-top:6px"><label>Jours habituels de présence</label>
          <div class="daychks">${WEEK_ORDER.map((w) => `<label class="daychk"><input type="checkbox" class="ek" data-w="${w}"/> ${DOW[w]}</label>`).join(' ')}</div></div>
        <div id="eMsg"></div>
        <div style="margin-top:10px; display:flex; gap:10px; flex-wrap:wrap">
          <button class="green" id="eSave"><span class="ic ic-disquette" aria-hidden="true"></span> Enregistrer</button>
          <button class="gray" id="eCancel">Annuler</button>
        </div>
      </div>` : `
      <div class="msg">
        Vous encodez les <strong>présences</strong> ; les fiches des enfants (nom, école,
        année, date de naissance, jours habituels) sont gérées par l'administration.<br>
        <strong>En cas de changement de situation pour un enfant</strong>, soumettez la
        correction à un administrateur : <strong>${ADMINS_CONTACT}</strong>.
      </div>`}
      <div class="card sub hidden" id="ficheEnfant"></div>
      <div class="legbar">
        <div><span class="legtitle">Légende :</span> ${legende}</div>
        <p class="muted small" style="margin:0">Les jours habituels de chaque enfant sont
          <strong>pré-encodés « présent » automatiquement</strong>.</p>
      </div>
      <div class="table-wrap attend-wrap" style="margin-top:8px"><table class="attend">
        <caption class="sr-only">Présences et absences des enfants pour ${monthName(CUR.y, CUR.m)}.</caption>
        <thead>
          <tr><th scope="col" class="kidname">Enfant</th>${headDays}<th scope="col" class="kidtot">Prés.</th></tr>
          ${totalRow}
        </thead>
        <tbody>${ligneStage}${kidRows}</tbody>
        <tfoot>${totalRow}</tfoot>
      </table></div>
      <div class="legbar foot">
        <div class="kidcount">👥 <strong>${kids.length}</strong> enfant${kids.length > 1 ? 's' : ''}</div>
        <div>${legende}</div>
      </div>
      ${ME.role === 'admin' && archives.length ? `
      <label class="daychk" style="margin-top:10px">
        <input type="checkbox" id="showArch"/> Afficher ${archives.length === 1 ? "l'enfant retiré" : `les ${archives.length} enfants retirés`} de la liste
      </label>
      <div id="archList" class="card sub hidden" style="margin-top:8px">
        <p class="muted small" style="margin-top:0">Ces fiches sont conservées ; leurs présences déjà encodées ne sont
          pas perdues. « Réactiver » remet la fiche dans la grille ci-dessus.
          « <span class="ic ic-poubelle" aria-hidden="true"></span> » l'efface <strong>définitivement</strong>, avec toutes ses présences.</p>
        ${archives.map((k) => `<div class="row" style="align-items:center; gap:10px; margin-top:6px">
          <span class="avatar" style="background:${avatarColor(kidLabel(k))}" aria-hidden="true">${echapper(initials(k))}</span>
          <span style="flex:1">${echapper(kidLabel(k))}${k.school ? ` <span class="muted small">— ${echapper(k.school)}</span>` : ''}</span>
          <button class="small green" data-reactkid="${k.id}">Réactiver</button>
          <button class="rowbtn danger" data-delkid="${k.id}" title="Effacer définitivement ${echapper(kidLabel(k))} et toutes ses présences" aria-label="Effacer définitivement ${echapper(kidLabel(k))}"><span class="ic ic-poubelle" aria-hidden="true"></span> </button>
        </div>`).join('')}
      </div>` : ''}
      <p class="muted small">« Prés. » = jours de présence de l'enfant ce mois-ci.${
        ME.role === 'admin' ? ' La moyenne annuelle est dans l\'onglet 📈 Statistiques.' : ''}</p>
    </div>`;
  wireToolbar();

  // Enfants au stage : enregistré à la sortie du champ (ou sur Entrée).
  app.querySelectorAll('input.stagecnt').forEach((inp) => {
    const enregistrer = async () => {
      const date = inp.dataset.date;
      const brut = inp.value.trim();
      const avant = effectif.has(date) ? effectif.get(date) : null;
      let n = null;
      if (brut !== '') {
        n = Number(brut);
        if (!Number.isInteger(n) || n < 0 || n > 999) {
          toast("Nombre d'enfants invalide (un entier de 0 à 999).", 'error');
          inp.value = avant == null ? '' : avant; return;
        }
      }
      if (n === avant) return;
      if (n == null) effectif.delete(date); else effectif.set(date, n);
      setTotal(`[data-daytot="${Number(date.slice(8))}"]`, n || 0);
      setGrandTotal();
      const st = document.getElementById('stageTot');
      if (st) st.textContent = joursStage.reduce((s, day) => s + (effectif.get(day.date) || 0), 0);
      try { await STORE.setStageEffectif(date, n); }
      catch (e) {
        if (avant == null) effectif.delete(date); else effectif.set(date, avant);
        inp.value = avant == null ? '' : avant;
        toast('Enregistrement impossible : ' + e.message, 'error');
      }
    };
    inp.onchange = enregistrer;
    inp.onkeydown = (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); inp.blur(); } };
  });
  brancherPeriodes();

  // Tableau pour l'ONE : un nombre par jour, sans aucun nom (administration seule).
  const oneBtn = document.getElementById('onePdfBtn');
  if (oneBtn) oneBtn.onclick = () => avecBarre(() => exportPresencesONEPDF(
    days.map((day) => ({ ...day, periode: periodeJour(day.date), n: dayPresentCount(day) }))))
    .catch((e) => toast('Export impossible : ' + e.message, 'error'));

  // Liste imprimable des enfants (administration seule).
  const listeBtn = document.getElementById('listePdfBtn');
  if (listeBtn) listeBtn.onclick = () => avecBarre(() => exportListeEnfantsPDF(kids))
    .catch((e) => toast('Export impossible : ' + e.message, 'error'));

  // Le formulaire d'ajout reste replié : la grille est ainsi lisible d'emblée.
  const addCard = document.getElementById('addKidCard');
  const kToggle = document.getElementById('kToggle');
  if (kToggle) kToggle.onclick = () => {
    addCard.classList.toggle('hidden');
    if (!addCard.classList.contains('hidden')) {
      document.getElementById('kFirst').focus();
      addCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  };
  const kCancel = document.getElementById('kCancel');
  if (kCancel) kCancel.onclick = () => addCard.classList.add('hidden');

  const readDays = () => [...app.querySelectorAll('input.kd:checked')].map((c) => Number(c.dataset.w));

  // Gestion des fiches : réservée à l'administration. Chez une employée, les
  // deux formulaires ne sont pas rendus du tout — rien à brancher ici.
  if (ME.role === 'admin') {
    // Ajout d'un enfant.
    document.getElementById('kAdd').onclick = async () => {
      const msg = document.getElementById('kMsg');
      try {
        await STORE.addKid(document.getElementById('kFirst').value, document.getElementById('kLast').value,
          document.getElementById('kSchool').value, document.getElementById('kBirth').value, readDays(),
          document.getElementById('kGrade').value);
        PREFILLED_KIDS.clear(); toast('Enfant ajouté'); render();
      } catch (e) { msg.innerHTML = `<div class="msg error">${echapper(e.message)}</div>`; }
    };
    // Modifier un enfant : ouvre le formulaire pré-rempli (nom, école, naissance, jours).
    const editCard = document.getElementById('editKidCard');
    app.querySelectorAll('[data-editkid]').forEach((b) => b.onclick = () => {
      const k = kids.find((x) => x.id === b.dataset.editkid) || {};
      document.getElementById('eId').value = k.id || '';
      document.getElementById('eFirst').value = k.first_name || '';
      document.getElementById('eLast').value = k.last_name || '';
      document.getElementById('eSchool').innerHTML = schoolOptions(k.school || '');
      document.getElementById('eGrade').innerHTML = gradeOptions(k.grade || '');
      document.getElementById('eBirth').value = k.birthdate || '';
      const set = new Set(k.days || []);
      app.querySelectorAll('input.ek').forEach((c) => (c.checked = set.has(Number(c.dataset.w))));
      document.getElementById('eMsg').innerHTML = '';
      editCard.classList.remove('hidden');
      editCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    document.getElementById('eCancel').onclick = () => editCard.classList.add('hidden');
    document.getElementById('eSave').onclick = async () => {
      const id = document.getElementById('eId').value;
      const info = {
        first_name: document.getElementById('eFirst').value,
        last_name: document.getElementById('eLast').value,
        school: document.getElementById('eSchool').value,
        grade: document.getElementById('eGrade').value,
        birthdate: document.getElementById('eBirth').value,
        days: [...app.querySelectorAll('input.ek:checked')].map((c) => Number(c.dataset.w)),
      };
      // Si les jours habituels changent, le pré-encodage de cet enfant est à refaire ;
      // sinon (simple correction de nom) on garde sa mémoire, donc ses cases effacées.
      const avant = ((kids.find((x) => x.id === id) || {}).days || []).slice().sort().join(',');
      try {
        await STORE.setKidInfo(id, info);
        if (avant !== info.days.slice().sort().join(',')) await STORE.clearKidPrefill(id);
        PREFILLED_KIDS.clear(); toast('Fiche enfant modifiée'); render();
      }
      catch (e) { document.getElementById('eMsg').innerHTML = `<div class="msg error">${echapper(e.message)}</div>`; }
    };
    // Retirer un enfant (archivage : données conservées).
    app.querySelectorAll('[data-arch]').forEach((b) => b.onclick = async () => {
      if (!confirm('Retirer cet enfant de la liste ? (ses présences passées restent comptées)')) return;
      try { await STORE.setKidActive(b.dataset.arch, false); toast('Enfant retiré'); render(); }
      catch (e) { toast('Erreur : ' + e.message, 'error'); }
    });
    // Remettre dans la liste un enfant retiré par erreur. Sans ce bouton, le
    // seul recours était de restaurer une sauvegarde ou d'éditer la base.
    const showArch = document.getElementById('showArch');
    if (showArch) showArch.onchange = () =>
      document.getElementById('archList').classList.toggle('hidden', !showArch.checked);
    /* Effacement définitif depuis la liste des enfants retirés.
     * Indispensable : une fiche archivée ne figure plus dans la grille, donc sa
     * fiche du mois — le seul autre endroit d'où l'effacer — est inatteignable. */
    app.querySelectorAll('[data-delkid]').forEach((b) => b.onclick = async () => {
      const k = tousKids.find((x) => x.id === b.dataset.delkid);
      if (!k) return;
      if (await effacerEnfant(k)) render();
    });
    app.querySelectorAll('[data-reactkid]').forEach((b) => b.onclick = async () => {
      try { await STORE.setKidActive(b.dataset.reactkid, true); toast('Enfant remis dans la liste'); render(); }
      catch (e) { toast('Erreur : ' + e.message, 'error'); }
    });
  }

  /* Fiche récapitulative d'un enfant sur TOUTE l'année scolaire (août → juillet) :
   * présences, absences justifiées et injustifiées, mois par mois, et la liste
   * de toutes les absences d'un coup. Consultable par les employé(e)s aussi —
   * c'est une lecture, jamais une modification. */
  const fiche = document.getElementById('ficheEnfant');
  app.querySelectorAll('[data-fiche]').forEach((b) => b.onclick = async () => {
    const k = kids.find((x) => x.id === b.dataset.fiche) || {};
    const annee = anneeScolaireDe(CUR.y, CUR.m);
    let bilanAn;
    try { bilanAn = await bilanAnneeEnfant(k, annee); }
    catch (e) { toast('Erreur : ' + e.message, 'error'); return; }
    const { c, absences, parMois } = bilanAn;
    const ligneAbs = absences.length
      ? absences.map((a) => `<span class="abs-tag ${a.st === 'unjustified' ? 'nj' : 'j'}">${libelleAbsence(a)}</span>`).join(' ')
      : '<span class="muted">Aucune absence sur l\'année.</span>';
    const lignesMois = parMois.map((pm) => `<tr><td style="text-transform:capitalize">${monthName(pm.y, pm.m)}</td>
      <td class="pos">${pm.present || ''}</td><td style="color:var(--orange)">${pm.absent || ''}</td>
      <td class="neg">${pm.unjustified || ''}</td></tr>`).join('');
    fiche.innerHTML = `
      <div class="row-between">
        <h3 style="margin:0">📄 ${echapper(kidLabel(k))} — année ${libelleAnnee(annee)}</h3>
        <div style="display:flex; gap:8px">
          <button class="small" id="fichePdf" title="Télécharge en PDF la fiche de présence de ${echapper(kidLabel(k))} pour l'année scolaire ${libelleAnnee(annee)}"><span class="ic ic-document" aria-hidden="true"></span> PDF — Fiche de présence ${libelleAnnee(annee)}</button>
          <button class="small gray" id="ficheClose">Fermer</button>
        </div>
      </div>
      <p class="muted small" style="margin:4px 0 12px">
        ${echapper([k.grade, k.school].filter(Boolean).join(' · '))}${(k.days || []).length
          ? ` · jours habituels : ${(k.days || []).slice().sort().map((w) => DOW[w]).join(' ')}` : ''}</p>
      <div class="stat-grid">
        <div class="stat"><div class="num pos">${c.present}</div><div class="lbl">Présences à ce jour</div></div>
        <div class="stat"><div class="num" style="color:var(--orange)">${c.absent}</div><div class="lbl">Absences justifiées</div></div>
        <div class="stat"><div class="num neg">${c.unjustified}</div><div class="lbl">Absences injustifiées</div></div>
        <div class="stat"><div class="num">${c.attendus || '—'}</div><div class="lbl">Jours attendus à ce jour</div></div>
      </div>
      <p style="margin:12px 0 0"><strong class="small">Toutes les absences de l'année :</strong><br>${ligneAbs}</p>
      <div class="table-wrap" style="margin-top:12px"><table>
        <thead><tr><th>Mois</th><th>Présences</th><th>Abs. justifiées</th><th>Abs. injustifiées</th></tr></thead>
        <tbody>${lignesMois}</tbody></table></div>
      <p class="muted small" style="margin-top:8px">Année scolaire du 1<sup>er</sup> août au 31 juillet.
        Présences et jours attendus comptés jusqu'à aujourd'hui ; les absences déjà encodées pour des jours à venir sont listées aussi.</p>
      ${ME.role === 'admin' ? `<div style="margin-top:14px; border-top:1px solid var(--border); padding-top:12px">
        <button class="small red" id="ficheDel"><span class="ic ic-poubelle" aria-hidden="true"></span> Effacer définitivement cet enfant</button>
        <span class="muted small"> — sa fiche et TOUTES ses présences, sans retour possible.
        Pour retirer l'enfant en gardant l'historique, utilisez ✕ dans la liste.</span>
      </div>` : ''}`;
    fiche.classList.remove('hidden');
    document.getElementById('ficheClose').onclick = () => fiche.classList.add('hidden');
    // Export PDF : accessible aussi aux employé(e)s, c'est une simple lecture.
    document.getElementById('fichePdf').onclick = () =>
      exportFichePDF(k, bilanAn).catch((e) => toast('Export impossible : ' + e.message, 'error'));
    // Effacement définitif — administration uniquement, avec double confirmation.
    const delBtn = document.getElementById('ficheDel');
    if (delBtn) delBtn.onclick = async () => {
      if (await effacerEnfant(k)) { fiche.classList.add('hidden'); render(); }
    };
    fiche.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  // Les totaux figurent en double (au-dessus et sous la grille) : on met donc à
  // jour TOUTES les cellules portant le repère, pas seulement la première.
  const setTotal = (sel, valeur) => app.querySelectorAll(sel).forEach((el) => (el.textContent = valeur));
  const setGrandTotal = () => setTotal('[data-grandtot]',
    days.reduce((s, day) => s + dayPresentCount(day), 0));
  // Cellule à 3 états : présent (✓) → absent (✗) → vide. Mise à jour ciblée.
  // Écouteur unique délégué : le tableau compte jusqu'à ~1 100 cases, leur
  // attacher un gestionnaire chacune ralentissait l'ouverture de l'onglet.
  app.onclick = async (ev) => {
    const el = ev.target && ev.target.closest ? ev.target.closest('button.presbtn') : null;
    if (!el) return;
    // Année close : lecture seule pour les employées, corrigeable par l'admin.
    if (anneeClose() && ME.role !== 'admin') {
      toast(`Année ${libelleAnnee(ANNEE_VUE)} close — encodage impossible.`, 'error');
      return;
    }
    const kid = el.dataset.kid, date = el.dataset.date, key = kid + '|' + date;
    const cur = stat.get(key);
    const next = PRES_SUIVANT[cur];                          // vide → ✓ → ✗ → ! → vide
    if (next) stat.set(key, next); else stat.delete(key);
    // Rendu de la cellule : exactement la même règle qu'au rendu neuf.
    el.classList.remove('pres-p', 'pres-a', 'pres-nj', 'pres-exp', 'pres-v');
    const day = days.find((d) => d.date === date);
    const kk = kids.find((k) => k.id === kid);
    // `day` peut manquer si un rendu concurrent (temps réel) a changé le mois
    // affiché entre l'affichage de la case et le clic : sans cette garde, le
    // clic levait une exception au lieu d'être simplement sans effet.
    const expected = !!(kk && day && isExpected(kk, day.dow));
    const etat = PRES_ETATS[next];
    el.textContent = etat ? etat.sym : '';
    el.classList.add(etat ? etat.cls : (expected ? 'pres-exp' : 'pres-v'));
    el.setAttribute('aria-label', echapper(`${kidLabel(kk || {})} le ${Number(date.slice(8))}/${pad(CUR.m)} : ${etat ? etat.mot : 'non défini'}`));
    // Totaux en place.
    const kt = document.getElementById('kidtot_' + kid);
    if (kt) kt.textContent = days.reduce((n, d) => n + compte(kid, d.date), 0);
    // Le total du jour existe en double (en-tête et pied) : on met à jour les deux.
    setTotal(`[data-daytot="${Number(date.slice(8))}"]`,
      kids.reduce((n, k) => n + compte(k.id, date), 0));
    setGrandTotal();
    try { await STORE.setKidAttendance(kid, date, next); }
    catch (e) { if (cur) stat.set(key, cur); else stat.delete(key); toast('Erreur : ' + e.message, 'error'); render(); }
  };
}

/* ---------------- Vue : Bénévoles (liste nominative + présences) ----------------
 * Même mécanique que l'onglet Enfants (grille de présence + pré-encodage des
 * jours habituels), avec deux différences volontaires :
 *  - la fiche (nom, contact, jours habituels) n'est modifiable QUE par
 *    l'administration ; les employées encodent uniquement les présences ;
 *  - deux états seulement (présent / absent), pas de nuance « justifiée » ;
 *  - ces présences n'entrent JAMAIS dans l'onglet Statistiques (agrément
 *    enfants) : elles sont suivies séparément, pour la seule équipe bénévole. */
async function viewBenevoles() {
  const app = document.getElementById('app');
  const [tousBen, att] = await Promise.all([
    STORE.listBenevoles(ME.role === 'admin'),
    STORE.benevoleAttendanceForMonth(CUR.y, CUR.m),
  ]);
  const bens = tousBen.filter((b) => b.active !== false);
  const archives = tousBen.filter((b) => b.active === false);
  const benStatutDe = (a) => (a.status === 'absent' ? 'absent' : 'present');
  const stat = new Map();
  att.forEach((a) => stat.set(a.benevole_id + '|' + a.entry_date, benStatutDe(a)));
  const getSt = (id, date) => stat.get(id + '|' + date);
  const dim = daysInMonth(CUR.y, CUR.m);
  const days = [];
  for (let d = 1; d <= dim; d++) {
    const dow = new Date(CUR.y, CUR.m - 1, d).getDay();
    days.push({ d, dow, date: `${CUR.y}-${pad(CUR.m)}-${pad(d)}`, weekend: dow === 0 || dow === 6 });
  }
  const isExpected = (b, dow) => Array.isArray(b.days) && b.days.includes(dow);

  // Pré-encodage automatique des jours habituels — voir viewChildren() pour la
  // justification détaillée du mécanisme (mémorisé en base, une fois par mois).
  const _now = new Date();
  const monthIsCurrentOrFuture = ymNum(CUR.y, CUR.m) >= ymNum(_now.getFullYear(), _now.getMonth() + 1);
  const prefillKey = `${CUR.y}-${pad(CUR.m)}`;
  if (monthIsCurrentOrFuture && !anneeClose() && !APPLYING_BENEVOLES && !PREFILLED_BENEVOLES.has(prefillKey)) {
    PREFILLED_BENEVOLES.add(prefillKey);
    const dejaFait = new Set(await STORE.benevolePrefilledFor(CUR.y, CUR.m));
    const aMarquer = bens.filter((b) => !dejaFait.has(b.id)).map((b) => b.id);
    const toWrite = [];
    bens.forEach((b) => {
      if (dejaFait.has(b.id)) return;
      days.forEach((day) => {
        if (day.date < MIN_ISO) return;
        if (!isExpected(b, day.dow)) return;
        if (stat.get(b.id + '|' + day.date)) return;
        toWrite.push({ benevole_id: b.id, entry_date: day.date, status: 'present' });
      });
    });
    if (aMarquer.length) {
      APPLYING_BENEVOLES = true;
      try {
        if (toWrite.length) await STORE.setBenevoleAttendances(toWrite);
        await STORE.markBenevolePrefilled(CUR.y, CUR.m, aMarquer);
      }
      catch (e) { console.error('[benevoles:auto-prefill]', e); }
      finally { APPLYING_BENEVOLES = false; }
      if (toWrite.length) return render();
    }
  }

  const compte = (id, date) => (date >= MIN_ISO && getSt(id, date) === 'present') ? 1 : 0;
  const benPresentCount = (b) => days.reduce((n, day) => n + compte(b.id, day.date), 0);
  const dayPresentCount = (day) => bens.reduce((n, b) => n + compte(b.id, day.date), 0);
  const totalPresent = days.reduce((s, day) => s + dayPresentCount(day), 0);

  const headDays = days.map((day) =>
    `<th scope="col" class="daycol${jourCls(day)}${day.dow === 0 ? ' dim' : ''}"><div class="dnum">${day.d}</div><div class="dini">${DOW[day.dow][0]}</div></th>`).join('');

  const cellHtml = (b, day) => {
    if (day.date < MIN_ISO) {
      return `<td class="daycell${jourCls(day)}"><span class="presbtn pres-off"
        title="Aucun encodage avant le ${new Date(MIN_ISO).toLocaleDateString('fr-FR')}"></span></td>`;
    }
    const st = getSt(b.id, day.date);
    const expected = isExpected(b, day.dow);
    const etat = BEN_ETATS[st];
    const cls = etat ? etat.cls : (expected ? 'pres-exp' : 'pres-v');
    const sym = etat ? etat.sym : '';
    const lbl = `${benevoleLabel(b)} le ${day.d}/${pad(CUR.m)} : ${etat ? etat.mot : 'non défini'}`;
    return `<td class="daycell${jourCls(day)}"><button type="button" class="presbtn ${cls}" data-ben="${b.id}" data-date="${day.date}" title="Cliquer : présent → absent → non défini" aria-label="${echapper(lbl)}">${sym}</button></td>`;
  };
  const benRows = bens.length ? bens.map((b) => {
    const cells = days.map((day) => cellHtml(b, day)).join('');
    const nom = benevoleLabel(b);
    const esc = echapper(nom);
    const habituels = (b.days || []).length
      ? `<div class="kidmeta">Habituels : ${(b.days || []).slice().sort().map((w) => DOW[w]).join(' ')}</div>` : '';
    const contact = [b.email, b.phone].filter(Boolean)
      .map((t) => `<div class="kidmeta">${echapper(t)}</div>`).join('');
    return `<tr>
      <th scope="row" class="kidname">
        <div class="kidcell">
          <span class="avatar" style="background:${avatarColor(nom)}" aria-hidden="true">${echapper(initials(b))}</span>
          <div class="kidinfo">
            <button type="button" class="kidnom" data-fiche="${echapper(b.id)}"
              title="Voir la fiche du mois de ${echapper(nom)}">${echapper(nom)}</button>
            ${contact}${habituels}
          </div>
          ${ME.role === 'admin' ? `<div class="kidacts">
            <button class="iconbtn edit" data-editben="${b.id}" aria-label="Modifier ${esc}" title="Modifier (nom, contact, jours)"><span class="ic ic-crayon" aria-hidden="true"></span> </button>
            <button class="iconbtn del" data-archben="${b.id}" aria-label="Retirer ${esc} de la liste" title="Retirer de la liste"><span class="ic ic-poubelle" aria-hidden="true"></span> </button>
          </div>` : ''}
        </div>
      </th>
      ${cells}
      <td class="kidtot"><strong id="bentot_${b.id}">${benPresentCount(b)}</strong></td>
    </tr>`;
  }).join('') : `<tr><td colspan="${dim + 2}" class="muted" style="padding:16px">Aucun bénévole. Cliquez sur « + Ajouter un bénévole ».</td></tr>`;

  const totalCells = () => days.map((day) =>
    `<td class="daycell${jourCls(day)}"><strong data-daytotben="${day.d}">${dayPresentCount(day)}</strong></td>`).join('');
  const totalRow = `<tr class="totrow"><th scope="row" class="kidname">Total présents / jour</th>
    ${totalCells()}<td class="kidtot"><strong data-grandtotben>${totalPresent}</strong></td></tr>`;
  const dayCheckboxes = WEEK_ORDER.map((w) => `<label class="daychk"><input type="checkbox" class="bd" data-w="${w}"/> ${DOW[w]}</label>`).join(' ');

  const legende = `<span class="pres-leg"><span class="presbtn pres-p" aria-hidden="true">✓</span> Présent</span>
    <span class="pres-leg"><span class="presbtn pres-a" aria-hidden="true">✗</span> Absent</span>
    <span class="pres-leg"><span class="presbtn pres-v" aria-hidden="true"></span> Non défini</span>`;

  app.innerHTML = `${await toolbar(false, ME.role === 'admin'
      ? `<button class="small" id="benPdfBtn" title="Télécharge en PDF les présences et absences de chaque bénévole pour ${monthName(CUR.y, CUR.m)}"><span class="ic ic-document" aria-hidden="true"></span> PDF — Présences des bénévoles, ${monthName(CUR.y, CUR.m)}</button>`
        + ' <button id="bToggle" class="addkid">+ Ajouter un bénévole</button>' : '')}
    <div class="card">
      <h2 style="margin:0 0 4px">🙋 Présences des bénévoles — ${monthName(CUR.y, CUR.m)}</h2>
      ${ME.role === 'admin' ? `
      <div class="card sub hidden" id="addBenCard">
        <div class="row" style="align-items:end">
          <div><label for="bFirst">Prénom</label><input id="bFirst" placeholder="Prénom"/></div>
          <div><label for="bLast">Nom</label><input id="bLast" placeholder="Nom"/></div>
          <div><label for="bEmail">Email</label><input id="bEmail" type="email" placeholder="email@exemple.be"/></div>
          <div><label for="bPhone">Téléphone</label><input id="bPhone" type="tel" placeholder="04xx/xx xx xx"/></div>
        </div>
        <div style="margin-top:8px"><label>Jours habituels de présence</label><div class="daychks">${dayCheckboxes}</div></div>
        <div id="bMsg"></div>
        <div style="margin-top:10px; display:flex; gap:10px; flex-wrap:wrap">
          <button id="bAdd">+ Ajouter</button>
          <button class="gray" id="bCancel">Annuler</button>
        </div>
      </div>
      <div class="card hidden" id="editBenCard" style="background:#fbf6ec; margin-top:12px">
        <h3 style="margin-top:0">✏️ Modifier la fiche du bénévole</h3>
        <input type="hidden" id="ebId"/>
        <div class="row" style="align-items:end; max-width:900px">
          <div><label for="ebFirst">Prénom</label><input id="ebFirst"/></div>
          <div><label for="ebLast">Nom</label><input id="ebLast"/></div>
          <div><label for="ebEmail">Email</label><input id="ebEmail" type="email"/></div>
          <div><label for="ebPhone">Téléphone</label><input id="ebPhone" type="tel"/></div>
        </div>
        <div style="margin-top:6px"><label>Jours habituels de présence</label>
          <div class="daychks">${WEEK_ORDER.map((w) => `<label class="daychk"><input type="checkbox" class="ebd" data-w="${w}"/> ${DOW[w]}</label>`).join(' ')}</div></div>
        <div id="ebMsg"></div>
        <div style="margin-top:10px; display:flex; gap:10px; flex-wrap:wrap">
          <button class="green" id="ebSave"><span class="ic ic-disquette" aria-hidden="true"></span> Enregistrer</button>
          <button class="gray" id="ebCancel">Annuler</button>
        </div>
      </div>` : `
      <div class="msg">
        Vous encodez les <strong>présences</strong> ; les fiches des bénévoles (nom, email,
        téléphone, jours habituels) sont gérées par l'administration.<br>
        <strong>En cas de changement</strong> (coordonnées, jours habituels), signalez-le à
        un administrateur : <strong>${ADMINS_CONTACT}</strong>.
      </div>`}
      <div class="card sub hidden" id="ficheBenevole"></div>
      <div class="legbar">
        <div><span class="legtitle">Légende :</span> ${legende}</div>
        <p class="muted small" style="margin:0">Les jours habituels de chaque bénévole sont
          <strong>pré-encodés « présent » automatiquement</strong>.</p>
      </div>
      <div class="table-wrap attend-wrap" style="margin-top:8px"><table class="attend">
        <caption class="sr-only">Présences des bénévoles pour ${monthName(CUR.y, CUR.m)}.</caption>
        <thead>
          <tr><th scope="col" class="kidname">Bénévole</th>${headDays}<th scope="col" class="kidtot">Prés.</th></tr>
          ${totalRow}
        </thead>
        <tbody>${benRows}</tbody>
        <tfoot>${totalRow}</tfoot>
      </table></div>
      <div class="legbar foot">
        <div class="kidcount">🙋 <strong>${bens.length}</strong> bénévole${bens.length > 1 ? 's' : ''}</div>
        <div>${legende}</div>
      </div>
      ${ME.role === 'admin' && archives.length ? `
      <label class="daychk" style="margin-top:10px">
        <input type="checkbox" id="showArchBen"/> Afficher ${archives.length === 1 ? 'le bénévole retiré' : `les ${archives.length} bénévoles retirés`} de la liste
      </label>
      <div id="archListBen" class="card sub hidden" style="margin-top:8px">
        <p class="muted small" style="margin-top:0">Ces fiches sont conservées ; leurs présences déjà encodées ne sont
          pas perdues. « Réactiver » remet la fiche dans la grille ci-dessus.
          « <span class="ic ic-poubelle" aria-hidden="true"></span> » l'efface <strong>définitivement</strong>, avec toutes ses présences.</p>
        ${archives.map((b) => `<div class="row" style="align-items:center; gap:10px; margin-top:6px">
          <span class="avatar" style="background:${avatarColor(benevoleLabel(b))}" aria-hidden="true">${echapper(initials(b))}</span>
          <span style="flex:1">${echapper(benevoleLabel(b))}${b.email ? ` <span class="muted small">— ${echapper(b.email)}</span>` : ''}</span>
          <button class="small green" data-reactben="${b.id}">Réactiver</button>
          <button class="rowbtn danger" data-delben="${b.id}" title="Effacer définitivement ${echapper(benevoleLabel(b))} et toutes ses présences" aria-label="Effacer définitivement ${echapper(benevoleLabel(b))}"><span class="ic ic-poubelle" aria-hidden="true"></span> </button>
        </div>`).join('')}
      </div>` : ''}
      <p class="muted small">« Prés. » = jours de présence du bénévole ce mois-ci. Ces présences ne comptent
        pas dans l'onglet 📈 Statistiques (réservé aux enfants).</p>
    </div>`;
  wireToolbar();

  // PDF du mois (administration) : lu au moment du clic, donc à jour des cases
  // modifiées depuis l'affichage.
  const benPdf = document.getElementById('benPdfBtn');
  if (benPdf) benPdf.onclick = () => avecBarre(() => exportBenevolesPDF(
    bens.map((b) => {
      const pres = days.filter((day) => getSt(b.id, day.date) === 'present');
      const abs = days.filter((day) => getSt(b.id, day.date) === 'absent');
      return { nom: benevoleLabel(b), pres, abs };
    }),
    days.map((day) => ({ ...day, n: bens.filter((b) => getSt(b.id, day.date) === 'present').length }))))
    .catch((e) => toast('Export impossible : ' + e.message, 'error'));

  const addCard = document.getElementById('addBenCard');
  const bToggle = document.getElementById('bToggle');
  if (bToggle) bToggle.onclick = () => {
    addCard.classList.toggle('hidden');
    if (!addCard.classList.contains('hidden')) {
      document.getElementById('bFirst').focus();
      addCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  };
  const bCancel = document.getElementById('bCancel');
  if (bCancel) bCancel.onclick = () => addCard.classList.add('hidden');

  const readDays = (sel) => [...app.querySelectorAll(sel)].map((c) => Number(c.dataset.w));

  if (ME.role === 'admin') {
    document.getElementById('bAdd').onclick = async () => {
      const msg = document.getElementById('bMsg');
      try {
        await STORE.addBenevole(document.getElementById('bFirst').value, document.getElementById('bLast').value,
          document.getElementById('bEmail').value, document.getElementById('bPhone').value, readDays('input.bd:checked'));
        PREFILLED_BENEVOLES.clear(); toast('Bénévole ajouté(e)'); render();
      } catch (e) { msg.innerHTML = `<div class="msg error">${echapper(e.message)}</div>`; }
    };
    const editCard = document.getElementById('editBenCard');
    app.querySelectorAll('[data-editben]').forEach((btn) => btn.onclick = () => {
      const b = bens.find((x) => x.id === btn.dataset.editben) || {};
      document.getElementById('ebId').value = b.id || '';
      document.getElementById('ebFirst').value = b.first_name || '';
      document.getElementById('ebLast').value = b.last_name || '';
      document.getElementById('ebEmail').value = b.email || '';
      document.getElementById('ebPhone').value = b.phone || '';
      const set = new Set(b.days || []);
      app.querySelectorAll('input.ebd').forEach((c) => (c.checked = set.has(Number(c.dataset.w))));
      document.getElementById('ebMsg').innerHTML = '';
      editCard.classList.remove('hidden');
      editCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    document.getElementById('ebCancel').onclick = () => editCard.classList.add('hidden');
    document.getElementById('ebSave').onclick = async () => {
      const id = document.getElementById('ebId').value;
      const info = {
        first_name: document.getElementById('ebFirst').value,
        last_name: document.getElementById('ebLast').value,
        email: document.getElementById('ebEmail').value,
        phone: document.getElementById('ebPhone').value,
        days: readDays('input.ebd:checked'),
      };
      const avant = ((bens.find((x) => x.id === id) || {}).days || []).slice().sort().join(',');
      try {
        await STORE.setBenevoleInfo(id, info);
        if (avant !== info.days.slice().sort().join(',')) await STORE.clearBenevolePrefill(id);
        PREFILLED_BENEVOLES.clear(); toast('Fiche bénévole modifiée'); render();
      }
      catch (e) { document.getElementById('ebMsg').innerHTML = `<div class="msg error">${echapper(e.message)}</div>`; }
    };
    app.querySelectorAll('[data-archben]').forEach((btn) => btn.onclick = async () => {
      if (!confirm('Retirer ce bénévole de la liste ? (ses présences passées restent comptées)')) return;
      try { await STORE.setBenevoleActive(btn.dataset.archben, false); toast('Bénévole retiré(e)'); render(); }
      catch (e) { toast('Erreur : ' + e.message, 'error'); }
    });
    const showArch = document.getElementById('showArchBen');
    if (showArch) showArch.onchange = () =>
      document.getElementById('archListBen').classList.toggle('hidden', !showArch.checked);
    app.querySelectorAll('[data-delben]').forEach((btn) => btn.onclick = async () => {
      const b = tousBen.find((x) => x.id === btn.dataset.delben);
      if (!b) return;
      if (await effacerBenevole(b)) render();
    });
    app.querySelectorAll('[data-reactben]').forEach((btn) => btn.onclick = async () => {
      try { await STORE.setBenevoleActive(btn.dataset.reactben, true); toast('Bénévole remis(e) dans la liste'); render(); }
      catch (e) { toast('Erreur : ' + e.message, 'error'); }
    });
  }

  /* Fiche récapitulative du mois : présences/absences + coordonnées de contact
   * (la « riche fiche » demandée — email et téléphone). Consultable par tout
   * le monde, modification réservée à l'admin. */
  const fiche = document.getElementById('ficheBenevole');
  const compterFiche = (id) => {
    const c = { present: 0, absent: 0, attendus: 0 };
    days.forEach((day) => {
      if (day.date < MIN_ISO) return;
      const bb = bens.find((x) => x.id === id);
      if (bb && isExpected(bb, day.dow)) c.attendus++;
      const st = getSt(id, day.date);
      if (!st) return;
      c[st]++;
    });
    return c;
  };
  app.querySelectorAll('[data-fiche]').forEach((btn) => btn.onclick = () => {
    const b = bens.find((x) => x.id === btn.dataset.fiche) || {};
    const c = compterFiche(b.id);
    const encodes = c.present + c.absent;
    fiche.innerHTML = `
      <div class="row-between">
        <h3 style="margin:0">📄 ${echapper(benevoleLabel(b))} — ${monthName(CUR.y, CUR.m)}</h3>
        <button class="small gray" id="ficheCloseBen">Fermer</button>
      </div>
      <p class="muted small" style="margin:4px 0 12px">
        ${echapper([b.email, b.phone].filter(Boolean).join(' · ')) || 'Aucune coordonnée renseignée'}${(b.days || []).length
          ? ` · jours habituels : ${(b.days || []).slice().sort().map((w) => DOW[w]).join(' ')}` : ''}</p>
      <div class="stat-grid">
        <div class="stat"><div class="num pos">${c.present}</div><div class="lbl">Présences</div></div>
        <div class="stat"><div class="num neg">${c.absent}</div><div class="lbl">Absences</div></div>
        <div class="stat"><div class="num">${encodes}/${c.attendus || '—'}</div><div class="lbl">Jours encodés / attendus</div></div>
      </div>
      ${ME.role === 'admin' ? `<div style="margin-top:14px; border-top:1px solid var(--border); padding-top:12px">
        <button class="small red" id="ficheDelBen"><span class="ic ic-poubelle" aria-hidden="true"></span> Effacer définitivement ce bénévole</button>
        <span class="muted small"> — sa fiche et TOUTES ses présences, sans retour possible.
        Pour retirer le bénévole en gardant l'historique, utilisez <span class="ic ic-poubelle" aria-hidden="true"></span> dans la liste (retrait simple).</span>
      </div>` : ''}`;
    fiche.classList.remove('hidden');
    document.getElementById('ficheCloseBen').onclick = () => fiche.classList.add('hidden');
    const delBtn = document.getElementById('ficheDelBen');
    if (delBtn) delBtn.onclick = async () => {
      if (await effacerBenevole(b)) { fiche.classList.add('hidden'); render(); }
    };
    fiche.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  const setTotal = (sel, valeur) => app.querySelectorAll(sel).forEach((el) => (el.textContent = valeur));
  const setGrandTotal = () => setTotal('[data-grandtotben]',
    days.reduce((s, day) => s + bens.reduce((n, b) => n + compte(b.id, day.date), 0), 0));
  app.onclick = async (ev) => {
    const el = ev.target && ev.target.closest ? ev.target.closest('button.presbtn') : null;
    if (!el) return;
    if (anneeClose() && ME.role !== 'admin') {
      toast(`Année ${libelleAnnee(ANNEE_VUE)} close — encodage impossible.`, 'error');
      return;
    }
    const ben = el.dataset.ben, date = el.dataset.date, key = ben + '|' + date;
    const cur = stat.get(key);
    const next = BEN_SUIVANT[cur];
    if (next) stat.set(key, next); else stat.delete(key);
    el.classList.remove('pres-p', 'pres-a', 'pres-exp', 'pres-v');
    const day = days.find((d) => d.date === date);
    const bb = bens.find((b) => b.id === ben);
    const expected = !!(bb && day && isExpected(bb, day.dow));
    const etat = BEN_ETATS[next];
    el.textContent = etat ? etat.sym : '';
    el.classList.add(etat ? etat.cls : (expected ? 'pres-exp' : 'pres-v'));
    el.setAttribute('aria-label', echapper(`${benevoleLabel(bb || {})} le ${Number(date.slice(8))}/${pad(CUR.m)} : ${etat ? etat.mot : 'non défini'}`));
    const bt = document.getElementById('bentot_' + ben);
    if (bt) bt.textContent = days.reduce((n, d) => n + compte(ben, d.date), 0);
    setTotal(`[data-daytotben="${Number(date.slice(8))}"]`,
      bens.reduce((n, b) => n + compte(b.id, date), 0));
    setGrandTotal();
    try { await STORE.setBenevoleAttendance(ben, date, next); }
    catch (e) { if (cur) stat.set(key, cur); else stat.delete(key); toast('Erreur : ' + e.message, 'error'); render(); }
  };
}

/* Effacement DÉFINITIF d'un bénévole — même procédure que effacerEnfant(). */
async function effacerBenevole(b) {
  const n = await STORE.countBenevoleData(b.id);
  const ok1 = confirm(
    `Effacer DÉFINITIVEMENT ${benevoleLabel(b)} ?\n\n`
    + `Seront supprimées : sa fiche et ${n.benevole_attendance} présence(s)/absence(s) enregistrée(s), `
    + `sans retour possible.\n\nPour garder l'historique, utilisez plutôt le retrait de la liste.`);
  if (!ok1) return false;
  const ok2 = confirm(`Dernière confirmation : effacer ${benevoleLabel(b)} et son historique ?`);
  if (!ok2) return false;
  try {
    await STORE.deleteBenevole(b.id);
    toast(`${benevoleLabel(b)} effacé(e) définitivement`);
    return true;
  } catch (e) { toast('Erreur : ' + e.message, 'error'); return false; }
}

/* ---------------- Vue : Statistiques (graphiques) ---------------- */
async function viewStats() {
  // Onglet retiré de la navigation des employées : on refuse aussi l'accès direct
  // (état résiduel, retour arrière du navigateur) plutôt que d'afficher la vue.
  if (ME.role !== 'admin') { VIEW = 'sheet'; buildNav(); return viewSheet(); }
  const app = document.getElementById('app');
  /* Les quatre lectures de cette vue sont independantes : on les groupe.
   * Les trois dernieres ne servent qu'aux criteres d'agrement (admin) ; pour
   * une non-admin on ne les demande pas — la garde ci-dessus rend ce cas
   * theorique, mais la vue ne doit jamais lire ce qu'elle n'affiche pas. */
  const estAdmin = ME.role === 'admin';
  /* Période couverte : l'année scolaire du mois affiché, bornée à la mise en
   * service d'un côté et à aujourd'hui de l'autre. */
  const ANNEE = anneeScolaireDe(CUR.y, CUR.m);
  const auj = todayISO();
  const debut = debutAnnee(ANNEE) > MIN_ISO ? debutAnnee(ANNEE) : MIN_ISO;
  const fin = finAnnee(ANNEE) < auj ? finAnnee(ANNEE) : auj;
  const [all, kidsAll, attAnnee, prestationsAnnee, periodesStats, effectifsStats] = await Promise.all([
    STORE.allChildrenEntre(debut, fin),
    estAdmin ? STORE.listKids(true) : Promise.resolve([]),
    estAdmin ? STORE.kidAttendanceEntre(debut, fin) : Promise.resolve([]),
    estAdmin ? STORE.allEntriesEntre(debut, fin) : Promise.resolve([]),
    STORE.listPeriodes(),
    estAdmin ? STORE.stageEffectifsEntre(debut, fin) : Promise.resolve([]),
  ]);
  // Rien avant le premier jour d'accueil : sinon des jours d'ouverture fictifs
  // (issus d'un pré-encodage antérieur) tireraient la moyenne vers le bas.
  // Rien après aujourd'hui non plus : le pré-encodage des présences et le
  // pré-remplissage des prestations portent sur le MOIS ENTIER, jours à venir
  // compris. Sans cette borne, les statistiques et les critères d'agrément
  // comptaient des journées qui n'ont pas encore eu lieu — une prévision
  // présentée comme un constat.
  const inYear = all.filter((c) => c.entry_date >= KIDS_MIN_ISO && c.entry_date <= auj);
  const annualTotal = inYear.reduce((s, c) => s + (Number(c.children) || 0), 0);
  const dailyYear = inYear.length ? annualTotal / inYear.length : 0;

  // Détail mois par mois, dans l'ordre SCOLAIRE (août → juillet).
  // Le suivi commence avec la mise en service : pas de mois vides avant.
  const months = moisAnnee(ANNEE)
    .filter(({ y, m }) => ymNum(y, m) >= ymNum(MIN_YM.y, MIN_YM.m))
    .map(({ y, m }) => {
      const arr = inYear.filter((c) => c.entry_date.startsWith(`${y}-${pad(m)}`));
      const tot = arr.reduce((s, c) => s + (Number(c.children) || 0), 0);
      const d = new Date(y, m - 1, 1);
      return {
        short: d.toLocaleDateString('fr-FR', { month: 'short' }),
        long: d.toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }),
        days: arr.length, total: tot, avg: arr.length ? tot / arr.length : 0,
      };
    });
  const stats = { dailyYear, annualTotal, annualDays: inYear.length,
                  annee: libelleAnnee(ANNEE), debut, fin, months };

  /* ---- Critères d'agrément (public accueilli + ouverture) ----
   * Le calcul lit les prestations de TOUTES les employées : il est réservé à
   * l'administration. La vue est déjà refusée aux employées plus haut, donc
   * cette garde n'est jamais fausse aujourd'hui — elle est CONSERVÉE À DESSEIN :
   * c'est le dernier verrou avant une lecture de données cloisonnées, et il
   * doit survivre à une modification de la navigation. */
  let crit = null;
  if (ME.role === 'admin') {
  const kidById = {}; kidsAll.forEach((k) => (kidById[k.id] = k));
  /* Les présences de la grille sont écartées les jours de stage ou de fermeture
   * (la grille y est suspendue) ; les jours de stage sont ajoutés juste après,
   * avec le nombre encodé pour le stage. */
  const att = attAnnee.filter((a) => (a.entry_date || '') >= KIDS_MIN_ISO
    && !Util.periodeDu(periodesStats, a.entry_date));
  // Par jour d'ouverture : nombre d'enfants présents âgés de 6 à 15 ans.
  const byDay = {};
  att.forEach((a) => {
    if (statutDe(a) !== 'present') return;   // absence justifiée OU injustifiée
    const k = kidById[a.kid_id]; if (!k) return;
    (byDay[a.entry_date] = byDay[a.entry_date] || { total: 0, eligible: 0 }).total++;
    const age = ageAt(k.birthdate, a.entry_date);
    if (age == null || (age >= 6 && age <= 15)) byDay[a.entry_date].eligible++;
  });
  /* LES STAGES COMPTENT (décision de l'administration). Leurs enfants n'ont pas
   * de fiche, donc pas d'âge connu : ils sont comptés par défaut parmi les 6 à
   * 15 ans, exactement comme un enfant inscrit sans date de naissance. */
  let joursStageComptes = 0;
  effectifsStats.forEach((x) => {
    const per = Util.periodeDu(periodesStats, x.entry_date);
    const n = Number(x.count) || 0;
    if (!per || per.type !== 'stage' || n <= 0) return;
    if (x.entry_date < KIDS_MIN_ISO || x.entry_date > auj) return;
    byDay[x.entry_date] = { total: n, eligible: n };
    joursStageComptes++;
  });
  const openDays = Object.keys(byDay);
  const avgEligible = openDays.length
    ? openDays.reduce((s, d) => s + byDay[d].eligible, 0) / openDays.length : 0;
  // Écoles représentées parmi les enfants présents cette année.
  const presentKidIds = new Set(att.filter((a) => statutDe(a) === 'present').map((a) => a.kid_id));
  const schoolsPresent = new Set();
  presentKidIds.forEach((id) => { const s = (kidById[id] || {}).school; if (s) schoolsPresent.add(s); });
  const missingSchools = REQUIRED_SCHOOLS.filter((s) => !schoolsPresent.has(s));
  /* Semaines d'ouverture : semaines ISO totalisant au moins 2 h d'ouverture.
   * Un jour ne compte QUE SI DES ENFANTS ÉTAIENT PRÉSENTS (grille ou stage) :
   * l'équipe peut être à l'EDD sans aucun enfant (réunion, préparation), ce
   * n'est pas une ouverture. La durée d'un jour ouvert est la plus longue
   * présence d'une travailleuse ce jour-là : additionner les heures de deux
   * travailleuses présentes en même temps doublait la durée d'ouverture. */
  const joursAvecEnfants = new Set(inYear.filter((c) => Number(c.children) > 0).map((c) => c.entry_date));
  const dureeJour = {};
  prestationsAnnee.forEach((e) => {   // déjà borné à la période par la lecture
    if (!joursAvecEnfants.has(e.entry_date)) return;
    const w = effectiveWorked(e); if (!w) return;
    dureeJour[e.entry_date] = Math.max(dureeJour[e.entry_date] || 0, w);
  });
  const weekMinutes = {};
  Object.entries(dureeJour).forEach(([date, min]) => {
    const key = isoWeekKey(date); weekMinutes[key] = (weekMinutes[key] || 0) + min;
  });
  const openWeeks = Object.values(weekMinutes).filter((min) => min >= 120).length;
  const kidsNoBirth = kidsAll.filter((k) => k.active && !k.birthdate).length;
  const kidsNoSchool = kidsAll.filter((k) => k.active && !k.school).length;

  crit = [
    { ok: avgEligible >= 8,
      label: 'Au moins 8 enfants de 6 à 15 ans par jour (moyenne annuelle)',
      val: `${avgEligible.toFixed(1)} enfant(s)/jour`,
      note: [kidsNoBirth ? `${kidsNoBirth} enfant(s) sans date de naissance (comptés par défaut)` : '',
        joursStageComptes ? `dont ${joursStageComptes} jour(s) de stage (enfants comptés par défaut)` : '']
        .filter(Boolean).join(' · ') },
    { ok: missingSchools.length === 0,
      label: 'Enfants d’au moins deux implantations (Saint-Remacle et ARAHF)',
      val: schoolsPresent.size ? [...schoolsPresent].join(', ') : 'aucune renseignée',
      note: missingSchools.length ? `manque : ${missingSchools.join(', ')}` : (kidsNoSchool ? `${kidsNoSchool} enfant(s) sans école` : '') },
    { ok: openWeeks >= 20,
      label: 'Ouvert ≥ 2 h/semaine sur au moins 20 semaines',
      val: `${openWeeks} semaine(s) ≥ 2 h`,
      note: 'seuls comptent les jours où des enfants étaient présents' },
  ];
  }
  stats.crit = crit;   // le PDF doit contenir tout ce que l'écran affiche

  app.innerHTML = `${await toolbar(false)}
    <div class="card">
      <div class="row-between">
        <h2 style="margin:0">📈 Statistiques — année scolaire ${libelleAnnee(ANNEE)}</h2>
        <button class="small" id="statsPdfBtn" title="Télécharge en PDF les statistiques de fréquentation et les critères d'agrément de l'année ${libelleAnnee(ANNEE)}"><span class="ic ic-document" aria-hidden="true"></span> PDF — Statistiques ${libelleAnnee(ANNEE)}</button>
      </div>
      <div class="hero-stat">
        <div class="big">${dailyYear.toFixed(1)}</div>
        <div class="lbl2">enfants en moyenne <strong>par jour</strong> sur l'année scolaire ${libelleAnnee(ANNEE)}</div>
        <div class="muted small">${annualTotal} enfants encodés · ${inYear.length} jour(s) avec encodage</div>
      </div>
      ${crit ? `<h3 style="margin-top:20px">✅ Critères d'agrément — ${libelleAnnee(ANNEE)}</h3>
      <div class="table-wrap"><table>
        <thead><tr><th>Critère</th><th>Situation</th><th>État</th></tr></thead>
        <tbody>${crit.map((c) => `<tr>
          <td>${c.label}</td>
          <td>${echapper(c.val)}${c.note ? `<br><span class="muted small">${echapper(c.note)}</span>` : ''}</td>
          <td class="nowrap ${c.ok ? 'pos' : 'neg'}">${c.ok ? '✔ atteint' : '✘ non atteint'}</td>
        </tr>`).join('')}</tbody>
      </table></div>
      <p class="muted small" style="margin-top:8px">Renseignez l'<strong>école</strong> et la <strong>date de naissance</strong> de chaque enfant (onglet 🧒 Enfants) pour un calcul exact.</p>` : ''}
      <h3 class="muted" style="margin-top:22px">Moyenne d'enfants par jour, mois par mois</h3>
      <div style="position:relative; height:300px"><canvas id="chartMonthly"></canvas></div>
      <div class="table-wrap" style="margin-top:14px"><table>
        <thead><tr><th>Mois</th><th>Moyenne / jour</th><th>Total</th><th>Jours</th></tr></thead>
        <tbody>${months.map((m) => `<tr>
          <td style="text-transform:capitalize">${m.long}</td>
          <td><strong>${m.avg ? m.avg.toFixed(1) : '—'}</strong></td>
          <td>${m.total || '—'}</td><td>${m.days || '—'}</td></tr>`).join('')}</tbody>
      </table></div>
      <p class="muted small" style="margin-top:10px">Encodez les présences dans l'onglet 🧒 <strong>Enfants</strong> ; la moyenne annuelle se met à jour automatiquement.</p>
    </div>`;
  wireToolbar();

  /* Bouton branché DÈS LE RENDU. Il ne l'était qu'une fois la bibliothèque des
   * graphiques chargée : pendant ce chargement, un clic sur l'export ne faisait
   * rien, sans aucun message (mesuré). Le PDF part maintenant tout de suite,
   * avec le graphique s'il est prêt, sans lui sinon. */
  let graphique = null;
  document.getElementById('statsPdfBtn').onclick = () => avecBarre(() => exportStatsPDF(stats, graphique)).catch((e) => toast('Export impossible : ' + e.message, 'error'));

  if (!(await assurerChart())) {
    const c = document.getElementById('chartMonthly');
    if (c) c.replaceWith(Object.assign(document.createElement('p'), { className: 'muted small', textContent: 'Graphique indisponible — voir le tableau ci-dessous.' }));
    return;
  }
  if (CHART) { try { CHART.destroy(); } catch {} }   // libère le graphique précédent (évite une fuite mémoire)
  CHART = new Chart(document.getElementById('chartMonthly'), {
    type: 'bar',
    data: { labels: months.map((m) => m.short), datasets: [{ label: 'Moyenne/jour', data: months.map((m) => +m.avg.toFixed(1)), backgroundColor: '#2f9e44' }] },
    /* Hauteur FIXE (300 px, voir le conteneur) : en gardant ses proportions, le
     * graphique grandissait avec la largeur de l'écran et dépassait 500 px. */
    options: { animation: false, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true } } },
  });
  graphique = CHART;
}

/* Effacement DÉFINITIF d'un enfant — procédure unique, utilisée depuis sa fiche
 * comme depuis la liste des enfants retirés. Deux confirmations : la première
 * annonce ce qui sera perdu, la seconde demande de retaper le prénom.
 * Renvoie true si l'effacement a bien eu lieu. */
async function effacerEnfant(k) {
  let n;
  try { n = await STORE.countKidData(k.id); }
  catch (e) { toast('Erreur : ' + e.message, 'error'); return false; }
  if (!confirm(
    `Effacer DÉFINITIVEMENT ${kidLabel(k)} ?\n\n`
    + `Seront supprimées : sa fiche et ${n.kid_attendance} présence(s)/absence(s) enregistrée(s), `
    + `sur toutes les années.\n\n`
    + `Les statistiques déjà calculées en tiendront compte : les moyennes changeront.\n`
    + `Cette action est irréversible — faites une sauvegarde (bouton disquette, en haut à droite) avant.`)) return false;
  const saisi = prompt(`Confirmation : tapez le prénom « ${k.first_name} » pour effacer.`);
  if (saisi == null) return false;
  if (saisi.trim() !== (k.first_name || '').trim()) {
    toast('Prénom incorrect — effacement annulé.', 'error'); return false;
  }
  try {
    await STORE.deleteKid(k.id);
    PREFILLED_KIDS.clear();
    toast(`${kidLabel(k)} effacé définitivement`);
    return true;
  } catch (e) { toast('Effacement impossible : ' + e.message, 'error'); return false; }
}

/* ---------------- Bilan d'un enfant sur l'année scolaire ----------------
 * Août → juillet, pour ne pas devoir passer la fiche mois par mois.
 * Présences et jours attendus : comptés jusqu'à AUJOURD'HUI seulement — au-delà,
 * ce sont des présences pré-encodées, une prévision. Les absences, elles, sont
 * toutes listées, même à venir : une absence encodée d'avance est une vraie
 * information (rendez-vous, voyage annoncé). Stages et fermetures : ni attendus,
 * ni comptés, comme dans la grille. */
async function bilanAnneeEnfant(k, annee) {
  const debut = debutAnnee(annee) > KIDS_MIN_ISO ? debutAnnee(annee) : KIDS_MIN_ISO;
  const fin = finAnnee(annee);
  const [att, periodes] = await Promise.all([STORE.kidAttendanceEntre(debut, fin), STORE.listPeriodes()]);
  const st = new Map();
  att.filter((a) => a.kid_id === k.id).forEach((a) => st.set(a.entry_date, statutDe(a)));
  const auj = todayISO();
  const c = { present: 0, absent: 0, unjustified: 0, attendus: 0 };
  const absences = [];
  const parMois = moisAnnee(annee).map(({ y, m }) => ({ y, m, present: 0, absent: 0, unjustified: 0 }));
  parMois.forEach((pm) => {
    for (let d = 1; d <= daysInMonth(pm.y, pm.m); d++) {
      const date = `${pm.y}-${pad(pm.m)}-${pad(d)}`;
      if (date < debut || Util.periodeDu(periodes, date)) continue;
      const dow = new Date(pm.y, pm.m - 1, d).getDay();
      const s = st.get(date);
      if (s && s !== 'present') {
        c[s]++; pm[s]++;
        absences.push({ date, jour: d, m: pm.m, dow, st: s });
      }
      if (date > auj) continue;
      if (Array.isArray(k.days) && k.days.includes(dow)) c.attendus++;
      if (s === 'present') { c.present++; pm.present++; }
    }
  });
  return { c, absences, parMois, annee };
}
const libelleAbsence = (a) => `${DOW[a.dow]} ${pad(a.jour)}/${pad(a.m)}`;

/* ---------------- Export PDF de la fiche d'un enfant ---------------- */
// Reprend ce que la fiche affiche à l'écran : le bilan de l'année scolaire
// (août → juillet), mois par mois, et le détail de toutes les absences.
async function exportFichePDF(k, bilanAn) {
  const { c, absences, parMois, annee } = bilanAn;
  const titre = `Fiche de présence — ${kidLabel(k)}`;
  const sousTitre = `Année scolaire ${libelleAnnee(annee)} (août → juillet)`;
  const infos = [
    ['Année scolaire suivie', k.grade || '—'],
    ['Implantation', k.school || '—'],
    ['Date de naissance', k.birthdate ? k.birthdate.split('-').reverse().join('/') : '—'],
    ['Jours habituels', (k.days || []).length
      ? (k.days || []).slice().sort().map((w) => DOW[w]).join(' ') : '—'],
  ];
  const bilan = [
    ["Présences (à ce jour)", String(c.present)],
    ["Jours attendus (jours habituels, à ce jour)", String(c.attendus)],
    ['Absences justifiées', String(c.absent)],
    ['Absences injustifiées', String(c.unjustified)],
  ];
  const mois = parMois.map((pm) => [monthName(pm.y, pm.m), String(pm.present), String(pm.absent), String(pm.unjustified)]);
  const detail = absences.length
    ? absences.map((a) => [libelleAbsence(a), a.st === 'unjustified' ? 'Absence injustifiée' : 'Absence justifiée'])
    : [['—', 'Aucune absence sur l\'année']];

  if (!(await assurerPdf())) {           // repli impression, comme les autres exports
    const w = feuilleImpression();
    const tab = (t, l) => `<h3>${t}</h3><table border=1 cellpadding=5 style="border-collapse:collapse">`
      + l.map((r) => '<tr>' + r.map((c2) => `<td>${echapper(c2)}</td>`).join('') + '</tr>').join('') + '</table>';
    w.document.write(`<img src="assets/logo.svg" style="height:60px">
      <h2>${echapper(titre)} — ${echapper(sousTitre)}</h2>
      ${tab('Fiche', infos)}${tab("Bilan de l'année", bilan)}
      ${tab('Mois par mois', [['Mois', 'Présences', 'Abs. justifiées', 'Abs. injustifiées']].concat(mois))}
      ${tab('Détail des absences', detail)}
`);
    w.imprimer(); return;
  }
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  let y = await pdfHeader(doc, titre, sousTitre);
  const bloc = (head, body) => {
    doc.autoTable({ startY: y, head: [head], body: lignesPdf(body),
      styles: { fontSize: 10 }, headStyles: { fillColor: [59, 91, 219] } });
    y = doc.lastAutoTable.finalY + 8;
  };
  bloc(["Fiche de l'enfant", ''], infos);
  bloc(["Bilan de l'année", 'Nombre'], bilan);
  bloc(['Mois', 'Présences', 'Abs. justifiées', 'Abs. injustifiées'], mois);
  bloc(['Détail des absences', 'Motif'], detail);
  enregistrerPdf(doc, `fiche_${(kidLabel(k) || 'enfant').replace(/[^\w-]+/g, '-')}_${libelleAnnee(annee)}.pdf`);
}

/* ---------------- Export PDF : liste des enfants et jours habituels ----------------
 * Le document qu'on imprime pour l'afficher au local ou le glisser dans le
 * dossier : qui est inscrit, dans quelle école, en quelle année, né quand, et
 * quels jours on l'attend. Réservé à l'administration, comme les fiches.
 * Seuls les enfants ACTIFS y figurent : ceux qui ont été retirés de la liste
 * n'ont plus à être attendus. */
/* ---------------- Export PDF : présences par jour pour l'ONE ----------------
 * Ce que l'administration recopie sur le site de l'ONE : pour le mois affiché, le
 * NOMBRE d'enfants présents chaque jour de semaine — aucun nom. Mêmes comptes que
 * la ligne « Total présents / jour » de la grille : présences réelles un jour
 * ordinaire, nombre encodé un jour de stage, zéro un jour de fermeture.
 * Seuls les jours ÉCOULÉS sont repris, comme dans les statistiques : un mois en
 * cours contient déjà les présences pré-encodées des jours à venir, une prévision
 * qui n'a rien à faire dans une déclaration. */
async function exportPresencesONEPDF(jours) {
  const auj = todayISO();
  const retenus = jours.filter((j) => !j.weekend && j.date >= KIDS_MIN_ISO && j.date <= auj);
  const lignes = retenus.map((j) => [
    `${DOW[j.dow]} ${pad(j.d)}/${pad(CUR.m)}`,
    j.periode && j.periode.type === 'fermeture' ? '—' : String(j.n),
    j.periode ? (j.periode.type === 'stage' ? 'Stage' : 'Fermé')
      + (j.periode.intitule ? ' — ' + j.periode.intitule : '') : '',
  ]);
  const ouverts = retenus.filter((j) => j.n > 0);
  const total = ouverts.reduce((s, j) => s + j.n, 0);
  const moyenne = ouverts.length ? (total / ouverts.length).toFixed(1).replace('.', ',') : '—';
  const dernier = jours[jours.length - 1];
  const titre = "Présences par jour — déclaration ONE";
  const sousTitre = monthName(CUR.y, CUR.m) + (dernier && dernier.date > auj && retenus.length
    ? ` (jusqu'au ${dateCourte(retenus[retenus.length - 1].date)})` : '');
  const bilan = [
    ["Total des présences du mois", String(total)],
    ["Jours d'ouverture (au moins un enfant)", String(ouverts.length)],
    ['Moyenne par jour d\'ouverture', moyenne],
  ];
  if (!lignes.length) { toast("Aucun jour écoulé à déclarer pour ce mois.", 'error'); return; }

  if (!(await assurerPdf())) {
    const w = feuilleImpression();
    const tab = (h, l) => `<table border=1 cellpadding=5 style="border-collapse:collapse"><tr>${h.map((x) => `<th>${x}</th>`).join('')}</tr>`
      + l.map((r) => '<tr>' + r.map((c) => `<td>${echapper(c)}</td>`).join('') + '</tr>').join('') + '</table>';
    w.document.write(`<img src="assets/logo.svg" style="height:60px"><h2>${titre} — ${echapper(sousTitre)}</h2>
      ${tab(['Jour', "Enfants présents", 'Remarque'], lignes)}<h3>Bilan</h3>${tab(['', ''], bilan)}`);
    w.imprimer(); return;
  }
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  let y = await pdfHeader(doc, pourPdf(titre), pourPdf(sousTitre));
  doc.autoTable({ startY: y, head: [['Jour', 'Enfants présents', 'Remarque']], body: lignesPdf(lignes),
    styles: { fontSize: 10 }, headStyles: { fillColor: [59, 91, 219] },
    columnStyles: { 1: { halign: 'center', fontStyle: 'bold' } } });
  y = doc.lastAutoTable.finalY + 8;
  doc.autoTable({ startY: y, head: [['Bilan du mois', '']], body: lignesPdf(bilan),
    styles: { fontSize: 10 }, headStyles: { fillColor: [59, 91, 219] }, columnStyles: { 1: { halign: 'center' } } });
  enregistrerPdf(doc, `presences_ONE_${CUR.y}-${pad(CUR.m)}.pdf`);
}

/* ---------------- Export PDF : présences des bénévoles du mois ----------------
 * Une ligne par bénévole (jours de présence, nombre de présences et d'absences),
 * puis le nombre de bénévoles présents chaque jour où il y en a eu. */
async function exportBenevolesPDF(lignesBen, jours) {
  const titre = 'Présences des bénévoles';
  const sousTitre = monthName(CUR.y, CUR.m);
  const liste = (js) => (js.length ? js.map((j) => pad(j.d)).join(', ') : '—');
  const corps = lignesBen.length
    ? lignesBen.map((l) => [l.nom, liste(l.pres), String(l.pres.length), String(l.abs.length)])
    : [['Aucun bénévole', '', '', '']];
  const actifs = jours.filter((j) => j.n > 0);
  const parJour = actifs.length
    ? actifs.map((j) => [`${DOW[j.dow]} ${pad(j.d)}/${pad(CUR.m)}`, String(j.n)])
    : [['—', 'Aucune présence ce mois-ci']];
  const total = lignesBen.reduce((s, l) => s + l.pres.length, 0);
  const bilan = [['Total des présences du mois', String(total)],
    ['Jours avec au moins un bénévole', String(actifs.length)],
    ['Bénévoles venus au moins une fois', String(lignesBen.filter((l) => l.pres.length).length)]];

  if (!(await assurerPdf())) {
    const w = feuilleImpression();
    const tab = (h, l) => `<table border=1 cellpadding=5 style="border-collapse:collapse"><tr>${h.map((x) => `<th>${x}</th>`).join('')}</tr>`
      + l.map((r) => '<tr>' + r.map((c) => `<td>${echapper(c)}</td>`).join('') + '</tr>').join('') + '</table>';
    w.document.write(`<img src="assets/logo.svg" style="height:60px"><h2>${titre} — ${echapper(sousTitre)}</h2>
      ${tab(['Bénévole', 'Jours de présence', 'Présences', 'Absences'], corps)}
      <h3>Bénévoles présents par jour</h3>${tab(['Jour', 'Bénévoles'], parJour)}
      <h3>Bilan</h3>${tab(['', ''], bilan)}`);
    w.imprimer(); return;
  }
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  let y = await pdfHeader(doc, titre, sousTitre);
  const bleu = { fillColor: [59, 91, 219] };
  doc.autoTable({ startY: y, head: [['Bénévole', 'Jours de présence', 'Présences', 'Absences']], body: lignesPdf(corps),
    styles: { fontSize: 10 }, headStyles: bleu, columnStyles: { 2: { halign: 'center' }, 3: { halign: 'center' } } });
  y = doc.lastAutoTable.finalY + 8;
  doc.autoTable({ startY: y, head: [['Jour', 'Bénévoles présents']], body: lignesPdf(parJour),
    styles: { fontSize: 10 }, headStyles: bleu, columnStyles: { 1: { halign: 'center' } } });
  y = doc.lastAutoTable.finalY + 8;
  doc.autoTable({ startY: y, head: [['Bilan du mois', '']], body: lignesPdf(bilan),
    styles: { fontSize: 10 }, headStyles: bleu, columnStyles: { 1: { halign: 'center' } } });
  enregistrerPdf(doc, `presences_benevoles_${CUR.y}-${pad(CUR.m)}.pdf`);
}

async function exportListeEnfantsPDF(kids) {
  const titre = 'Liste des enfants';
  const sousTitre = `Au ${new Date().toLocaleDateString('fr-FR')} · ${kids.length} enfant${kids.length > 1 ? 's' : ''}`;
  // Jours dans l'ordre de la semaine (lundi d'abord) : la liste interne
  // commence au dimanche, ce qui se lit mal sur un document affiché au mur.
  const joursDe = (k) => {
    const d = k.days || [];
    const l = WEEK_ORDER.filter((w) => d.includes(w)).map((w) => DOW[w]);
    return l.length ? l.join(' ') : '—';
  };
  const corps = kids.map((k) => [
    kidLabel(k),
    k.grade || '—',
    k.school || '—',
    k.birthdate ? k.birthdate.split('-').reverse().join('/') : '—',
    joursDe(k),
  ]);
  /* Combien d'enfants attendus chaque jour : c'est la question qu'on se pose en
   * lisant cette liste, autant y répondre plutôt que de faire compter. */
  const parJour = WEEK_ORDER
    .map((w) => ({ w, n: kids.filter((k) => (k.days || []).includes(w)).length }))
    .filter((x) => x.n > 0)
    .map((x) => [DOW_FULL[x.w], String(x.n)]);
  const entetes = ['Enfant', 'Année', 'École', 'Naissance', 'Jours habituels'];

  if (!(await assurerPdf())) {           // repli impression, comme les autres exports
    const w = feuilleImpression();
    const tab = (t, e, l) => `<h3>${echapper(t)}</h3><table border=1 cellpadding=5 style="border-collapse:collapse">`
      + `<tr>${e.map((h) => `<th>${echapper(h)}</th>`).join('')}</tr>`
      + l.map((r) => '<tr>' + r.map((c) => `<td>${echapper(c)}</td>`).join('') + '</tr>').join('') + '</table>';
    w.document.write(`<img src="assets/logo.svg" style="height:60px">
      <h2>${echapper(titre)} — ${echapper(sousTitre)}</h2>
      ${tab('Enfants inscrits', entetes, corps)}
      ${parJour.length ? tab('Effectif attendu par jour', ['Jour', 'Enfants attendus'], parJour) : ''}
      <p>Seuls les enfants actifs figurent dans cette liste.</p>
`);
    w.imprimer(); return;
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  const BLEU = [59, 91, 219];
  let y = await pdfHeader(doc, titre, sousTitre);
  doc.autoTable({
    startY: y,
    head: [entetes],
    body: lignesPdf(corps),
    styles: { fontSize: 10 },
    columnStyles: { 0: { cellWidth: 52 }, 1: { cellWidth: 18 }, 3: { cellWidth: 24 } },
    headStyles: { fillColor: BLEU },
  });
  y = doc.lastAutoTable.finalY + 10;

  if (parJour.length) {
    // Saut de page si le second tableau ne tient plus.
    if (y + 14 + parJour.length * 10 > doc.internal.pageSize.getHeight() - 18) { doc.addPage(); y = 20; }
    doc.setFontSize(12); doc.setTextColor(0);
    doc.text('Effectif attendu par jour', 14, y); y += 6;
    doc.autoTable({
      startY: y,
      head: [['Jour', 'Enfants attendus']],
      body: lignesPdf(parJour),
      styles: { fontSize: 10 },
      columnStyles: { 0: { cellWidth: 40 }, 1: { cellWidth: 34, halign: 'right' } },
      headStyles: { fillColor: BLEU },
    });
    y = doc.lastAutoTable.finalY + 8;
  }
  doc.setFontSize(9); doc.setTextColor(110);
  doc.text(pourPdf('Seuls les enfants actifs figurent dans cette liste.'), 14, y);
  enregistrerPdf(doc, `liste_enfants_${todayISO()}.pdf`);
}

/* ---------------- Export PDF des statistiques de l'année scolaire ----------------
 * Le PDF doit contenir TOUT ce que l'onglet Statistiques affiche : c'est lui
 * qui part dans le dossier d'agrément, et il ne doit rien laisser à retrouver
 * à l'écran. Dans l'ordre : la moyenne d'enfants par jour, les critères
 * d'agrément avec leur état, le graphique mensuel, puis le tableau mois par
 * mois. Une page est ajoutée dès que la suivante ne tient plus. */
async function exportStatsPDF(stats, chartMonthly) {
  const titre = "Statistiques de fréquentation";
  const sousTitre = `Année scolaire ${stats.annee}`;
  const lignesMois = stats.months.map((m) => [
    m.long.charAt(0).toUpperCase() + m.long.slice(1),
    m.avg ? m.avg.toFixed(1) : '—',
    m.total || '—',
    m.days || '—',
  ]);

  // Repli impression si jsPDF reste indisponible (hors ligne).
  if (!(await assurerPdf())) {
    const w = feuilleImpression();
    const tableau = (entetes, lignes) =>
      `<table border=1 cellpadding=5 style="border-collapse:collapse">
        <tr>${entetes.map((h) => `<th>${h}</th>`).join('')}</tr>
        ${lignes.map((r) => `<tr>${r.map((c) => `<td>${echapper(c)}</td>`).join('')}</tr>`).join('')}
      </table>`;
    w.document.write(`<img src="assets/logo.svg" style="height:60px">
      <h2>${titre} — ${sousTitre}</h2>
      <ul>
        <li>Moyenne d'enfants par jour : <b>${stats.dailyYear.toFixed(1)}</b></li>
        <li>Total d'enfants encodés : <b>${stats.annualTotal}</b> sur ${stats.annualDays} jour(s)</li>
        <li>Période : du ${stats.debut} au ${stats.fin}</li>
      </ul>
      ${stats.crit ? `<h3>Critères d'agrément</h3>${tableau(['Critère', 'Situation', 'État'],
        stats.crit.map((c) => [c.label, c.val + (c.note ? ' — ' + c.note : ''), c.ok ? 'atteint' : 'non atteint']))}` : ''}
      ${chartMonthly ? `<h3>Moyenne d'enfants par jour, mois par mois</h3><img src="${chartMonthly.toBase64Image()}" style="max-width:100%"/>` : ''}
      <h3>Détail mensuel</h3>${tableau(['Mois', 'Moyenne / jour', 'Total', 'Jours'], lignesMois)}
`);
    w.imprimer(); return;
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  const BLEU = [59, 91, 219];
  const BAS = doc.internal.pageSize.getHeight() - 18;
  let y = await pdfHeader(doc, titre, sousTitre);

  // Saut de page dès que le bloc suivant ne tient plus.
  const place = (hauteur) => { if (y + hauteur > BAS) { doc.addPage(); y = 20; } };
  const sousTitreBloc = (texte) => {
    place(14);
    doc.setTextColor(0); doc.setFontSize(12);
    doc.text(texte, 14, y); y += 6;
  };

  // 1. Synthèse de l'année.
  doc.autoTable({
    startY: y,
    head: [[`Fréquentation — année scolaire ${stats.annee}`, 'Valeur']],
    body: [
      ["Moyenne d'enfants par jour", stats.dailyYear.toFixed(1) + ' enfants'],
      ["Total d'enfants encodés", stats.annualTotal + ' enfants'],
      ['Jours avec encodage', String(stats.annualDays)],
      ['Période prise en compte', `du ${stats.debut} au ${stats.fin}`],
    ].map((r) => r.map(pourPdf)),
    styles: { fontSize: 11 }, headStyles: { fillColor: BLEU },
  });
  y = doc.lastAutoTable.finalY + 10;

  // 2. Critères d'agrément — la raison d'être du document.
  if (stats.crit && stats.crit.length) {
    sousTitreBloc("Critères d'agrément");
    doc.autoTable({
      startY: y,
      head: [['Critère', 'Situation', 'État']],
      body: lignesPdf(stats.crit.map((c) => [
        c.label,
        c.val + (c.note ? '\n' + c.note : ''),
        c.ok ? 'atteint' : 'non atteint',
      ])),
      styles: { fontSize: 9, cellPadding: 3 },
      columnStyles: { 0: { cellWidth: 78 }, 2: { cellWidth: 26, halign: 'center' } },
      headStyles: { fillColor: BLEU },
      // Vert si le critère est atteint, rouge sinon : lisible d'un coup d'œil.
      didParseCell: (data) => {
        if (data.section !== 'body' || data.column.index !== 2) return;
        const ok = data.cell.raw === 'atteint';
        data.cell.styles.textColor = ok ? [47, 122, 62] : [190, 50, 40];
        data.cell.styles.fontStyle = 'bold';
      },
    });
    y = doc.lastAutoTable.finalY + 10;
  }

  // 3. Graphique mensuel.
  if (chartMonthly) {
    // Proportions RÉELLES du graphique affiché : une valeur fixe l'étirait.
    const cv = chartMonthly.canvas;
    const hauteur = Math.min(180 * 0.42, 180 * ((cv && cv.height && cv.width) ? cv.height / cv.width : 0.42));
    place(hauteur + 14);
    sousTitreBloc("Moyenne d'enfants par jour, mois par mois");
    doc.addImage(chartMonthly.toBase64Image('image/png', 1), 'PNG', 14, y, 180, hauteur);
    y += hauteur + 10;
  }

  // 4. Détail mensuel chiffré, sous le graphique.
  sousTitreBloc('Détail mensuel');
  doc.autoTable({
    startY: y,
    head: [['Mois', 'Moyenne / jour', 'Total', 'Jours encodés']],
    body: lignesPdf(lignesMois),
    styles: { fontSize: 10 },
    columnStyles: { 1: { halign: 'right' }, 2: { halign: 'right' }, 3: { halign: 'right' } },
    headStyles: { fillColor: BLEU },
  });

  enregistrerPdf(doc, `statistiques_${stats.annee}.pdf`);
}

/* ---------------- Vue : Utilisateurs (admin) ---------------- */
/* Enregistre les dates de contrat d'une employée. Les jours déjà écrits hors
 * contrat (typiquement : mois pré-remplis avant l'engagement) sont supprimés,
 * après confirmation. Renvoie false si rien n'a été enregistré. */
async function enregistrerContrat(p, debut, fin) {
  if (debut && fin && fin < debut) {
    toast('La fin du contrat précède son début.', 'error');
    return false;
  }
  const futur = { ...p, contrat_debut: debut, contrat_fin: fin };
  const aSupprimer = (await STORE.entriesForEmployee(p.id))
    .map((e) => e.entry_date).filter((d) => horsContrat(futur, d)).sort();
  if (aSupprimer.length && !confirm(`${aSupprimer.length} jour(s) déjà écrit(s) sur la feuille de ${p.full_name} `
      + `tombent hors contrat (${contratLibelle(futur)}) et seront supprimés. Continuer ?`)) return false;
  try {
    await STORE.setContrat(p.id, debut, fin);
    if (aSupprimer.length) await STORE.deleteEntries(p.id, aSupprimer);
    toast(`Contrat de ${p.full_name} : ${contratLibelle(futur) || 'sans date'}`
      + (aSupprimer.length ? ` — ${aSupprimer.length} jour(s) supprimé(s)` : ''));
    render();
    return true;
  } catch (e) {
    toast('Erreur : ' + e.message, 'error');
    return false;
  }
}

async function viewEmployees() {
  const app = document.getElementById('app');
  const profs = await STORE.listProfiles();
  const nbAdmins = profs.filter((p) => p.role === 'admin' && p.active).length;
  const rows = profs.map((p) => {
    const isLastAdmin = p.role === 'admin' && nbAdmins <= 1;
    /* Actions en ICÔNES. Avec des libellés, cette colonne occupait trois lignes
     * par utilisateur : le tableau devenait illisible. Chaque icône porte son
     * intitulé en infobulle et en aria-label, et une légende sous le tableau
     * les rappelle. */
    const activeBtn = p.role === 'employee'
      ? (p.active
          ? `<button class="rowbtn" data-arch="${p.id}" title="Archiver — retire de la liste en conservant l'historique" aria-label="Archiver ${echapper(p.full_name)}"><span class="ic ic-archiver" aria-hidden="true"></span> </button>`
          : `<button class="rowbtn ok" data-react="${p.id}" title="Réactiver ce compte" aria-label="Réactiver ${echapper(p.full_name)}"><span class="ic ic-annuler" aria-hidden="true"></span></button>`)
      : '';
    // Suppression définitive. Interdite sur son propre compte (on se couperait
    // l'accès) et sur le dernier administrateur (plus personne pour gérer).
    const suppr = (p.id === ME.id || isLastAdmin) ? ''
      : `<button class="rowbtn danger" data-del="${p.id}" title="Supprimer définitivement ce compte et ses données" aria-label="Supprimer ${echapper(p.full_name)}"><span class="ic ic-poubelle" aria-hidden="true"></span> </button>`;
    // Sélecteur de rôle. On empêche de retirer le dernier administrateur (sinon
    // plus personne ne pourrait gérer les utilisateurs).
    const roleSel = `<select class="rolesel" data-role="${p.id}" ${isLastAdmin ? 'disabled title="Dernier administrateur"' : ''}>
        <option value="employee" ${p.role === 'employee' ? 'selected' : ''}>Employé(e)</option>
        <option value="admin" ${p.role === 'admin' ? 'selected' : ''}>Administrateur</option>
      </select>`;
    // Solde de départ : uniquement pour les employées (un admin ne preste pas d'heures suivies ici).
    const soldeCell = p.role === 'employee'
      ? `<td class="nowrap"><input class="opening" data-open="${p.id}" style="width:96px;text-align:center"
           value="${p.opening_minutes ? fmtDelta(p.opening_minutes) : ''}" placeholder="0h00"
           aria-label="Solde de départ de ${echapper(p.full_name)}" /></td>`
      : '<td class="muted">—</td>';
    // Dates de contrat : uniquement pour les employées, la fin est facultative.
    const contratCell = p.role === 'employee'
      ? `<td class="nowrap contrat-cell">
         <label><span class="muted small">du</span> <input type="date" class="contrat" data-contrat="${p.id}" data-bord="debut" value="${p.contrat_debut || ''}"
           title="Début du contrat" aria-label="Début du contrat de ${echapper(p.full_name)}" /></label>
         <label><span class="muted small">au</span> <input type="date" class="contrat" data-contrat="${p.id}" data-bord="fin" value="${p.contrat_fin || ''}"
           title="Fin du contrat (facultative)" aria-label="Fin du contrat de ${echapper(p.full_name)}" /></label></td>`
      : '<td class="muted">—</td>';
    return `<tr>
      <td class="nowrap">${echapper(p.full_name)} <button class="rowbtn" data-name="${p.id}" title="Modifier le nom" aria-label="Modifier le nom de ${echapper(p.full_name)}"><span class="ic ic-crayon" aria-hidden="true"></span> </button></td>
      <td class="nowrap">${p.email ? echapper(p.email) : '—'} <button class="rowbtn" data-email="${p.id}" title="Modifier l'email" aria-label="Modifier l'email de ${echapper(p.full_name)}"><span class="ic ic-crayon" aria-hidden="true"></span> </button></td>
      <td>${roleSel}</td>
      ${soldeCell}
      ${contratCell}
      <td>${p.active ? '<span class="badge validated">Actif</span>' : '<span class="badge refused">Archivé</span>'}</td>
      <td class="actions">
        <button class="rowbtn" data-reset="${p.id}" title="Envoyer un email de réinitialisation du mot de passe" aria-label="Réinitialiser le mot de passe de ${echapper(p.full_name)}"><span class="ic ic-courriel" aria-hidden="true"></span> </button>
        ${activeBtn}
        ${suppr}
      </td>
    </tr>`;
  }).join('');
  // Aperçu du report : ce que chaque employée emporterait dans la nouvelle année.
  const emps = profs.filter((x) => x.role === 'employee' && x.active);
  const soldesFin = await Promise.all(emps.map(async (x) => ({
    p: x, cloture: (await monthSummary(x.id, ANNEE + 1, 7)).closing,
  })));

  /* Le solde reporté est FIGÉ à l'ouverture de l'année, comme convenu : il ne
   * bouge pas tout seul. Mais l'administration peut encore corriger une année
   * close, et cette correction ne remonte pas. On compare donc ce qui est
   * enregistré à ce que les prestations donnent aujourd'hui — sans quoi
   * personne ne saurait qu'il faut cliquer sur « Recalculer ». */
  const reports = ANNEE > MIN_YM.y ? await Promise.all(emps.map(async (x) => ({
    p: x,
    enregistre: await openingMinutes(x.id, ANNEE),
    recalcule: await soldeRecalcule(x.id, ANNEE),
  }))) : [];
  const aCorriger = reports.filter((r) => r.enregistre !== r.recalcule);

  /* Ce qui a déjà été encodé dans l'année ouverte. On l'annonce avant de
   * proposer de la refermer : refermer ne supprime rien, mais il faut le dire
   * plutôt que de le laisser deviner. */
  const [prestAnnee, presAnnee] = ANNEE > MIN_YM.y
    ? await Promise.all([
        STORE.allEntriesEntre(debutAnnee(ANNEE), finAnnee(ANNEE)),
        STORE.kidAttendanceEntre(debutAnnee(ANNEE), finAnnee(ANNEE)),
      ])
    : [[], []];

  app.innerHTML = `<div class="card">
      <div class="row-between">
        <h2 style="margin:0">📅 Année scolaire ${libelleAnnee(ANNEE)}</h2>
        <button class="small green" id="nouvelleAnnee">Ouvrir l'année ${libelleAnnee(ANNEE + 1)}</button>
      </div>
      <p class="muted small" style="margin-top:8px">
        L'encodage est ouvert du <strong>1<sup>er</sup> août ${ANNEE}</strong> au <strong>31 juillet ${ANNEE + 1}</strong>.
        ${ANNEE > MIN_YM.y ? `Les années précédentes restent consultables via le sélecteur d'année, en lecture seule pour les employé(e)s.` : ''}
      </p>
      ${anneeAEcheance() ? `<div class="msg error">Cette année scolaire est terminée depuis le ${finAnnee(ANNEE)}.
        Ouvrez la suivante pour continuer à encoder.</div>` : ''}
      <div class="table-wrap"><table>
        <thead><tr><th>Employé(e)</th><th>Solde au 31 juillet ${ANNEE + 1}</th></tr></thead>
        <tbody>${soldesFin.map(({ p, cloture }) => `<tr>
          <td>${echapper(p.full_name)}</td>
          <td class="${cloture >= 0 ? 'pos' : 'neg'}"><strong>${fmtDelta(cloture)}</strong></td>
        </tr>`).join('') || '<tr><td colspan="2" class="muted">Aucun(e) employé(e) actif(ve).</td></tr>'}</tbody>
      </table></div>
      <p class="muted small" style="margin-top:8px">
        À l'ouverture de la nouvelle année, ces soldes deviennent le <strong>solde de départ</strong> du 1<sup>er</sup> août ${ANNEE + 1} :
        rien ne se perd. Les enfants et leurs jours habituels sont conservés — vous retirerez ceux qui partent
        et ajouterez les nouveaux. L'année ${libelleAnnee(ANNEE)} passe alors en lecture seule pour les employé(e)s ;
        vous pourrez encore la corriger.
      </p>
      ${ANNEE > MIN_YM.y ? `<div class="row-between" style="margin-top:14px;gap:12px;flex-wrap:wrap;align-items:center">
        <p class="muted small" style="margin:0;flex:1;min-width:240px">
          Le <strong>solde reporté au 1<sup>er</sup> août ${ANNEE}</strong> a été figé à l'ouverture de l'année :
          il ne bouge pas tout seul. Si vous corrigez une année close, remettez-le à jour ici.
        </p>
        <button class="small" id="recalcSoldes"><span class="ic ic-recalculer" aria-hidden="true"></span> Recalculer les soldes reportés</button>
      </div>
      ${aCorriger.length ? `<div class="msg error" style="margin-top:8px">
        ⚠️ ${aCorriger.length === 1 ? 'Un solde reporté ne correspond plus' : `${aCorriger.length} soldes reportés ne correspondent plus`}
        aux prestations encodées :
        <ul style="margin:6px 0 0 18px">${aCorriger.map((r) =>
          `<li>${echapper(r.p.full_name)} : figé à <strong>${fmtDelta(r.enregistre)}</strong>,
           recalculé à <strong>${fmtDelta(r.recalcule)}</strong></li>`).join('')}</ul>
      </div>` : ''}` : ''}
      ${ANNEE > MIN_YM.y ? `<div class="row-between" style="margin-top:16px;gap:12px;flex-wrap:wrap;align-items:center">
        <p class="muted small" style="margin:0;flex:1;min-width:220px">
          <strong>Ouverte par erreur ?</strong> Vous pouvez refermer ${libelleAnnee(ANNEE)} et revenir à
          ${libelleAnnee(ANNEE - 1)} — les employé(e)s y encoderont de nouveau.
          ${(prestAnnee.length || presAnnee.length)
            ? `Rien n'est supprimé : les <strong>${prestAnnee.length} prestation(s)</strong> et
               <strong>${presAnnee.length} présence(s)</strong> déjà encodées en ${libelleAnnee(ANNEE)}
               sont conservées et réapparaîtront si vous la rouvrez.`
            : `Aucune donnée n'a encore été encodée en ${libelleAnnee(ANNEE)}.`}
        </p>
        <button class="small gray" id="retourAnnee"><span class="ic ic-annuler" aria-hidden="true"></span> Revenir à ${libelleAnnee(ANNEE - 1)}</button>
      </div>` : ''}
    </div>
    <div class="card">
      <div class="row-between"><h2>👥 Utilisateurs</h2><button class="small" id="addBtn">+ Ajouter un utilisateur</button></div>
      <div class="table-wrap"><table id="usersTable">
        <thead><tr><th>Nom</th><th>Email</th><th>Rôle</th>
          <th title="Heures supplémentaires (ou à récupérer) au 1er août 2026">Solde de départ</th>
          <th title="Hors de ces dates, la feuille de prestations n'a rien à encoder">Contrat</th>
          <th>Statut</th><th>Actions</th></tr></thead>
        <tbody>${rows}</tbody></table></div>
      <div class="msg">
        <strong>Solde de départ</strong> — heures supplémentaires (ou à récupérer) de chaque employé(e)
        <strong>au 1<sup>er</sup> août 2026</strong>, reprises de votre ancien suivi.
        À saisir <strong>une seule fois</strong> : ensuite le programme cumule tout seul.
        Formats acceptés : <code>12h30</code>, <code>12:30</code>, <code>12</code>, et
        <code>-3h15</code> pour des heures à récupérer.
      </div>
      <p class="muted small">
        Le <strong>rôle</strong> se change directement dans la liste (le dernier administrateur ne peut pas être rétrogradé).
        « <span class="ic ic-crayon" aria-hidden="true"></span> » modifie le nom ou l'email ; « <span class="ic ic-courriel" aria-hidden="true"></span> » envoie un email de réinitialisation du mot de passe.
        <strong>Actions :</strong> <span class="ic ic-crayon" aria-hidden="true"></span> modifier · <span class="ic ic-courriel" aria-hidden="true"></span> envoyer un email de réinitialisation du mot de passe ·
        <span class="ic ic-archiver" aria-hidden="true"></span> archiver (retire de la liste en conservant l'historique) · <span class="ic ic-annuler" aria-hidden="true"></span> réactiver ·
        <span class="ic ic-poubelle" aria-hidden="true"></span> <strong>supprimer définitivement</strong> le compte et son historique.
        ${isCloud() ? "L'email modifié sert de contact/réinitialisation." : ''}
      </p>
    </div>
    <div class="card hidden" id="addForm">
      <h3>Nouvel utilisateur</h3>
      <div class="row">
        <div><label for="nName">Nom complet</label><input id="nName" placeholder="Prénom Nom"/></div>
        <div><label for="nEmail">Email</label><input id="nEmail" type="email" placeholder="prenom@ecole.be"/></div>
        <div><label for="nPwd">Mot de passe initial</label><input id="nPwd" placeholder="au moins 6 caractères"/></div>
        <div><label for="nDebut">Début de contrat <span class="muted small">(facultatif)</span></label><input id="nDebut" type="date"/></div>
      </div>
      <div id="addMsg"></div>
      <p class="muted small">Les nouveaux comptes sont créés comme <strong>Employé(e)</strong> ; vous pourrez ensuite changer leur rôle dans la liste.
        ${MODE === 'firebase' ? 'La création ne vous déconnecte pas.' : ''}</p>
      <button id="saveEmp" style="margin-top:10px">Créer</button>
    </div>
    <div class="card" id="dataCard">
      <h2>🗄️ Données</h2>
      <p class="muted small">Sauvegardez régulièrement vos données : c'est votre protection
        en cas de perte ou de fausse manipulation.</p>
      <h3 style="margin-bottom:6px">Sauvegarde / export</h3>
      <div class="row" style="flex-wrap:wrap; gap:10px">
        <button class="small" id="expJson" title="Sauvegarde complète de toutes les données, pour une restauration"><span class="ic ic-telecharger" aria-hidden="true"></span> Sauvegarde complète (JSON)</button>
        <button class="small" id="expCsvPresta" title="Tableau Excel de toutes les prestations encodées, une ligne par jour et par employé(e)"><span class="ic ic-telecharger" aria-hidden="true"></span> Excel (CSV) — Prestations des employé(e)s</button>
        <button class="small" id="expCsvKids" title="Tableau Excel de toutes les présences et absences des enfants, une ligne par enfant et par jour"><span class="ic ic-telecharger" aria-hidden="true"></span> Excel (CSV) — Présences des enfants</button>
      </div>
      <h3 style="margin:16px 0 6px">Restauration</h3>
      <p class="muted small" style="margin-top:0">Réimporte une sauvegarde <strong>JSON</strong>. ${isCloud()
        ? `Le contenu de la sauvegarde est <strong>réinjecté par-dessus</strong> les données actuelles : ce qui existait
           déjà est écrasé, mais <strong>ce qui a été ajouté depuis la sauvegarde n'est pas supprimé</strong>.
           Les comptes de connexion ne sont pas modifiés.`
        : `Les données existantes sont <strong>remplacées</strong>.`} Faites d'abord un export.</p>
      <div class="row" style="flex-wrap:wrap; gap:10px">
        <input id="impFile" type="file" accept="application/json,.json" aria-label="Fichier de sauvegarde JSON à restaurer" style="max-width:100%"/>
        <button class="small red" id="impBtn"><span class="ic ic-envoyer" aria-hidden="true"></span> Restaurer</button>
      </div>
    </div>`;

  /* Ouverture d'une nouvelle année scolaire.
   * Les soldes sont écrits AVANT de changer l'année : si l'écriture échoue en
   * cours de route, l'année reste ouverte et l'opération est simplement à
   * refaire — jamais une année neuve avec des soldes manquants. */
  const nouvelle = document.getElementById('nouvelleAnnee');
  if (nouvelle) nouvelle.onclick = async () => {
    const suivante = ANNEE + 1;
    const detail = soldesFin.map(({ p, cloture }) => `  · ${p.full_name} : ${fmtDelta(cloture)}`).join('\n');
    if (!confirm(
      `Ouvrir l'année scolaire ${libelleAnnee(suivante)} ?\n\n`
      + `Soldes reportés au 1er août ${suivante} :\n${detail || '  (aucun(e) employé(e) actif(ve))'}\n\n`
      + `Les enfants et leurs jours habituels sont conservés.\n`
      + `L'année ${libelleAnnee(ANNEE)} passera en lecture seule pour les employé(e)s ; `
      + `vous pourrez encore la corriger.`)) return;
    nouvelle.disabled = true;
    try {
      for (const { p, cloture } of soldesFin) await STORE.setSoldeAnnee(p.id, suivante, cloture);
      await STORE.setAnneeScolaire(suivante);
      CUR.y = ANNEE + 1; CUR.m = 8;   // on se place en août de la nouvelle année
      await chargerAnnee();
      PREFILLED_KIDS.clear(); PREFILLED_SHEETS.clear();
      toast(`Année ${libelleAnnee(ANNEE)} ouverte`);
      render();
    } catch (e) {
      console.error('[nouvelle-annee]', e);
      nouvelle.disabled = false;
      toast("Ouverture impossible : " + e.message, 'error');
    }
  };

  /* Recalcul des soldes reportés — administration seule (tout cet onglet l'est).
   * On réécrit TOUTES les années depuis la première : corriger seulement la
   * dernière laisserait un écart ancien figé dans les reports intermédiaires,
   * qu'on voit encore en consultant une année passée. */
  const recalc = document.getElementById('recalcSoldes');
  if (recalc) recalc.onclick = async () => {
    if (!aCorriger.length) { toast('Les soldes reportés sont déjà à jour.'); return; }
    const detail = aCorriger.map((r) =>
      `  · ${r.p.full_name} : ${fmtDelta(r.enregistre)} → ${fmtDelta(r.recalcule)}`).join('\n');
    if (!confirm(
      `Recalculer les soldes reportés au 1er août ${ANNEE} ?\n\n${detail}\n\n`
      + `Aucune prestation n'est modifiée : seul le report de début d'année est remis à jour.`)) return;
    recalc.disabled = true;
    try {
      for (const { p } of aCorriger) {
        for (let a = MIN_YM.y + 1; a <= ANNEE; a++) {
          await STORE.setSoldeAnnee(p.id, a, await soldeRecalcule(p.id, a));
        }
      }
      toast('Soldes reportés recalculés');
      render();
    } catch (e) {
      console.error('[recalcul-soldes]', e);
      recalc.disabled = false;
      toast('Recalcul impossible : ' + e.message, 'error');
    }
  };

  /* Retour à l'année précédente. Symétrique de l'ouverture, et tout aussi
   * explicite : on ne supprime AUCUNE donnée, on déplace seulement la borne de
   * ce qui est encodable. Les soldes de départ de l'année refermée restent
   * enregistrés ; ils seront recalculés si on la rouvre. */
  const retour = document.getElementById('retourAnnee');
  if (retour) retour.onclick = async () => {
    const precedente = ANNEE - 1;
    if (!confirm(
      `Revenir à l'année scolaire ${libelleAnnee(precedente)} ?\n\n`
      + `${libelleAnnee(ANNEE)} sera refermée, et les employé(e)s encoderont de nouveau `
      + `en ${libelleAnnee(precedente)}.\n\n`
      + `Aucune donnée n'est supprimée : ${prestAnnee.length} prestation(s) et `
      + `${presAnnee.length} présence(s) déjà encodées en ${libelleAnnee(ANNEE)} sont conservées, `
      + `et réapparaîtront si vous rouvrez cette année.`)) return;
    retour.disabled = true;
    try {
      await STORE.setAnneeScolaire(precedente);
      // On se replace sur le mois en cours s'il appartient à l'année rouverte,
      // sinon sur son mois d'août : c'est là qu'on veut reprendre l'encodage.
      const d = new Date();
      if (anneeScolaireDe(d.getFullYear(), d.getMonth() + 1) === precedente) {
        CUR.y = d.getFullYear(); CUR.m = d.getMonth() + 1;
      } else { CUR.y = precedente; CUR.m = 8; }
      await chargerAnnee();
      PREFILLED_KIDS.clear(); PREFILLED_SHEETS.clear();
      toast(`Retour à l'année ${libelleAnnee(precedente)}`);
      render();
    } catch (e) {
      console.error('[retour-annee]', e);
      retour.disabled = false;
      toast('Retour impossible : ' + e.message, 'error');
    }
  };

  document.getElementById('addBtn').onclick = () => document.getElementById('addForm').classList.toggle('hidden');
  document.getElementById('saveEmp').onclick = async () => {
    const msg = document.getElementById('addMsg');
    try {
      const full_name = document.getElementById('nName').value.trim();
      const email = document.getElementById('nEmail').value.trim();
      const password = document.getElementById('nPwd').value;
      if (!full_name || !email || password.length < 6) {
        msg.innerHTML = '<div class="msg error">Nom, email et mot de passe (6+ caractères) requis.</div>'; return;
      }
      const debut = document.getElementById('nDebut').value;
      const cree = await STORE.addProfile({ full_name, email, password, role: 'employee' }); // rôle toujours employée
      if (debut) await STORE.setContrat(cree.id, debut, '');   // compte neuf : aucun jour à supprimer
      toast('Employé(e) ajouté(e)'); render();
    } catch (e) { msg.innerHTML = `<div class="msg error">${echapper(e.message)}</div>`; }
  };
  app.querySelectorAll('[data-name]').forEach((b) => b.onclick = async () => {
    const p = profs.find((x) => x.id === b.dataset.name) || {};
    const name = prompt('Nom complet (Prénom Nom) :', p.full_name || '');
    if (name == null) return;
    try { await STORE.setFullName(b.dataset.name, name); toast('Nom mis à jour'); render(); }
    catch (e) { toast('Erreur : ' + e.message, 'error'); }
  });
  app.querySelectorAll('select.rolesel').forEach((s) => s.onchange = async () => {
    const p = profs.find((x) => x.id === s.dataset.role) || {};
    const role = s.value, label = role === 'admin' ? 'administrateur' : 'employé(e)';
    if (!confirm(`Changer le rôle de ${p.full_name} en « ${label} » ?`)) { s.value = p.role; return; }
    try { await STORE.setRole(s.dataset.role, role); toast('Rôle mis à jour'); render(); }
    catch (e) { s.value = p.role; toast('Erreur : ' + e.message, 'error'); }
  });
  // Solde de départ : enregistré à la sortie du champ (ou sur Entrée).
  app.querySelectorAll('input.opening').forEach((inp) => {
    const p = profs.find((x) => x.id === inp.dataset.open) || {};
    const initial = p.opening_minutes || 0;
    const enregistrer = async () => {
      const minutes = parseHM(inp.value);
      if (minutes === null) {
        toast('Solde non compris. Écrivez par exemple 12h30, ou -3h15.', 'error');
        inp.value = initial ? fmtDelta(initial) : '';
        inp.focus();
        return;
      }
      if (minutes === initial) { inp.value = minutes ? fmtDelta(minutes) : ''; return; }
      try {
        await STORE.setOpeningMinutes(inp.dataset.open, minutes);
        toast(`Solde de départ de ${p.full_name} : ${fmtDelta(minutes)}`);
        render();
      } catch (e) {
        inp.value = initial ? fmtDelta(initial) : '';
        toast('Erreur : ' + e.message, 'error');
      }
    };
    inp.onchange = enregistrer;
    inp.onkeydown = (ev) => { if (ev.key === 'Enter') inp.blur(); };
  });
  /* Dates de contrat : enregistrées en QUITTANT le champ, pas à chaque
   * « change » — en tapant l'année chiffre par chiffre, Chrome signale des
   * dates intermédiaires (0002, 0020, 0202…) qui déclencheraient chacune une
   * suppression. */
  app.querySelectorAll('input.contrat').forEach((inp) => {
    const p = profs.find((x) => x.id === inp.dataset.contrat) || {};
    const initial = (inp.dataset.bord === 'debut' ? p.contrat_debut : p.contrat_fin) || '';
    inp.onblur = async () => {
      if (inp.value === initial) return;
      const ligne = inp.closest('tr');
      const debut = ligne.querySelector('input.contrat[data-bord="debut"]').value;
      const fin = ligne.querySelector('input.contrat[data-bord="fin"]').value;
      if (!(await enregistrerContrat(p, debut, fin))) inp.value = initial;
    };
    inp.onkeydown = (ev) => { if (ev.key === 'Enter') inp.blur(); };
  });
  app.querySelectorAll('[data-email]').forEach((b) => b.onclick = async () => {
    const p = profs.find((x) => x.id === b.dataset.email) || {};
    const email = prompt(`Nouvel email pour ${p.full_name} :`, p.email || '');
    if (email == null) return;
    try { await STORE.setEmail(b.dataset.email, email); toast('Email mis à jour'); render(); }
    catch (e) { toast('Erreur : ' + e.message, 'error'); }
  });
  /* Suppression définitive d'un compte.
   * Deux confirmations : la première annonce précisément ce qui sera effacé
   * (on interroge d'abord la base), la seconde demande de taper le nom — une
   * action irréversible ne doit pas tenir à un clic malheureux. */
  app.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => {
    const p = profs.find((x) => x.id === b.dataset.del) || {};
    let n;
    try { n = await STORE.countUserData(p.id); }
    catch (e) { toast('Erreur : ' + e.message, 'error'); return; }
    const detail = `${n.day_entries} prestation(s), ${n.months} mois, `
      + `${n.templates ? 'son horaire type' : 'aucun horaire type'}`;
    if (!confirm(
      `Supprimer DÉFINITIVEMENT le compte de ${p.full_name} ?\n\n`
      + `Seront effacés : ${detail}.\n\n`
      + `Cette action est irréversible. Si vous souhaitez seulement retirer la personne `
      + `sans perdre son historique, utilisez « Archiver » à la place.\n\n`
      + `Faites une sauvegarde (bouton disquette, en haut à droite) avant de continuer.`)) return;
    const saisi = prompt(`Confirmation : tapez le nom exact « ${p.full_name} » pour supprimer.`);
    if (saisi == null) return;
    if (saisi.trim() !== (p.full_name || '').trim()) { toast('Nom incorrect — suppression annulée.', 'error'); return; }
    try {
      await STORE.deleteProfile(p.id);
      // Le compte de CONNEXION survit à la suppression du profil : sans cette
      // étape, la personne pourrait se reconnecter et un profil vierge serait recréé.
      if (isCloud()) {
        alert(`Compte supprimé de l'application.\n\nIMPORTANT : l'accès de connexion existe toujours. `
          + `Pour l'empêcher définitivement de se reconnecter, supprimez aussi ${p.email || 'son adresse'} `
          + `dans la console Firebase (Authentication → Users).`);
      }
      toast(`Compte de ${p.full_name} supprimé`); render();
    } catch (e) { toast('Suppression impossible : ' + e.message, 'error'); }
  });
  app.querySelectorAll('[data-reset]').forEach((b) => b.onclick = async () => {
    const p = profs.find((x) => x.id === b.dataset.reset) || {};
    if (!p.email) { toast("Cet utilisateur n'a pas d'email.", 'error'); return; }
    if (!isCloud()) { toast("Envoi d'email disponible uniquement en mode cloud.", 'error'); return; }
    if (!confirm(`Envoyer un email de réinitialisation à ${p.email} ?`)) return;
    try { await STORE.sendPasswordReset(p.email); toast('Email de réinitialisation envoyé à ' + p.email); }
    catch (e) { toast('Erreur : ' + e.message, 'error'); }
  });
  app.querySelectorAll('[data-arch]').forEach((b) => b.onclick = async () => {
    try { if (confirm('Archiver cet(te) employé(e) ? Ses données restent consultables.')) { await STORE.setActive(b.dataset.arch, false); toast('Employé(e) archivé(e)'); render(); } }
    catch (e) { toast('Erreur : ' + e.message, 'error'); }
  });
  app.querySelectorAll('[data-react]').forEach((b) => b.onclick = async () => {
    try { await STORE.setActive(b.dataset.react, true); toast('Employé(e) réactivé(e)'); render(); }
    catch (e) { toast('Erreur : ' + e.message, 'error'); }
  });

  // --- Données & confidentialité (export / restauration / rétention) ---
  document.getElementById('expJson').onclick = () => backupJSON();
  document.getElementById('impBtn').onclick = async () => {
    const f = document.getElementById('impFile').files[0];
    if (!f) { toast('Choisissez d\'abord un fichier de sauvegarde.', 'error'); return; }
    // Le message doit décrire le comportement RÉEL, qui diffère selon le mode :
    // remplacement en mode démo, réinjection par-dessus (fusion) en mode cloud.
    if (!confirm(isCloud()
      ? "Restaurer cette sauvegarde ?\n\nSon contenu sera réinjecté par-dessus les données actuelles.\nCe qui a été ajouté depuis la sauvegarde NE SERA PAS supprimé."
      : 'Restaurer cette sauvegarde ? Les données actuelles seront REMPLACÉES.')) return;
    try {
      const parsed = JSON.parse(await f.text());
      const counts = await STORE.importAll(parsed);
      const n = Object.values(counts).reduce((a, b) => a + b, 0);
      toast(`Sauvegarde restaurée (${n} enregistrement(s)).`); render();
    } catch (e) { toast('Restauration impossible : ' + e.message, 'error'); }
  };
  document.getElementById('expCsvPresta').onclick = async () => {
    try {
      const data = await STORE.exportAll();
      const nameById = {}; (data.profiles || []).forEach((p) => (nameById[p.id] = p.full_name));
      // Sans la colonne « Temps de midi », une ligne « 14:00 → 18:00, presté 195 »
      // était incompréhensible : les 45 minutes déduites n'apparaissaient nulle part.
      /* La colonne « Motif » est indispensable depuis les journées entières :
       * sans elle, une journée récupérée apparaît à 0 minute sans explication. */
      const rows = [['Employé(e)', 'Date', 'Prévu début', 'Prévu fin', 'Réel début', 'Réel fin',
        'Temps de midi (min)', 'Presté (min)', 'Écart (min)', 'Motif', 'Justification']];
      (data.day_entries || [])
        .slice().sort((a, b) => (a.entry_date + a.employee_id).localeCompare(b.entry_date + b.employee_id))
        .forEach((e) => {
          const p = plannedMinutes(e), w = effectiveWorked(e);
          rows.push([nameById[e.employee_id] || e.employee_id, e.entry_date,
            e.planned_start || '', e.planned_end || '', e.start_time || '', e.end_time || '',
            estJourType(e) ? 0 : breakMinutes(e), w, w - p,
            JOUR_TYPES[e.jour_type] || '', e.justification || '']);
        });
      const nom = `prestations_${todayISO()}.csv`;
      downloadFile(nom, toCSV(rows), 'text/csv;charset=utf-8');
      toast(`Tableau téléchargé : ${nom} (dossier Téléchargements)`);
    } catch (e) { toast('Export impossible : ' + e.message, 'error'); }
  };
  document.getElementById('expCsvKids').onclick = async () => {
    try {
      const data = await STORE.exportAll();
      const kidById = {}; (data.kids || []).forEach((k) => (kidById[k.id] = k));
      /* La colonne « Statut » est indispensable : le fichier contient AUSSI les
       * absences. Sans elle, sous un en-tête « Date de présence », une absence
       * était comptée comme une présence — y compris dans un dossier d'agrément. */
      const rows = [['Nom', 'Prénom', 'Date', 'Statut']];
      const MOTS = { present: 'Présent', absent: 'Absence justifiée', unjustified: 'Absence injustifiée' };
      (data.kid_attendance || [])
        .slice().sort((a, b) => (a.entry_date + a.kid_id).localeCompare(b.entry_date + b.kid_id))
        .forEach((a) => {
          const k = kidById[a.kid_id] || {};
          rows.push([k.last_name || '', k.first_name || '', a.entry_date, MOTS[statutDe(a)]]);
        });
      const nom = `presences_enfants_${todayISO()}.csv`;
      downloadFile(nom, toCSV(rows), 'text/csv;charset=utf-8');
      toast(`Tableau téléchargé : ${nom} (dossier Téléchargements)`);
    } catch (e) { toast('Export impossible : ' + e.message, 'error'); }
  };
}

/* ---------------- Logo pour les PDF (SVG → PNG dataURL, mis en cache) ---------------- */
let _logoCache;
function _loadImage(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}
async function logoDataURL() {
  if (_logoCache !== undefined) return _logoCache;
  // Utilise le vrai logo (assets/logo.png) s'il existe, sinon le SVG par défaut.
  const img = (await _loadImage('assets/logo.png')) || (await _loadImage('assets/logo.svg'));
  if (!img) { _logoCache = null; return null; }
  try {
    const c = document.createElement('canvas');
    c.width = img.naturalWidth || 320; c.height = img.naturalHeight || 200;
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    _logoCache = { url: c.toDataURL('image/png'), w: c.width, h: c.height };
  } catch { _logoCache = null; }
  return _logoCache;
}
// En-tête commun des PDF : logo + titre.
/* Les polices standard de jsPDF n'écrivent qu'un jeu de caractères restreint :
 * l'apostrophe typographique « ’ » disparaissait purement et simplement
 * (« Enfants d’au moins » devenait « Enfants dau moins »), et « ≥ » ressortait
 * déformé. On normalise le texte À L'ENTRÉE DU PDF seulement — l'écran garde
 * sa typographie. */
const pourPdf = (v) => String(v == null ? '' : v)
  .replace(/[\u2018\u2019]/g, "'")
  .replace(/[\u201C\u201D]/g, '"')
  .replace(/\u2265/g, '>=').replace(/\u2264/g, '<=')
  .replace(/\u2212/g, '-').replace(/[\u2013\u2014]/g, '-')
  .replace(/\u2026/g, '...')
  .replace(/\u00A0/g, ' ');
// Normalise chaque cellule d'un tableau autoTable.
const lignesPdf = (lignes) => lignes.map((r) => r.map(pourPdf));

async function pdfHeader(doc, title, subtitle) {
  const logo = await logoDataURL();
  if (logo) { const h = 18, w = h * (logo.w / logo.h); doc.addImage(logo.url, 'PNG', 14, 10, w, h); }
  doc.setFontSize(16); doc.setTextColor(0); doc.text('EDD Jardin Sauvage', 14, 36);
  doc.setFontSize(13); doc.setTextColor(40); doc.text(title, 14, 44);
  if (subtitle) { doc.setFontSize(10); doc.setTextColor(110); doc.text(subtitle, 14, 50); }
  return 56; // ordonnée de départ pour la suite
}

/* ---------------- Export PDF : récapitulatif global (toutes les employées) ---------------- */
// `data` = [{ p, s, mo }] déjà calculé par viewRecap.
async function exportRecapPDF(data) {
  const title = 'Récapitulatif mensuel';
  const sub = monthName(CUR.y, CUR.m);
  const statusLbl = (st) => ({ open: 'En cours', validated: 'Validé' }[st] || 'En cours');
  const body = data.map(({ p, s, mo }) => [
    p.full_name + (p.active ? '' : ' (archivé(e))'),
    fmtHM(s.planned), fmtHM(s.worked), fmtDelta(s.delta), fmtHM(s.carryIn), fmtDelta(s.closing),
    moisSousContrat(p, CUR.y, CUR.m) ? statusLbl(mo.status) : 'Hors contrat',
  ]);

  if (!(await assurerPdf())) { // repli impression
    const w = feuilleImpression();
    w.document.write(`<img src="assets/logo.svg" style="height:60px"><h2>${title} — ${sub}</h2>
      <table border=1 cellpadding=5 style="border-collapse:collapse"><tr><th>Employé(e)</th><th>Prévu</th><th>Presté</th><th>Écart</th><th>Reporté</th><th>Cumulé</th><th>Statut</th></tr>
      ${body.map((r) => '<tr>' + r.map((c) => `<td>${echapper(c)}</td>`).join('') + '</tr>').join('')}</table>
`);
    w.imprimer(); return;
  }
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  const startY = await pdfHeader(doc, title, sub);
  doc.autoTable({
    startY,
    head: [['Employé(e)', 'Prévu', 'Presté', 'Écart mois', 'Solde reporté', 'Solde cumulé', 'Statut']],
    body: lignesPdf(body), styles: { fontSize: 10 }, headStyles: { fillColor: [59, 91, 219] },
  });
  enregistrerPdf(doc, `recapitulatif_${CUR.y}-${pad(CUR.m)}.pdf`);
}

/* ---------------- Export PDF : fiche de prestations ---------------- */
async function exportSheetPDF(empId) {
  const prof = await currentEmpProfile(empId);
  const entries = await STORE.entriesForMonth(empId, CUR.y, CUR.m);
  const byDate = {}; entries.forEach((e) => (byDate[e.entry_date] = e));
  const dim = daysInMonth(CUR.y, CUR.m);
  const sum = await monthSummary(empId, CUR.y, CUR.m);
  const body = [];
  for (let d = 1; d <= dim; d++) {
    const date = `${CUR.y}-${pad(CUR.m)}-${pad(d)}`;
    const e = byDate[date]; if (!e || horsContrat(prof, date)) continue;
    const planned = plannedMinutes(e), worked = effectiveWorked(e);
    if (!planned && !worked) continue;
    body.push([`${pad(d)}/${pad(CUR.m)}`,
      e.planned_start || '—', e.planned_end || '—',
      e.start_time || '—', e.end_time || '—',
      (!estJourType(e) && breakMinutes(e)) ? fmtBreak(breakMinutes(e)) : '—',   // sinon l'écart semble inexpliqué
      fmtHM(worked), fmtHM(worked - planned),
      // Sans le motif, un ecart de -3h30 resterait inexplique sur le document.
      [JOUR_TYPES[e.jour_type], e.justification].filter(Boolean).join(' — ')]);
  }

  if (!(await assurerPdf())) { // repli impression
    const w = feuilleImpression();
    w.document.write(`<img src="assets/logo.svg" style="height:60px"><h2>Prestations — ${echapper(prof.full_name)} — ${monthName(CUR.y, CUR.m)}</h2>
      <table border=1 cellpadding=5 style="border-collapse:collapse"><tr><th>Date</th><th>Prévu début</th><th>Prévu fin</th><th>Réel début</th><th>Réel fin</th><th>Midi</th><th>Presté</th><th>Écart</th><th>Justif.</th></tr>
      ${body.map((r) => '<tr>' + r.map((c) => `<td>${echapper(c)}</td>`).join('') + '</tr>').join('')}</table>
      <p><b>Total presté:</b> ${fmtHM(sum.worked)} — <b>Solde cumulé:</b> ${fmtHM(sum.closing)}</p>
`);
    w.imprimer(); return;
  }
  const { jsPDF } = window.jspdf;
  const doc = new jsPDF();
  const startY = await pdfHeader(doc, `Prestations — ${prof.full_name}`, monthName(CUR.y, CUR.m));
  doc.autoTable({
    startY,
    head: [['Date', 'Prévu déb.', 'Prévu fin', 'Réel déb.', 'Réel fin', 'Midi', 'Presté', 'Écart', 'Justification']],
    body: lignesPdf(body), styles: { fontSize: 9 }, headStyles: { fillColor: [59, 91, 219] },
  });
  let y = doc.lastAutoTable.finalY + 10;
  doc.setFontSize(11); doc.setTextColor(0);
  doc.text(`Total prévu : ${fmtHM(sum.planned)}      Total presté : ${fmtHM(sum.worked)}`, 14, y);
  doc.text(`Écart du mois : ${fmtHM(sum.delta)}      Solde reporté : ${fmtHM(sum.carryIn)}      Solde cumulé : ${fmtHM(sum.closing)}`, 14, y + 7);
  doc.text('Signature employé(e) : ______________        Signature responsable : ______________', 14, y + 24);
  enregistrerPdf(doc, `prestations_${prof.full_name.replace(/\s/g, '_')}_${CUR.y}-${pad(CUR.m)}.pdf`);
}

/* ---------------- Déconnexion ---------------- */
async function doLogout(auto) {
  stopIdleTimer();
  try { await STORE.signOut(); } catch (e) { console.error('[logout]', e); }
  ME = null;
  if (auto) { try { sessionStorage.setItem('autoLogout', '1'); } catch {} }
  location.reload();
}

/* ---------------- Déconnexion automatique après inactivité ---------------- */
const IDLE_MINUTES = 15;
let _idleTimer = null, _idleLast = 0;
function resetIdleTimer() {
  if (!ME) return;
  // Throttle : au plus une réinitialisation toutes les 5 s (évite de recréer un
  // timer à chaque pixel de défilement/souris sur mobile).
  const now = Date.now();
  if (now - _idleLast < 5000) return;
  _idleLast = now;
  clearTimeout(_idleTimer);
  _idleTimer = setTimeout(() => doLogout(true), IDLE_MINUTES * 60 * 1000);
}
const IDLE_EVENTS = ['click', 'keydown', 'mousemove', 'touchstart', 'scroll', 'change'];
function startIdleTimer() {
  IDLE_EVENTS.forEach((ev) => window.addEventListener(ev, resetIdleTimer, { passive: true }));
  resetIdleTimer();
}
// Retire aussi les écouteurs : `stopIdleTimer` prétendait tout défaire alors
// qu'il ne coupait que le minuteur. Sans conséquence tant que la déconnexion
// recharge la page — mais c'est précisément ce sur quoi il ne faut pas compter.
function stopIdleTimer() {
  clearTimeout(_idleTimer);
  IDLE_EVENTS.forEach((ev) => window.removeEventListener(ev, resetIdleTimer));
}

/* ---------------- Filet de sécurité global ---------------- */
window.addEventListener('error', (ev) => {
  console.error('[window.error]', ev.error || ev.message);
  try { toast('Erreur inattendue. Réessayez.', 'error'); } catch {}
});
window.addEventListener('unhandledrejection', (ev) => {
  console.error('[unhandledrejection]', ev.reason);
  const m = (ev.reason && ev.reason.message) || 'Opération impossible.';
  try { toast('Erreur : ' + m, 'error'); } catch {}
});

document.addEventListener('DOMContentLoaded', () => {
  // `doLogout(auto)` : sans la fonction fléchée, le clic transmettrait l'objet
  // MouseEvent comme `auto` — toujours vrai — et l'écran de connexion annoncerait
  // à tort une déconnexion pour inactivité.
  document.getElementById('logoutBtn').onclick = () => doLogout(false);
  boot().catch((e) => {
    console.error('[boot]', e);
    if (e && e.code === 'hors-ligne') return showHorsLigne();
    showFatal((e && e.message) || 'Démarrage impossible.');
  });
});
