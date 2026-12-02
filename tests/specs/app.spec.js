// @ts-check
const { test, expect } = require('@playwright/test');

/**
 * Tests end-to-end en MODE DÉMO.
 *
 * On force le mode démo en remplaçant js/config.js par une config vide (aucune
 * clé Firebase), et on coupe les CDN externes pour rester déterministe et
 * hors-ligne. L'application gère l'absence de Chart.js / jsPDF (dégradé).
 */
async function setupDemo(page) {
  /* Le motif doit accepter le paramètre de version : l'application demande
   * « js/config.js?v=vAAAA.MM.JJ-N », qu'un glob « **\/js/config.js » ne
   * reconnaît pas. Tant qu'il ne correspondait pas, la vraie configuration
   * Firebase était servie et les tests ne basculaient en mode démo que parce
   * que les CDN coupés faisaient échouer Firebase — un repli accidentel, pas
   * le mode démo explicite qu'on croyait tester. */
  await page.route(/\/js\/config\.js/, (route) =>
    route.fulfill({ contentType: 'application/javascript', body: 'window.APP_CONFIG = {};' }));
  await page.route(/cdn\.jsdelivr\.net|gstatic\.com/, (route) => route.abort());
}

async function loginAdmin(page) {
  await page.goto('/index.html');
  await expect(page.locator('#loginBtn')).toBeVisible();
  // En mode démo, les identifiants admin sont pré-remplis.
  await page.locator('#loginBtn').click();
  await expect(page.locator('#appShell')).toBeVisible();
}

/* HORLOGE FIGÉE pour toute la suite.
 * Les données de démonstration sont semées à partir d'« aujourd'hui » (voir
 * `DemoStore._seed`) : un jour de plus chaque jour qui passe, donc des totaux
 * qui bougent tout seuls. Deux tests verts la veille sont ainsi tombés le
 * lendemain — l'un en août quand le mois affiché a changé, l'autre en septembre
 * sur un solde comparé à une valeur écrite en dur. Ce n'est pas au calendrier
 * de décider si la suite passe.
 * Date choisie : un jeudi de la première année scolaire, dans le mois en cours
 * au moment où toute la suite était verte. Le programme, lui, continue de
 * tourner à l'heure réelle : seule la page de test voit cette date. */
const AUJOURDHUI = new Date('2026-09-10T09:00:00');

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(AUJOURDHUI);
  await setupDemo(page);
});

/* Garde-fou : si l'horloge cesse d'être figée, ce test tombe tout de suite et
 * dit pourquoi, au lieu de laisser un autre test échouer un matin au hasard. */
test('tests : la page voit une date figée, pas celle du jour', async ({ page }) => {
  await page.goto('/index.html');
  expect(await page.evaluate(() => todayISO())).toBe('2026-09-10');
  // Le mois affiché après connexion en découle.
  await page.locator('#loginBtn').click();
  await expect(page.locator('.toolbar strong').first()).toHaveText(/septembre 2026/i);
});

test('connexion admin puis navigation entre les 6 onglets sans écran blanc', async ({ page }) => {
  await loginAdmin(page);
  const tabs = ['sheet', 'recap', 'children', 'benevoles', 'stats', 'employees'];
  for (const v of tabs) {
    await page.locator(`.navbtn[data-v="${v}"]`).click();
    // Le contenu se rend et aucun message fatal n'apparaît.
    await expect(page.locator('#app')).not.toBeEmpty();
    await expect(page.locator('#app .msg.error strong')).toHaveCount(0);
  }
});

/**
 * Indice de la première ligne de la feuille correspondant à un jour REELLEMENT
 * travaillé (horaire renseigné). Indispensable : selon le mois affiché, les
 * premiers jours peuvent tomber un week-end (aucun horaire) — un test qui
 * viserait « la première ligne » serait fragile au changement de mois.
 */
async function firstWorkedRow(page) {
  const idx = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#sheetTable tbody tr')];
    return rows.findIndex((r) => {
      const s = r.querySelector('[data-k="start_time"]');
      const e = r.querySelector('[data-k="end_time"]');
      return s && e && s.value && e.value;
    });
  });
  expect(idx, 'aucun jour travaillé trouvé dans la feuille').toBeGreaterThanOrEqual(0);
  return page.locator('#sheetTable tbody tr').nth(idx);
}

/**
 * Choisit une heure dans un menu de la feuille EN PASSANT PAR LE CLIC, comme le
 * ferait une utilisatrice. Nécessaire : pour rester rapide, un menu d'heures ne
 * contient au repos que sa valeur affichée ; ses créneaux ne sont créés qu'au
 * premier clic (ou au focus clavier). Un `selectOption` seul ne les verrait pas.
 */
async function pickTime(select, value) {
  await select.click();
  await select.selectOption(value);
}
/* Le menu « Midi » se remplit lui aussi au premier clic (25 choix, de 0 a 6 h) :
 * au repos il ne contient que sa valeur, donc selectOption seul echouerait. */
async function pickBreak(select, value) {
  await select.click();
  await select.selectOption(value);
}

test('feuille du mois : modifier l’horaire réel met à jour le total presté', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#tWorked')).toBeVisible();

  const before = await page.locator('#tWorked').textContent();
  // On allonge l'horaire réel d'un jour travaillé jusqu'à 21:00.
  const row = await firstWorkedRow(page);
  await pickTime(row.locator('[data-k="end_time"]'), '21:00');

  await expect(page.locator('#tWorked')).not.toHaveText(before || '');
});

test('enfants : ajouter un enfant puis cocher une présence incrémente son total', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="children"]').click();

  await page.locator('#kToggle').click();   // le formulaire d'ajout est replié par défaut
  await page.locator('#kFirst').fill('Testprenom');
  await page.locator('#kLast').fill('Zztest');
  await page.locator('#kAdd').click();

  const row = page.locator('table.attend tbody tr', { hasText: 'Testprenom' });
  await expect(row).toHaveCount(1);
  // Un enfant neuf a 0 présence ; un clic sur la 1re case = présent (✓).
  await row.locator('button.presbtn').first().click();
  await expect(row.locator('.kidtot strong')).toHaveText('1');
});

test('sauvegarde : l’export JSON déclenche un téléchargement', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();
  await expect(page.locator('#expJson')).toBeVisible();

  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('#expJson').click(),
  ]);
  expect(download.suggestedFilename()).toContain('edd-sauvegarde');
});

test('entête : le numéro de version est affiché et correspond au cache du service worker', async ({ page }) => {
  await loginAdmin(page);
  const version = (await page.locator('#appVersion').textContent() || '').trim();
  expect(version).toMatch(/^v\d{4}\.\d{2}\.\d{2}-\d+$/);
  // Le nom du cache doit suivre la version, sinon un appareil hors ligne
  // afficherait un numero a jour tout en servant d'anciens fichiers.
  const sw = await (await page.request.get('/sw.js')).text();
  expect(sw).toContain(`edd-jardin-sauvage-${version}`);

  // Les scripts doivent porter la version dans leur URL. Sans cela le
  // navigateur peut resservir un ancien js/app.js pendant des heures et
  // l'utilisatrice croit que la mise à jour n'est pas passée.
  const html = await (await page.request.get('/index.html')).text();
  for (const f of ['css/styles.css', 'js/config.js', 'js/store.js', 'js/app.js']) {
    expect(html, `${f} doit être versionné dans index.html`).toContain(`${f}?v=${version}`);
  }
});

test('entête : le bouton 💾 déclenche une sauvegarde (admin)', async ({ page }) => {
  await loginAdmin(page);
  const backup = page.locator('#backupBtn');
  await expect(backup).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    backup.click(),
  ]);
  expect(download.suggestedFilename()).toContain('edd-sauvegarde');
});

test('règle métier : le mois précédent est bloqué en août 2026', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  const prev = page.locator('#prevM');
  // On recule jusqu'à ce que le bouton se désactive (août 2026 = premier mois).
  for (let i = 0; i < 60; i++) {
    if (await prev.isDisabled()) break;
    await prev.click();
  }
  await expect(prev).toBeDisabled();
});

test('feuille : valider un mois bascule le bouton en « Repasser en cours »', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  const btn = page.locator('#validBtn');
  await expect(btn).toContainText('Valider');
  await btn.click();
  await expect(page.locator('#validBtn')).toContainText('Repasser');
});

test('feuille : un écart non justifié affiche la bannière d’avertissement', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#warnBanner')).toBeHidden();
  // On allonge l'horaire réel d'un jour travaillé → écart sans justification.
  const row = await firstWorkedRow(page);
  await pickTime(row.locator('[data-k="end_time"]'), '21:00');
  await expect(page.locator('#warnBanner')).toBeVisible();
});

test('performance : les menus d’heures se remplissent au clic (feuille allégée)', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#sheetTable')).toBeVisible();

  /* Au repos la feuille reste légère : sans ce remplissage différé elle
   * contiendrait plusieurs milliers de balises <option> et deviendrait saccadée.
   * Budget : ~140 heures repliées + ~35 « Midi » repliés + ~140 pour la colonne
   * « Journée » (4 choix/jour, liste courte, posée d'emblée). Le menu « Midi »
   * est passé de 9 à 25 choix (jusqu'à 6 h) : sans remplissage différé il ajoutait
   * à lui seul ~500 balises. */
  const auRepos = await page.locator('#app option').count();
  expect(auRepos).toBeLessThan(400);

  // Mais un clic doit bien proposer TOUS les créneaux (6:00 → 21:00 au quart d'heure).
  const sel = (await firstWorkedRow(page)).locator('[data-k="end_time"]');
  await expect(sel.locator('option')).toHaveCount(1);
  await sel.click();
  await expect(sel.locator('option')).toHaveCount(61 + 1); // créneaux + « --:-- »

  // Et la tabulation au clavier doit les remplir aussi (accessibilité).
  const autre = (await firstWorkedRow(page)).locator('[data-k="start_time"]');
  await autre.focus();
  await expect(autre.locator('option')).toHaveCount(61 + 1);
});

test('restauration : importer une sauvegarde JSON remplace les données', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();

  const backup = JSON.stringify({
    kids: [{ id: 'imp1', first_name: 'Importe', last_name: 'Test', active: true }],
    kid_attendance: [],
  });
  await page.locator('#impFile').setInputFiles({
    name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(backup),
  });
  page.on('dialog', (d) => d.accept()); // confirme le remplacement
  await page.locator('#impBtn').click();

  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('table.attend tbody tr', { hasText: 'Importe' })).toHaveCount(1);
});

test('restauration : la fiche complète de l’enfant est conservée (école, naissance, jours)', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();

  // Ces trois champs alimentent les critères d'agrément et le pré-encodage :
  // une restauration qui les perdrait viderait silencieusement les statistiques.
  const backup = JSON.stringify({
    kids: [{
      id: 'imp2', first_name: 'Fiche', last_name: 'Complete',
      school: 'ARAHF', birthdate: '2015-09-15', days: [1, 2, 4, 5], active: true,
    }],
  });
  await page.locator('#impFile').setInputFiles({
    name: 'backup.json', mimeType: 'application/json', buffer: Buffer.from(backup),
  });
  page.on('dialog', (d) => d.accept());
  await page.locator('#impBtn').click();

  await page.locator('.navbtn[data-v="children"]').click();
  const row = page.locator('table.attend tbody tr', { hasText: 'Fiche' });
  await expect(row).toHaveCount(1);
  // Les jours habituels sont rappelés à côté du nom.
  await expect(row.locator('.kidname')).toContainText('Lun Mar Jeu Ven');

  await row.locator('[data-editkid]').click();
  await expect(page.locator('#editKidCard')).toBeVisible();
  await expect(page.locator('#eSchool')).toHaveValue('ARAHF');
  await expect(page.locator('#eBirth')).toHaveValue('2015-09-15');
  await expect(page.locator('input.ek:checked')).toHaveCount(4);
});

test('liste de l’école : le fichier livré se restaure avec année, école et jours', async ({ page }) => {
  await loginAdmin(page);

  // Le fichier de la liste 2025-2026 est livré avec l'application ; il se charge
  // par « Restaurer une sauvegarde ». Ce test vérifie qu'il reste bien formé.
  const liste = await (await page.request.get('/import-enfants-2025-2026.json')).text();
  expect(JSON.parse(liste).kids).toHaveLength(12);

  await page.locator('.navbtn[data-v="employees"]').click();
  await page.locator('#impFile').setInputFiles({
    name: 'liste.json', mimeType: 'application/json', buffer: Buffer.from(liste),
  });
  page.on('dialog', (d) => d.accept());
  await page.locator('#impBtn').click();

  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('table.attend tbody tr')).toHaveCount(12);
  // L'année scolaire et l'implantation sont rappelées à côté du nom.
  const row = page.locator('table.attend tbody tr', { hasText: 'BENALI' });
  // Année, école et jours habituels sont empilés sous le nom, chacun sur sa ligne.
  await expect(row.locator('.kidmeta').nth(0)).toHaveText('5e');
  await expect(row.locator('.kidmeta').nth(1)).toHaveText('ARAHF');
  await expect(row.locator('.kidmeta').nth(2)).toHaveText('Habituels : Lun Mar Jeu Ven');
  // La pastille d'initiales reprend l'initiale du nom puis du prénom.
  await expect(row.locator('.avatar')).toHaveText('BY');
});

test('enfants : l’année scolaire est enregistrée à la création et modifiable', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="children"]').click();

  await page.locator('#kToggle').click();   // le formulaire d'ajout est replié par défaut
  await page.locator('#kFirst').fill('Annee');
  await page.locator('#kLast').fill('Zztest');
  await page.locator('#kGrade').selectOption('4e');
  await page.locator('#kSchool').selectOption('ARAHF');
  await page.locator('#kAdd').click();

  const row = page.locator('table.attend tbody tr', { hasText: 'Annee' });
  await expect(row.locator('.kidmeta').nth(0)).toHaveText('4e');
  await expect(row.locator('.kidmeta').nth(1)).toHaveText('ARAHF');

  // Modification via la fiche.
  await row.locator('[data-editkid]').click();
  await expect(page.locator('#eGrade')).toHaveValue('4e');
  await page.locator('#eGrade').selectOption('6e');
  await page.locator('#eSave').click();
  await expect(page.locator('table.attend tbody tr', { hasText: 'Annee' }).locator('.kidname')).toContainText('6e');
});

test('enfants : les 31 jours tiennent à l’écran et les repères restent visibles', async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('table.attend')).toBeVisible();

  // Tout le mois doit être lisible d'un coup, sans défilement latéral.
  const jours = await page.locator('.attend thead tr:first-child .daycol').count();
  expect(jours).toBeGreaterThanOrEqual(28);
  const deborde = await page.locator('.attend-wrap')
    .evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  expect(deborde, 'la grille ne doit pas défiler horizontalement').toBe(false);

  // Les totaux figurent en haut ET en bas.
  await expect(page.locator('.attend thead .totrow')).toHaveCount(1);
  await expect(page.locator('.attend tfoot .totrow')).toHaveCount(1);

  // En descendant dans la liste, on doit toujours voir à quel jour on est :
  // l'en-tête et les totaux restent collés au cadre.
  await page.locator('.attend-wrap').evaluate((el) => { el.scrollTop = 350; });
  const visible = await page.locator('.attend-wrap').evaluate((el) => {
    const w = el.getBoundingClientRect();
    const dedans = (sel) => {
      const r = el.querySelector(sel).getBoundingClientRect();
      return r.top >= w.top - 2 && r.bottom <= w.bottom + 2;
    };
    return {
      jours: dedans('thead tr:first-child .daycol'),
      haut: dedans('thead .totrow .kidtot'),
      bas: dedans('tfoot .totrow .kidtot'),
    };
  });
  expect(visible).toEqual({ jours: true, haut: true, bas: true });
});

test('enfants : un clic met à jour les deux lignes de totaux', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('table.attend')).toBeVisible();

  const totaux = page.locator('[data-grandtot]');
  await expect(totaux).toHaveCount(2);          // une en haut, une en bas
  const avant = Number(await totaux.first().textContent());
  const vide = page.locator('table.attend tbody button.presbtn.pres-v').first();
  const numJour = Number(((await vide.getAttribute('data-date')) || '').slice(8));
  const jourAvant = Number(await page.locator(`[data-daytot="${numJour}"]`).first().textContent());

  // On coche une case encore VIDE : viser « la première » dépendrait de la date
  // du jour (les données de démo remplissent le mois jusqu'à aujourd'hui).
  const cases = page.locator('table.attend tbody button.presbtn.pres-v');
  await expect(cases.first()).toBeVisible();
  await cases.first().click();

  // Les DEUX lignes doivent suivre : elles portent le même repère, pas un id unique.
  await expect(totaux.first()).toHaveText(String(avant + 1));
  await expect(totaux.last()).toHaveText(String(avant + 1));

  // Le total du JOUR aussi, en haut comme en bas.
  const totJour = page.locator(`[data-daytot="${numJour}"]`);
  await expect(totJour).toHaveCount(2);
  await expect(totJour.first()).toHaveText(String(jourAvant + 1));
  await expect(totJour.last()).toHaveText(String(jourAvant + 1));
});

test('enfants : rien n’est encodable avant le premier jour d’accueil', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('table.attend')).toBeVisible();

  /* Se placer explicitement sur AOÛT 2026. Sans cela le test dépendait de la
   * date du jour : dès que l'horloge est passée en septembre, la grille
   * affichait un mois entièrement encodable et l'assertion tombait. */
  const prevM = page.locator('#prevM');
  for (let i = 0; i < 60; i++) {
    if (await prevM.isDisabled()) break;
    await prevM.click();
  }
  await expect(page.locator('.toolbar strong')).toContainText('août 2026');

  // Août 2026 : aucun accueil du 1er au 23 inclus. Ces cases sont neutralisées
  // (ce ne sont pas des boutons), donc rien ne peut y être coché ni pré-encodé.
  const ligne = page.locator('table.attend tbody tr').first();
  for (const jour of [1, 10, 23]) {
    const cell = ligne.locator('td.daycell').nth(jour - 1);
    await expect(cell.locator('button')).toHaveCount(0);
    await expect(cell.locator('.pres-off')).toHaveCount(1);
  }
  // Le 24 août, l'encodage redevient possible.
  const cell24 = ligne.locator('td.daycell').nth(23);
  await expect(cell24.locator('button.presbtn')).toHaveCount(1);
  await expect(cell24.locator('button.presbtn')).toHaveAttribute('data-date', '2026-08-24');
});

test('règle métier : juillet 2026 et les mois antérieurs sont inaccessibles', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  const prev = page.locator('#prevM');
  for (let i = 0; i < 60; i++) {
    if (await prev.isDisabled()) break;
    await prev.click();
  }
  // Le programme est proposé aux employées à partir d'août 2026 : rien avant.
  await expect(page.locator('.toolbar strong')).toContainText('août 2026');
  await expect(prev).toBeDisabled();
});

test('admin : le solde de départ se saisit une fois et alimente le report', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();

  // Heures supplémentaires déjà accumulées avant la mise en service.
  const champ = page.locator('input.opening').first();
  await expect(champ).toBeVisible();
  await champ.fill('12h30');
  await champ.blur();
  await expect(page.locator('input.opening').first()).toHaveValue('+12h30');

  // Ce solde devient le report du premier mois, sans rien saisir d'autre.
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#tCarry')).toHaveText('12h30');

  // Une saisie incompréhensible est refusée plutôt que devinée.
  await page.locator('.navbtn[data-v="employees"]').click();
  const champ2 = page.locator('input.opening').first();
  await champ2.fill('nimportequoi');
  await champ2.blur();
  await expect(page.locator('#toast')).toContainText('Solde non compris');
  await expect(page.locator('input.opening').first()).toHaveValue('+12h30');
});

/** Connexion en tant qu'employée (mode démo). */
async function loginEmployee(page) {
  await page.goto('/index.html');
  await expect(page.locator('#loginBtn')).toBeVisible();
  await page.locator('#email').fill('flora@ecole.be');
  await page.locator('#pwd').fill('flora123');
  await page.locator('#loginBtn').click();
  await expect(page.locator('#appShell')).toBeVisible();
}

test('employée : l’onglet Statistiques n’est pas accessible', async ({ page }) => {
  await loginEmployee(page);
  // L'onglet est retiré de la navigation tant qu'il n'est pas finalisé.
  await expect(page.locator('.navbtn[data-v="stats"]')).toHaveCount(0);
  await expect(page.locator('.navbtn')).toHaveCount(4);

  // Et l'accès direct (état résiduel) retombe sur la feuille, sans écran blanc.
  await page.evaluate(() => { window.VIEW = 'stats'; });
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('#app .msg.error strong')).toHaveCount(0);

  // L'administrateur, lui, y a toujours accès.
  await page.locator('#logoutBtn').click();
  await loginAdmin(page);
  await expect(page.locator('.navbtn[data-v="stats"]')).toHaveCount(1);
});

test('employée : fiches enfants en lecture seule, avec qui contacter', async ({ page }) => {
  await loginEmployee(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('table.attend')).toBeVisible();

  // Aucun moyen de modifier une fiche : ni bouton, ni formulaire dans la page.
  await expect(page.locator('#kToggle')).toHaveCount(0);
  await expect(page.locator('#addKidCard')).toHaveCount(0);
  await expect(page.locator('#editKidCard')).toHaveCount(0);
  await expect(page.locator('[data-editkid], [data-arch]')).toHaveCount(0);

  // Mais la marche à suivre est indiquée.
  const msg = page.locator('#app .msg').first();
  await expect(msg).toContainText('changement de situation');
  await expect(msg).toContainText('Stéphanie Lejeune');
  await expect(msg).toContainText('PIELTAIN Cédric');

  // L'encodage des présences, lui, reste possible.
  await expect(page.locator('table.attend tbody button.presbtn').first()).toBeEnabled();
});

test('feuille : le temps de midi est déduit des heures prestées', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  const row = await firstWorkedRow(page);

  const avantJour = (await row.locator('.c-worked').innerText()).trim();
  const avantMois = await page.locator('#tWorked').innerText();

  // 30 minutes de pause de midi, non comptées dans la prestation.
  await pickBreak(row.locator('[data-k="break_minutes"]'), '30');
  await expect(row.locator('.c-worked')).not.toHaveText(avantJour);
  await expect(page.locator('#tWorked')).not.toHaveText(avantMois);

  // 4h00 - 30 min = 3h30 ; l'écart vaut exactement la pause.
  await expect(row.locator('.c-worked')).toContainText('3h30');
  await expect(row.locator('.c-delta')).toHaveText('-0h30');

  // Remise à zéro : on retrouve la durée d'origine.
  await pickBreak(row.locator('[data-k="break_minutes"]'), '0');
  await expect(row.locator('.c-worked')).toContainText(avantJour);
});

/* Le menu s'arrêtait à 2 h : une interruption longue en milieu de journée n'était
 * pas encodable, sauf à trafiquer l'horaire réel — ce qui réclamait alors une
 * justification écrite pour un écart parfaitement normal. */
test('feuille : le temps de midi se choisit par quarts d’heure jusqu’à 6 h', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  const row = await firstWorkedRow(page);
  const midi = row.locator('[data-k="break_minutes"]');

  // Au repos le menu ne porte que sa valeur (feuille allégée), puis il se remplit.
  await expect(midi.locator('option')).toHaveCount(1);
  await midi.click();
  // Des quarts d'heure, de 0 à 6 h, et rien d'autre.
  const valeurs = await midi.locator('option').evaluateAll((o) => o.map((x) => Number(x.value)));
  expect(valeurs.length).toBe(25);
  expect(valeurs[0]).toBe(0);
  expect(valeurs[valeurs.length - 1]).toBe(360);
  expect(valeurs.every((v, i) => v === i * 15)).toBe(true);
  await expect(midi.locator('option[value="360"]')).toHaveText('6h00');

  /* Une pause plus longue que la journée ne fabrique pas d'heures négatives :
   * la prestation tombe à zéro, affichée « — » comme toute journée sans heures. */
  await pickBreak(midi, '360');
  await expect(row.locator('.c-worked')).toHaveText('—');
  await expect(row.locator('.c-delta')).toHaveText('-4h00');

  // Et une valeur intermédiaire nouvelle reste une simple déduction.
  await pickBreak(midi, '150');
  await expect(row.locator('.c-worked')).toContainText('1h30');
});

test('enfants : trois états — présent, absence justifiée, absence injustifiée', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="children"]').click();
  const premiere = page.locator('table.attend tbody button.presbtn.pres-v').first();
  await expect(premiere).toBeVisible();
  // Localisateur figé sur CETTE case : viser « .pres-v en premier » désignerait
  // une autre case dès que celle-ci change d'état.
  const kid = await premiere.getAttribute('data-kid');
  const date = await premiere.getAttribute('data-date');
  const c = page.locator(`button.presbtn[data-kid="${kid}"][data-date="${date}"]`);

  // Vide → présent → absence justifiée → absence injustifiée → vide.
  await c.click();
  await expect(c).toHaveClass(/pres-p/); await expect(c).toHaveText('✓');
  await c.click();
  await expect(c).toHaveClass(/pres-a/); await expect(c).toHaveText('✗');
  await c.click();
  await expect(c).toHaveClass(/pres-nj/); await expect(c).toHaveText('!');
  await expect(c).toHaveAttribute('aria-label', /absence injustifiée/);
  await c.click();
  await expect(c).toHaveClass(/pres-v/); await expect(c).toHaveText('');

  // Une absence, quelle qu'elle soit, ne compte jamais comme une présence.
  await c.click(); await c.click();                       // → absence justifiée
  const jour = Number(date.slice(8));
  const totAvant = Number(await page.locator(`[data-daytot="${jour}"]`).first().textContent());
  await c.click();                                        // → absence injustifiée
  await expect(page.locator(`[data-daytot="${jour}"]`).first()).toHaveText(String(totAvant));
});

test('enfants : la fiche de l’année est consultable, y compris par une employée', async ({ page }) => {
  await loginEmployee(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('#ficheEnfant')).toBeHidden();

  await page.locator('[data-fiche]').first().click();
  const fiche = page.locator('#ficheEnfant');
  await expect(fiche).toBeVisible();
  await expect(fiche).toContainText('Présences');
  await expect(fiche).toContainText('Absences justifiées');
  await expect(fiche).toContainText('Absences injustifiées');

  await page.locator('#ficheClose').click();
  await expect(fiche).toBeHidden();
});

test('utilisateurs : supprimer un compte exige une double confirmation', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();
  // Cet onglet contient plusieurs tableaux (soldes de fin d'année, utilisateurs) :
  // on vise explicitement celui des utilisateurs.
  const lignes = page.locator('#usersTable tbody tr');
  const avant = await lignes.count();

  // Ni son propre compte, ni le dernier administrateur ne sont supprimables.
  await expect(page.locator('[data-del]')).toHaveCount(avant - 1);

  // Un nom mal recopié annule la suppression.
  const dialogues = ['', 'nom incorrect'];
  const handler = async (d) => d.accept(dialogues.shift() ?? '');
  page.on('dialog', handler);
  await page.locator('[data-del]').last().click();
  await expect(page.locator('#toast')).toContainText('annulée');
  await expect(lignes).toHaveCount(avant);
  page.off('dialog', handler);

  // Le nom exact confirme la suppression.
  const suppr = page.locator('[data-del]').last();
  // Le nom seul : la cellule contient aussi le bouton crayon.
  const nom = await suppr.evaluate((b) => b.closest('tr').children[0].childNodes[0].textContent.trim());
  const dialogues2 = ['', nom];
  page.on('dialog', (d) => d.accept(dialogues2.shift() ?? ''));
  await suppr.click();
  await expect(lignes).toHaveCount(avant - 1);
});

test('enfants : seul l’administrateur peut effacer définitivement un enfant', async ({ page }) => {
  // Une employée consulte la fiche mais n'y trouve aucun moyen d'effacer.
  await loginEmployee(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await page.locator('[data-fiche]').first().click();
  await expect(page.locator('#ficheEnfant')).toBeVisible();
  await expect(page.locator('#ficheDel')).toHaveCount(0);

  // L'administrateur, lui, dispose du bouton — protégé par une double confirmation.
  await page.locator('#logoutBtn').click();
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="children"]').click();
  const avant = await page.locator('table.attend tbody tr').count();
  // Le prénom RÉEL, pas le texte affiché : la grille met les noms en capitales
  // par CSS, et `innerText` renverrait « EMMA » là où la fiche attend « Emma ».
  const id = await page.locator('[data-fiche]').first().getAttribute('data-fiche');
  const prenom = await page.evaluate((kid) => {
    const db = JSON.parse(localStorage.getItem('ecole_db'));
    return (db.kids.find((k) => k.id === kid) || {}).first_name;
  }, id);
  await page.locator('[data-fiche]').first().click();
  await expect(page.locator('#ficheDel')).toHaveCount(1);

  // Un prénom mal recopié annule l'effacement.
  const faux = ['', 'pas le bon'];
  const h1 = async (d) => d.accept(faux.shift() ?? '');
  page.on('dialog', h1);
  await page.locator('#ficheDel').click();
  await expect(page.locator('#toast')).toContainText('annulé');
  await expect(page.locator('table.attend tbody tr')).toHaveCount(avant);
  page.off('dialog', h1);

  // Le bon prénom efface l'enfant et ses présences.
  const vrai = ['', prenom];
  page.on('dialog', (d) => d.accept(vrai.shift() ?? ''));
  await page.locator('#ficheDel').click();
  await expect(page.locator('table.attend tbody tr')).toHaveCount(avant - 1);
});

test('utilisateurs : le bouton Supprimer est visible sans défilement', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();
  const btn = page.locator('[data-del]').first();
  await expect(btn).toBeVisible();
  // La cellule était en `nowrap` : le 3e bouton sortait du cadre défilant.
  const dansLeCadre = await btn.evaluate((b) => {
    const r = b.getBoundingClientRect();
    const w = b.closest('.table-wrap').getBoundingClientRect();
    return r.right <= w.right + 1 && r.left >= w.left - 1;
  });
  expect(dansLeCadre, 'le bouton Supprimer doit tenir dans le cadre visible').toBe(true);
});

test('feuille : le temps de midi n’exige aucune justification', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#warnBanner')).toBeHidden();

  // Une ligne sans écart au départ.
  const idx = await page.evaluate(() => [...document.querySelectorAll('#sheetTable tbody tr')]
    .findIndex((r) => {
      const s = r.querySelector('[data-k="start_time"]');
      const e = r.querySelector('[data-k="end_time"]');
      return s && e && s.value && e.value && r.querySelector('.c-delta').textContent.trim() === '—';
    }));
  expect(idx).toBeGreaterThanOrEqual(0);
  const row = page.locator('#sheetTable tbody tr').nth(idx);
  const justif = row.locator('.c-justif input');

  // La pause creuse un écart… mais elle l'explique déjà d'elle-même.
  await pickBreak(row.locator('[data-k="break_minutes"]'), '45');
  await expect(row.locator('.c-delta')).toHaveText('-0h45');
  await expect(justif).toHaveAttribute('placeholder', '');
  await expect(justif).not.toHaveClass(/err/);
  await expect(page.locator('#warnBanner')).toBeHidden();

  // En revanche, un horaire réellement différent du prévu reste à justifier.
  await pickTime(row.locator('[data-k="end_time"]'), '21:00');
  await expect(justif).toHaveAttribute('placeholder', 'Justification requise');
  await expect(page.locator('#warnBanner')).toBeVisible();
});

test('entête : le raccourci « Installer » est proposé à tous', async ({ page }) => {
  await loginEmployee(page);
  // Le raccourci n'a rien d'administratif : chacune doit pouvoir le créer.
  await expect(page.locator('#installBtn')).toBeVisible();

  // Sans prise en charge native (cas d'un navigateur tiers), on explique la
  // marche à suivre au lieu de ne rien faire.
  let message = null;
  page.on('dialog', async (d) => { message = d.message(); await d.accept(); });
  await page.locator('#installBtn').click();
  await expect.poll(() => message).toContain('Installer');
});

test('enfants : la fiche de l’année s’exporte en PDF', async ({ page }) => {
  await loginEmployee(page);            // une employée doit pouvoir l'exporter
  await page.locator('.navbtn[data-v="children"]').click();

  // jsPDF vient d'un CDN, coupé pendant les tests : on le remplace par un
  // double qui enregistre ce que l'application lui demande.
  await page.evaluate(() => {
    window.__pdf = { tables: [], saved: null, texts: [] };
    class FauxDoc {
      setFontSize() {} setTextColor() {} addImage() {}
      text(t) { window.__pdf.texts.push(t); }
      autoTable(o) {
        window.__pdf.tables.push({ head: o.head, lignes: (o.body || []).length });
        this.lastAutoTable = { finalY: window.__pdf.tables.length * 40 };
      }
      save(n) { window.__pdf.saved = n; }
    }
    window.jspdf = { jsPDF: FauxDoc };
  });

  await page.locator('[data-fiche]').first().click();
  await expect(page.locator('#fichePdf')).toBeVisible();
  await page.locator('#fichePdf').click();

  const r = await expect.poll(async () => (await page.evaluate(() => window.__pdf)).saved).toBeTruthy()
    .then(() => page.evaluate(() => window.__pdf));
  expect(r.saved).toMatch(/^fiche_.+_2026-2027\.pdf$/);
  // Fiche, bilan de l'année, mois par mois (août → juillet = 12 lignes), absences.
  expect(r.tables).toHaveLength(4);
  expect(r.tables[2].lignes).toBe(12);
  expect(r.texts.join(' ')).toContain('Fiche de présence');
  // Et aucune erreur n'a été signalée à l'utilisatrice.
  await expect(page.locator('#toast')).not.toContainText('impossible');
});

test('utilisateurs : la colonne Actions tient sur une seule ligne', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();
  const cellule = page.locator('#usersTable tbody tr').nth(1).locator('td.actions');
  await expect(cellule.locator('button')).toHaveCount(3);

  // Avec des libellés, cette colonne occupait trois lignes par utilisateur.
  const mesures = await cellule.evaluate((td) => {
    const b = [...td.querySelectorAll('button')];
    const haut = b[0].getBoundingClientRect().top;
    return {
      alignes: b.every((x) => Math.abs(x.getBoundingClientRect().top - haut) < 2),
      hauteurLigne: td.closest('tr').getBoundingClientRect().height,
    };
  });
  expect(mesures.alignes, 'les actions doivent rester alignées sur une ligne').toBe(true);
  expect(mesures.hauteurLigne).toBeLessThan(100);
});

test('enfants retirés : ils restent effaçables définitivement', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('table.attend')).toBeVisible();

  // On retire un enfant de la liste (archivage).
  page.once('dialog', (d) => d.accept());
  await page.locator('[data-arch]').first().click();
  await page.locator('#showArch').check();

  /* Une fiche archivée ne figure plus dans la grille : sa fiche du mois — le
   * seul autre endroit d'où l'effacer — devient inatteignable. La liste des
   * enfants retirés doit donc porter elle aussi le bouton d'effacement. */
  await expect(page.locator('[data-delkid]')).toHaveCount(1);

  const cible = await page.evaluate(() => {
    const id = document.querySelector('[data-delkid]').dataset.delkid;
    const db = JSON.parse(localStorage.getItem('ecole_db'));
    return { prenom: db.kids.find((k) => k.id === id).first_name, id };
  });

  // Effacement : fiche ET présences disparaissent.
  const rep = ['', cible.prenom];
  page.on('dialog', (d) => d.accept(rep.shift() ?? ''));
  await page.locator('[data-delkid]').first().click();

  await expect.poll(async () => page.evaluate((id) => {
    const db = JSON.parse(localStorage.getItem('ecole_db'));
    return db.kids.some((k) => k.id === id) || db.kidatt.some((a) => a.kid_id === id);
  }, cible.id)).toBe(false);
});

test('exports : le temps de midi et le statut des présences y figurent', async ({ page }) => {
  await loginAdmin(page);

  // Un jour avec 45 minutes de temps de midi.
  await page.locator('.navbtn[data-v="sheet"]').click();
  const row = await firstWorkedRow(page);
  const jour = await row.locator('[data-k="start_time"]').getAttribute('data-date');
  await pickBreak(row.locator('[data-k="break_minutes"]'), '45');
  await expect(row.locator('.c-worked')).toContainText('3h15');

  // Une absence injustifiée.
  await page.locator('.navbtn[data-v="children"]').click();
  // Localisateur FIGÉ sur cette case : « la première .pres-v » désignerait une
  // autre case dès le premier clic, puisque la classe change.
  const vide = page.locator('table.attend tbody button.presbtn.pres-v').first();
  const kid = await vide.getAttribute('data-kid');
  const dateAbs = await vide.getAttribute('data-date');
  const c = page.locator(`button.presbtn[data-kid="${kid}"][data-date="${dateAbs}"]`);
  await c.click(); await c.click(); await c.click();          // → absence injustifiée
  await expect(c).toHaveClass(/pres-nj/);

  await page.locator('.navbtn[data-v="employees"]').click();

  /* Sans la colonne « Temps de midi », une ligne « 14:00 → 18:00, presté 195 »
   * est inexplicable pour qui lit le fichier. */
  const [dl1] = await Promise.all([page.waitForEvent('download'), page.locator('#expCsvPresta').click()]);
  const presta = (await (await dl1.createReadStream()).toArray()).join('');
  expect(presta).toContain('Temps de midi (min)');
  const ligne = presta.split('\r\n').find((l) => l.includes(jour));
  expect(ligne, 'la ligne doit porter les 45 minutes déduites').toContain(';45;');

  /* Le fichier des présences contient AUSSI les absences : sans statut, elles
   * étaient comptées comme des présences, y compris dans un dossier d'agrément. */
  const [dl2] = await Promise.all([page.waitForEvent('download'), page.locator('#expCsvKids').click()]);
  const kids = (await (await dl2.createReadStream()).toArray()).join('');
  expect(kids).toContain('Statut');
  expect(kids).not.toContain('Date de présence');
  const ligneAbs = kids.split('\r\n').find((l) => l.includes(dateAbs));
  expect(ligneAbs).toContain('Absence injustifiée');
});

test('restauration Firebase : le solde de départ revient, mais jamais les droits', async ({ page }) => {
  await loginAdmin(page);

  /* Le chemin FIREBASE de la restauration a sa propre liste de champs : c'est
   * là qu'un oubli passe inaperçu, le mode démo recopiant tout en bloc.
   * On instancie donc FirebaseStore avec un faux Firestore et on regarde
   * exactement ce qu'il écrit. */
  const ecrites = await page.evaluate(async () => {
    const ecrites = [];
    const col = (nom) => ({
      doc: (id) => ({ __col: nom, __id: id }),
      where: () => col(nom),
      get: async () => ({ docs: [], size: 0, empty: true }),
    });
    const st = Object.create(FirebaseStore.prototype);
    st.db = { collection: col };
    st._memo = new Map(); st._entriesCache = {}; st._profilesCache = null;
    st.listProfiles = async () => ([{ id: 'uid-reel', email: 'flora@ecole.be', full_name: 'Employée 1' }]);
    st._commit = async (ops) => ops.forEach((o) => {
      if (!o.delete) ecrites.push({ col: o.ref.__col, id: o.ref.__id, data: o.data });
    });
    await st.importAll({
      profiles: [{
        id: 'ancien', email: 'flora@ecole.be', opening_minutes: 435,
        role: 'admin', active: false, full_name: 'Renommée',   // ne doivent PAS être restaurés
      }],
      day_entries: [{ id: 'x', employee_id: 'ancien', entry_date: '2026-08-26', break_minutes: 45 }],
      kid_attendance: [{ kid_id: 'k1', entry_date: '2026-08-26', status: 'unjustified' }],
      kids: [{ id: 'k1', first_name: 'Emma', last_name: 'B', school: 'ARAHF', grade: '5e', birthdate: '2015-09-15', days: [1, 2] }],
    });
    return ecrites;
  });

  // Le solde de départ est bien restauré (sinon tout le cumul d'heures est faux).
  const profil = ecrites.find((e) => e.col === 'profiles');
  expect(profil, 'le solde de départ doit être restauré').toBeTruthy();
  expect(profil.data.opening_minutes).toBe(435);
  // …mais RIEN d'autre : une sauvegarde trafiquée ne doit pas pouvoir accorder
  // des droits d'administrateur ni désactiver un compte.
  expect(Object.keys(profil.data)).toEqual(['opening_minutes']);

  // Et les champs récents des autres tables survivent aussi.
  expect(ecrites.find((e) => e.col === 'day_entries').data.break_minutes).toBe(45);
  expect(ecrites.find((e) => e.col === 'kid_attendance').data.status).toBe('unjustified');
  const enfant = ecrites.find((e) => e.col === 'kids').data;
  expect(enfant.grade).toBe('5e');
  expect(enfant.days).toEqual([1, 2]);
});

/* ================================================================
 * Journée entière récupérée, en congé ou de maladie.
 *
 * Avant l'ajout de la colonne « Journée », une journée entière récupérée était
 * INENCODABLE : effacer les deux heures réelles la faisait compter comme
 * entièrement prestée, et mettre la même heure au début et à la fin était
 * refusé. Ces tests verrouillent le comportement attendu.
 * ================================================================ */

// Le menu de la colonne « Journée » de la première ligne réellement travaillée.
async function jourTypeSelect(page) {
  return (await firstWorkedRow(page)).locator('[data-k="jour_type"]');
}

test('feuille : « Récup. » met la journée à 0 h et fait baisser le solde', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#tWorked')).toBeVisible();

  const row = await firstWorkedRow(page);
  const prevu = await row.locator('[data-k="planned_start"]').inputValue();
  expect(prevu, 'la ligne testée doit avoir un horaire prévu').not.toBe('');
  const presteAvant = await row.locator('.c-worked').textContent();

  await row.locator('[data-k="jour_type"]').selectOption('recup');

  // La journée ne compte plus aucune heure, et l'écart devient négatif.
  await expect(row.locator('.c-worked')).toHaveText('—');
  await expect(row.locator('.c-delta')).toHaveClass(/neg/);
  const ecart = await row.locator('.c-delta').textContent();
  expect(ecart, 'l’écart doit être négatif').toMatch(/^-/);
  expect(presteAvant, 'la journée était bien prestée avant').not.toBe('—');

  // L'horaire réel n'a plus de sens : il est grisé.
  await expect(row.locator('[data-k="start_time"]')).toBeDisabled();
  await expect(row.locator('[data-k="end_time"]')).toBeDisabled();
});

test('feuille : « Congé » compte comme presté, le solde ne bouge pas', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#tWorked')).toBeVisible();

  const row = await firstWorkedRow(page);
  const cumuleAvant = await page.locator('#tClosing').textContent();

  await row.locator('[data-k="jour_type"]').selectOption('conge');

  await expect(row.locator('.c-delta')).toHaveText('—');
  await expect(page.locator('#tClosing')).toHaveText(cumuleAvant || '');
});

test('feuille : revenir à « — » rétablit l’horaire prévu', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#tWorked')).toBeVisible();

  const row = await firstWorkedRow(page);
  const debutPrevu = await row.locator('[data-k="planned_start"]').inputValue();
  const presteAvant = await row.locator('.c-worked').textContent();

  await row.locator('[data-k="jour_type"]').selectOption('recup');
  await expect(row.locator('.c-worked')).toHaveText('—');

  await row.locator('[data-k="jour_type"]').selectOption('');
  await expect(row.locator('[data-k="start_time"]')).toBeEnabled();
  await expect(row.locator('[data-k="start_time"]')).toHaveValue(debutPrevu);
  await expect(row.locator('.c-worked')).toHaveText(presteAvant || '');
});

test('feuille : une journée typée n’exige pas de justification écrite', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#tWorked')).toBeVisible();

  const row = await firstWorkedRow(page);
  await row.locator('[data-k="jour_type"]').selectOption('recup');

  // L'écart est pourtant non nul : c'est le motif qui tient lieu d'explication.
  await expect(row.locator('.c-delta')).toHaveClass(/neg/);
  await expect(row.locator('.c-justif input')).not.toHaveClass(/err/);
  await expect(page.locator('#warnBanner')).toBeHidden();
});

test('feuille : le motif de journée survit à un rechargement', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#tWorked')).toBeVisible();

  const row = await firstWorkedRow(page);
  const date = await row.locator('[data-k="jour_type"]').getAttribute('data-date');
  await row.locator('[data-k="jour_type"]').selectOption('maladie');
  await expect(row.locator('.c-delta')).toHaveText('—');

  // Rechargement complet : le champ doit avoir été réellement enregistré.
  // (C'est ce test qui attrape un oubli dans la liste blanche du store.)
  // La session est conservée : on revient directement sur la feuille.
  await page.reload();
  await expect(page.locator('#sheetTable')).toBeVisible();

  const sel = page.locator(`[data-k="jour_type"][data-date="${date}"]`);
  await expect(sel).toHaveValue('maladie');
  await expect(page.locator(`[data-k="start_time"][data-date="${date}"]`)).toBeDisabled();
});

/* Usage réel : le programme sert surtout sur ORDINATEUR. Avec la largeur de
 * lecture (1060 px), la feuille et ses 11 colonnes débordaient de 40 px sur tous
 * les écrans testés — il fallait la faire défiler pour lire la justification,
 * pendant qu'il restait jusqu'à 860 px d'écran inutilisés. */
test('feuille : sur un écran d’ordinateur, la grille tient sans défilement', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#sheetTable')).toBeVisible();

  const m = await page.evaluate(() => {
    const tbl = document.getElementById('sheetTable');
    const just = document.querySelector('.c-justif input');
    return {
      debordement: tbl.scrollWidth - tbl.closest('.table-wrap').clientWidth,
      justification: Math.round(just.getBoundingClientRect().width),
    };
  });
  expect(m.debordement, 'la feuille ne doit plus défiler horizontalement').toBeLessThanOrEqual(0);
  // Le champ de justification n'est plus écrasé à sa largeur minimale (131 px).
  expect(m.justification).toBeGreaterThan(200);

});

/* Harmonisation demandée : Récapitulatif, Statistiques et Utilisateurs étaient
 * bridés à 1060 px quand Feuille, Enfants et Bénévoles prenaient 1440 px — le
 * contenu changeait de largeur et de bord gauche d'un onglet à l'autre, et la
 * barre d'onglets ne tombait pas en face des grilles. */
test('mise en page : tous les onglets ont la même largeur et le même alignement', async ({ page }) => {
  await loginAdmin(page);
  for (const largeur of [1440, 1920]) {
    await page.setViewportSize({ width: largeur, height: 900 });
    const mesures = new Set();
    for (const v of ['sheet', 'recap', 'children', 'benevoles', 'stats', 'employees']) {
      await page.locator(`.navbtn[data-v="${v}"]`).click();
      await expect(page.locator('#app > .card:not(.hidden)').first()).toBeVisible();
      mesures.add(await page.evaluate(() => {
        const app = document.getElementById('app').getBoundingClientRect();
        const carte = document.querySelector('#app > .card:not(.hidden)').getBoundingClientRect();
        const onglet = document.querySelector('.navbtn').getBoundingClientRect();
        return `${Math.round(app.x)}|${Math.round(app.width)}|${Math.round(carte.x)}|${Math.round(onglet.x)}`;
      }));
    }
    expect([...mesures], `${largeur}px : une seule géométrie pour les six onglets`).toHaveLength(1);
    const [, , carteX, ongletX] = [...mesures][0].split('|').map(Number);
    expect(Math.abs(carteX - ongletX), 'la barre d\'onglets est en face des cartes').toBeLessThanOrEqual(1);
  }
});

/* Le pré-remplissage était réservé à l'administration ET exigeait un mois vide.
 * Mesuré : si l'employée ouvrait le mois neuf en premier et encodait un seul
 * jour, le mois n'était plus vide et ne serait JAMAIS pré-rempli — elle voyait
 * « +4h00 d'écart non justifié » sur une journée normale. */
test('feuille : un mois neuf ouvert par l’employée est pré-rempli', async ({ page }) => {
  await page.goto('/index.html');
  await expect(page.locator('#loginBtn')).toBeVisible();
  await page.locator('#email').fill('flora@ecole.be');
  await page.locator('#pwd').fill('flora123');
  await page.locator('#loginBtn').click();
  await expect(page.locator('#sheetTable')).toBeVisible();

  // Mois suivant : aucun jour n'y a encore été encodé.
  await page.locator('#nextM').click();
  await expect(page.locator('#tPlanned')).toBeVisible();
  const prevus = await page.evaluate(() => [...document.querySelectorAll('#sheetTable tbody tr')]
    .filter((r) => r.querySelector('[data-k="planned_start"]').value).length);
  expect(prevus, 'les jours de l’horaire type doivent être pré-remplis').toBeGreaterThan(15);
  // Et donc aucun écart fantôme.
  await expect(page.locator('#warnBanner')).toBeHidden();

  // L'écart se calcule bien par rapport à l'horaire prévu ainsi posé.
  const row = await firstWorkedRow(page);
  await pickTime(row.locator('[data-k="end_time"]'), '17:00');
  await expect(row.locator('.c-delta')).toHaveText('-1h00');
});

test('feuille : un mois entamé sans horaire prévu se répare à l’ouverture suivante', async ({ page }) => {
  await loginAdmin(page);
  // On recrée l'état hérité : un jour encodé dans un mois sans horaire prévu.
  await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem('ecole_db'));
    const d = new Date(); const y = d.getFullYear(), m = d.getMonth() + 2;   // mois suivant
    const date = `${y}-${String(m).padStart(2, '0')}-15`;
    db.entries.push({ id: 'legacy', employee_id: 'u-flora', entry_date: date,
      planned_start: '', planned_end: '', planned_minutes: 0,
      start_time: '14:00', end_time: '18:00', worked_minutes: 240, worked_touched: true, justification: '' });
    localStorage.setItem('ecole_db', JSON.stringify(db));
  });
  await page.locator('#empSel').selectOption({ label: 'Employée 1' });
  await page.locator('#nextM').click();
  await expect(page.locator('#tPlanned')).toBeVisible();

  const prevus = await page.evaluate(() => [...document.querySelectorAll('#sheetTable tbody tr')]
    .filter((r) => r.querySelector('[data-k="planned_start"]').value).length);
  expect(prevus, 'le mois doit être pré-rempli malgré le jour déjà encodé').toBeGreaterThan(15);
  // Les heures déjà encodées sont conservées.
  const ligne = page.locator('#sheetTable tbody tr').filter({ has: page.locator('[data-date$="-15"]') });
  await expect(ligne.locator('[data-k="start_time"]')).toHaveValue('14:00');
  await expect(ligne.locator('[data-k="end_time"]')).toHaveValue('18:00');
});

/* Les écouteurs temps réel étaient bornés à l'ANNÉE CIVILE alors que l'année
 * scolaire va d'août à juillet : la moitié de chaque année n'était jamais
 * suivie, et l'écran de l'administration affichait des chiffres périmés.
 * Ce test parle à un faux Firestore qui enregistre les requêtes : c'est le seul
 * moyen de vérifier une borne sans toucher à la vraie base. */
test('temps réel : les écouteurs suivent l’année scolaire, pas l’année civile', async ({ page }) => {
  await page.goto('/index.html');
  const res = await page.evaluate(async () => {
    let anneeEnBase = 2026;
    const poses = [];
    const rappels = {};
    const query = (col) => ({
      col, wheres: [],
      where(f, op, v) { const q = query(col); q.wheres = this.wheres.concat([[f, op, v]]); return q; },
      onSnapshot(opts, cb) { poses.push({ col, wheres: this.wheres }); rappels[col] = cb; return () => {}; },
    });
    const db = {
      collection: (c) => Object.assign(query(c), {
        doc: (id) => ({ get: async () => ({ exists: true, id,
          data: () => (id === 'app' ? { annee_scolaire: anneeEnBase } : { role: 'admin', active: true }) }) }),
      }),
    };
    let authCb = null;
    const auth = { currentUser: { uid: 'u1' }, setPersistence: async () => {},
                   onAuthStateChanged: (f) => { authCb = f; return () => {}; } };
    const store = new FirebaseStore({ auth: () => auth, firestore: () => db });
    store.onChange(() => {});
    authCb({ uid: 'u1' });
    await new Promise((r) => setTimeout(r, 60));
    const bornes = (col) => {
      const p = [...poses].reverse().find((x) => x.col === col);
      return p.wheres.map((w) => w.join(' ')).join(' | ');
    };
    const avant = { day_entries: bornes('day_entries'), kid_attendance: bornes('kid_attendance') };

    /* En production, un écouteur livre TOUJOURS un instantané initial avant le
     * moindre changement. On le reproduit : sans lui, le test ne testerait pas
     * le cas réel (cet instantané est désormais ignoré, voir onChange). */
    rappels.settings({ metadata: { hasPendingWrites: false }, docChanges: () => [],
      docs: [{ id: 'app', data: () => ({ annee_scolaire: 2026 }) }] });
    await new Promise((r) => setTimeout(r, 20));

    // L'administration ouvre l'année suivante : les écouteurs doivent suivre.
    anneeEnBase = 2027;
    rappels.settings({ metadata: { hasPendingWrites: false }, docChanges: () => [],
      docs: [{ id: 'app', data: () => ({ annee_scolaire: 2027 }) }] });
    await new Promise((r) => setTimeout(r, 80));
    return { avant, apres: { day_entries: bornes('day_entries'), kid_attendance: bornes('kid_attendance') } };
  });

  expect(res.avant.day_entries).toBe('entry_date >= 2026-08-01 | entry_date <= 2027-07-31');
  expect(res.avant.kid_attendance).toBe('entry_date >= 2026-08-01 | entry_date <= 2027-07-31');
  // Une nouvelle année ouverte repose les écouteurs sur la bonne période.
  expect(res.apres.day_entries).toBe('entry_date >= 2027-08-01 | entry_date <= 2028-07-31');
  expect(res.apres.kid_attendance).toBe('entry_date >= 2027-08-01 | entry_date <= 2028-07-31');
});

/* Le premier instantané d'un écouteur n'est pas un changement : c'est ce que
 * l'application vient de lire elle-même. Traité comme un changement, il vidait
 * les caches que le premier rendu venait de remplir, et le re-rendu groupé
 * relisait réglages, mois et horaire type. Mesure sur une capture réelle de
 * démarrage : trois allers-retours pour rien à 2,9-3,2 s (un document chacun,
 * tous déjà connus) et la vue redessinée ~800 ms après son apparition. */
test('démarrage : le premier instantané des écouteurs ne relance pas de lecture', async ({ page }) => {
  await page.goto('/index.html');
  const res = await page.evaluate(async () => {
    let annee = 2026;
    let lectures = 0;
    const rappels = {};
    const query = (col) => ({
      col,
      where() { return query(col); },
      onSnapshot(opts, cb) { rappels[col] = cb; return () => {}; },
    });
    const db = {
      collection: (c) => Object.assign(query(c), {
        doc: (id) => ({ get: async () => { lectures++; return { exists: true, id,
          data: () => (id === 'app' ? { annee_scolaire: annee } : { role: 'admin', active: true }) }; } }),
      }),
    };
    let authCb = null;
    const auth = { currentUser: { uid: 'u1' }, setPersistence: async () => {},
                   onAuthStateChanged: (f) => { authCb = f; return () => {}; } };
    const store = new FirebaseStore({ auth: () => auth, firestore: () => db });
    let rendus = 0;
    store.onChange(() => { rendus++; });
    authCb({ uid: 'u1' });
    await new Promise((r) => setTimeout(r, 60));

    // Ce que le premier rendu a lu et mémorisé.
    await store.getReglages();
    const reference = lectures;

    // Instantané INITIAL des écouteurs : rien ne doit bouger.
    const instantane = (docs) => ({ metadata: { hasPendingWrites: false },
      docChanges: () => docs.map((d) => ({ doc: d })), docs });
    rappels.settings(instantane([{ id: 'app', data: () => ({ annee_scolaire: annee }) }]));
    rappels.months(instantane([{ id: 'm1', data: () => ({}) }]));
    rappels.schedule_templates(instantane([{ id: 't1', data: () => ({}) }]));
    await new Promise((r) => setTimeout(r, 40));
    await store.getReglages();                     // doit rester mémorisé
    const apresInitial = { lectures: lectures - reference, rendus };

    // Changement RÉEL ensuite : là, il faut oublier et redessiner.
    annee = 2027;
    rappels.months(instantane([{ id: 'm1', data: () => ({ status: 'validated' }) }]));
    rappels.settings(instantane([{ id: 'app', data: () => ({ annee_scolaire: 2027 }) }]));
    await new Promise((r) => setTimeout(r, 60));
    const reglages = await store.getReglages();
    return { apresInitial, rendusApres: rendus, annee: reglages.annee_scolaire };
  });

  // Le premier instantané ne relit rien et ne redessine pas.
  expect(res.apresInitial.lectures).toBe(0);
  expect(res.apresInitial.rendus).toBe(0);
  // Un vrai changement, lui, est bien suivi.
  expect(res.rendusApres).toBeGreaterThan(0);
  expect(res.annee).toBe(2027);
});

/* Poser un motif de journée effaçait le temps de midi : en revenant à « — », la
 * journée repartait avec 30 minutes de trop au crédit de l'employée. */
test('feuille : le temps de midi survit à un aller-retour de motif', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#tWorked')).toBeVisible();
  const row = await firstWorkedRow(page);

  await pickBreak(row.locator('[data-k="break_minutes"]'), '30');
  await expect(row.locator('.c-worked')).toHaveText('3h30');

  // Motif posé : le temps de midi est masqué (sans objet), mais pas perdu.
  await row.locator('[data-k="jour_type"]').selectOption('recup');
  await expect(row.locator('.c-worked')).toHaveText('—');
  await expect(row.locator('[data-k="break_minutes"]')).toHaveValue('0');
  await expect(row.locator('[data-k="break_minutes"]')).toBeDisabled();

  // Retour à une journée ordinaire : il revient tel quel.
  await row.locator('[data-k="jour_type"]').selectOption('');
  await expect(row.locator('[data-k="break_minutes"]')).toHaveValue('30');
  await expect(row.locator('.c-worked')).toHaveText('3h30');
});

test('exports : le CSV des prestations porte le motif de la journée', async ({ page }) => {
  await loginAdmin(page);
  const row = await firstWorkedRow(page);
  await row.locator('[data-k="jour_type"]').selectOption('recup');
  await expect(row.locator('.c-worked')).toHaveText('—');

  await page.locator('.navbtn[data-v="employees"]').click();
  await expect(page.locator('#expCsvPresta')).toBeVisible();
  const dl = page.waitForEvent('download');
  await page.locator('#expCsvPresta').click();
  const flux = await (await dl).createReadStream();
  let csv = ''; for await (const c of flux) csv += c;

  expect(csv.split('\r\n')[0]).toContain('Motif');
  // Sans cette colonne, une journée récupérée apparaissait à 0 minute, inexpliquée.
  expect(csv).toContain('Récupération');
});

/* Chaque cellule enregistrée faisait DEUX allers-retours l'un après l'autre :
 * l'écriture, puis une relecture de la journée fusionnée. Le faux Firestore
 * ci-dessous compte les appels et vérifie que la fusion refaite en local donne
 * exactement le même document que celui du serveur. */
test('enregistrement : une cellule ne fait qu’un aller-retour', async ({ page }) => {
  await page.goto('/index.html');
  const res = await page.evaluate(async () => {
    const base = {};          // documents « côté serveur »
    const appels = { set: 0, get: 0 };
    const docRef = (col, id) => ({
      async set(data, opts) {
        appels.set++;
        base[id] = (opts && opts.merge) ? { ...(base[id] || {}), ...data } : { ...data };
      },
      async get() { appels.get++; return { id, exists: !!base[id], data: () => ({ ...base[id] }) }; },
    });
    const db = { collection: (c) => ({ doc: (id) => docRef(c, id) }) };
    const store = new FirebaseStore({
      auth: () => ({ setPersistence: async () => {}, onAuthStateChanged: () => () => {} }),
      firestore: () => db,
    });

    // Journée déjà connue (cas courant : la feuille du mois est affichée).
    store._entriesCache['e1'] = [{ id: 'e1_2026-09-01', employee_id: 'e1', entry_date: '2026-09-01',
      planned_start: '14:00', planned_end: '18:00', planned_minutes: 240,
      start_time: '14:00', end_time: '18:00', worked_minutes: 240, break_minutes: 30, justification: 'x' }];
    base['e1_2026-09-01'] = { ...store._entriesCache['e1'][0] };
    const rendu = await store.upsertEntry({ employee_id: 'e1', entry_date: '2026-09-01', jour_type: 'recup',
      start_time: '', end_time: '', worked_touched: true, worked_minutes: 0 });
    const connue = { set: appels.set, get: appels.get };

    // Le document rendu doit être IDENTIQUE à ce que le serveur a réellement enregistré.
    const serveur = { id: 'e1_2026-09-01', ...base['e1_2026-09-01'] };
    const identique = JSON.stringify(Object.entries(rendu).sort()) === JSON.stringify(Object.entries(serveur).sort());

    // Journée inconnue du cache : la relecture reste le filet de sécurité.
    appels.set = 0; appels.get = 0;
    await store.upsertEntry({ employee_id: 'e2', entry_date: '2026-09-02', justification: 'y' });
    return { connue, identique, inconnue: { set: appels.set, get: appels.get }, motif: rendu.jour_type, midi: rendu.break_minutes };
  });

  expect(res.connue).toEqual({ set: 1, get: 0 });      // un seul aller-retour
  expect(res.identique, 'la fusion locale doit donner le document du serveur').toBe(true);
  expect(res.motif).toBe('recup');
  expect(res.midi).toBe(30);                            // les champs non touchés sont conservés
  expect(res.inconnue).toEqual({ set: 1, get: 1 });     // repli quand la journée n'est pas en cache
});

/* Même défaut, en pire, sur l'écriture GROUPÉE. Ouvrir un mois neuf déclenche le
 * pré-remplissage : ~22 fiches écrites en un lot. Comme ce lot jetait tout le
 * cache de l'employée, le render() qui suit relisait son historique COMPLET.
 * Mesuré sur un changement de mois réel (capture réseau du 24/09/2026) :
 * 106 Ko relus pour 100 fiches déjà en mémoire, 81 % du trafic du geste, et ça
 * grossit de ~22 fiches par mois ouvert. Ce test compte les requêtes. */
test('pré-remplissage : un mois écrit ne fait pas relire tout l’historique', async ({ page }) => {
  await page.goto('/index.html');
  const res = await page.evaluate(async () => {
    const base = {};                                   // documents « côté serveur »
    const appels = { commit: 0, where: 0 };
    const db = {
      collection: (c) => ({
        doc: (id) => ({ _col: c, _id: id }),
        where: () => ({
          async get() {
            appels.where++;
            return { docs: Object.entries(base).map(([id, d]) => ({ id, data: () => ({ ...d }) })) };
          },
        }),
      }),
      batch: () => ({
        _ops: [],
        set(ref, data) { this._ops.push([ref._id, data]); },
        delete(ref) { this._ops.push([ref._id, null]); },
        async commit() {
          appels.commit++;
          this._ops.forEach(([id, data]) => { base[id] = { ...(base[id] || {}), ...data }; });
        },
      }),
    };
    const store = new FirebaseStore({
      auth: () => ({ setPersistence: async () => {}, onAuthStateChanged: () => () => {} }),
      firestore: () => db,
    });

    /* La feuille du mois est affichée : l'historique de l'employée est en cache.
     * Le 1er porte déjà une pause et une justification saisies à la main. */
    const veille = { id: 'e1_2026-12-01', employee_id: 'e1', entry_date: '2026-12-01',
      break_minutes: 30, justification: 'réunion', worked_touched: true };
    store._entriesCache['e1'] = [veille];
    base['e1_2026-12-01'] = { ...veille };
    for (let i = 2; i <= 40; i++) {                    // + un historique volumineux
      const d = `2026-11-${String(i).padStart(2, '0')}`;
      store._entriesCache['e1'].push({ id: `e1_${d}`, employee_id: 'e1', entry_date: d });
      base[`e1_${d}`] = { employee_id: 'e1', entry_date: d };
    }

    // Pré-remplissage : deux jours, dont celui déjà saisi.
    await store.upsertEntries([
      { employee_id: 'e1', entry_date: '2026-12-01', planned_start: '14:00', planned_end: '18:00', planned_minutes: 240 },
      { employee_id: 'e1', entry_date: '2026-12-02', planned_start: '14:00', planned_end: '18:00', planned_minutes: 240 },
    ]);

    // Ce que fait le render() qui suit : relire le mois.
    const apres = await store.entriesForMonth('e1', 2026, 12);
    const commit = appels.commit;
    const relectures = appels.where;

    const jour1 = apres.find((e) => e.entry_date === '2026-12-01') || {};
    const serveur = base['e1_2026-12-01'];
    const identique = jour1.planned_minutes === serveur.planned_minutes
      && jour1.break_minutes === serveur.break_minutes
      && jour1.justification === serveur.justification;

    // Cache froid : la lecture reste le filet de sécurité.
    appels.where = 0;
    await store.upsertEntries([{ employee_id: 'e2', entry_date: '2026-12-03' }]);
    await store.entriesForEmployee('e2');

    return { commit, relectures, identique, froid: appels.where,
      nb: apres.length, midi: jour1.break_minutes, motif: jour1.justification,
      prevu: jour1.planned_minutes };
  });

  expect(res.commit).toBe(1);                          // une seule écriture groupée
  expect(res.relectures).toBe(0);                      // et AUCUNE relecture de l'historique
  expect(res.nb).toBe(2);                              // les deux jours de décembre sont là
  expect(res.prevu).toBe(240);                         // l'horaire prévu a bien été posé
  expect(res.midi).toBe(30);                           // la pause saisie à la main survit
  expect(res.motif).toBe('réunion');                   // la justification aussi
  expect(res.identique, 'la fusion locale doit donner le document du serveur').toBe(true);
  expect(res.froid).toBe(1);                           // employée inconnue : on lit une fois
});

/* Le meme defaut, sur les presences. Ouvrir un mois neuf de l'onglet Enfants
 * pre-encode les jours habituels : ~160 presences ecrites d'un coup. Comme cette
 * ecriture oubliait le mois, le render() qui suit le relisait entierement.
 * Mesure sur un changement de mois reel (capture du 25/09/2026) : 86 Ko relus
 * pour ~150 presences deja en memoire, 34 % du trafic du geste. */
test('pré-encodage : un mois de présences écrit ne fait pas relire le mois', async ({ page }) => {
  await page.goto('/index.html');
  const res = await page.evaluate(async () => {
    const base = {};                                   // documents « côté serveur »
    const appels = { where: 0, commit: 0 };
    const requete = (clauses) => ({
      where: (champ, op, val) => requete([...clauses, [champ, op, val]]),
      async get() {
        appels.where++;
        const garde = (d) => clauses.every(([champ, op, val]) =>
          (op === '>=' ? d[champ] >= val : op === '<=' ? d[champ] <= val : d[champ] === val));
        return { docs: Object.entries(base).filter(([, d]) => garde(d))
          .map(([id, d]) => ({ id, data: () => ({ ...d }) })) };
      },
    });
    const db = {
      collection: (c) => ({
        where: (champ, op, val) => requete([[champ, op, val]]),
        doc: (id) => ({
          _col: c, _id: id,
          async set(data) { base[id] = { ...(base[id] || {}), ...data }; },
          async delete() { delete base[id]; },
        }),
      }),
      batch: () => ({
        _ops: [],
        set(ref, data) { this._ops.push([ref._id, data]); },
        delete(ref) { this._ops.push([ref._id, null]); },
        async commit() {
          appels.commit++;
          this._ops.forEach(([id, data]) => {
            if (data === null) delete base[id]; else base[id] = { ...(base[id] || {}), ...data };
          });
        },
      }),
    };
    const store = new FirebaseStore({
      auth: () => ({ setPersistence: async () => {}, onAuthStateChanged: () => () => {} }),
      firestore: () => db,
    });

    // Une absence déjà saisie en décembre, et un enregistrement de novembre qui
    // ne doit jamais apparaître dans le mois de décembre.
    base['k1_2026-12-01'] = { kid_id: 'k1', entry_date: '2026-12-01', status: 'absent' };
    base['k1_2026-11-30'] = { kid_id: 'k1', entry_date: '2026-11-30', status: 'present' };

    const avant = (await store.kidAttendanceForMonth(2026, 12)).length;   // 1re lecture : va au serveur
    const lectureInitiale = appels.where;

    // Pré-encodage : deux enfants, dont un jour déjà saisi (jamais écrasé côté app).
    await store.setKidAttendances([
      { kid_id: 'k1', entry_date: '2026-12-02', status: 'present' },
      { kid_id: 'k2', entry_date: '2026-12-02', status: 'present' },
      { kid_id: 'k2', entry_date: '2026-12-03', status: 'present' },
    ]);

    // Ce que fait le render() qui suit : relire le mois.
    const apres = await store.kidAttendanceForMonth(2026, 12);
    const relectures = appels.where - lectureInitiale;
    /* La lecture memorisee rend la MEME liste a chaque appel : on releve sa
     * taille ici, avant l'effacement plus bas qui la modifiera sur place. */
    const nb = apres.length;

    // La liste doit être celle du serveur, sans l'avoir relue.
    const serveur = Object.values(base).filter((d) => d.entry_date.startsWith('2026-12'));
    const memeNombre = apres.length === serveur.length;
    const absenceIntacte = (apres.find((a) => a.entry_date === '2026-12-01') || {}).status === 'absent';
    const novembreAbsent = !apres.some((a) => a.entry_date.startsWith('2026-11'));

    // Case effacée (3e état du cycle) : l'enregistrement disparaît, sans relecture.
    await store.setKidAttendance('k2', '2026-12-03', null);
    const apresEffacement = await store.kidAttendanceForMonth(2026, 12);
    const effacee = !apresEffacement.some((a) => a.kid_id === 'k2' && a.entry_date === '2026-12-03');
    const relecturesTotales = appels.where - lectureInitiale;

    // Mois jamais lu : la lecture a bien lieu.
    appels.where = 0;
    await store.setKidAttendances([{ kid_id: 'k1', entry_date: '2027-01-05', status: 'present' }]);
    const janvier = (await store.kidAttendanceForMonth(2027, 1)).length;

    return { avant, relectures, relecturesTotales, memeNombre, absenceIntacte, novembreAbsent,
      effacee, nb, froid: appels.where, janvier, commit: appels.commit };
  });

  expect(res.avant).toBe(1);                           // le mois de départ : une seule absence
  expect(res.relectures).toBe(0);                      // écriture groupée : AUCUNE relecture
  expect(res.relecturesTotales).toBe(0);               // case effacée : aucune non plus
  expect(res.nb).toBe(4);                              // 1 déjà là + 3 pré-encodées
  expect(res.memeNombre, 'la liste locale doit valoir celle du serveur').toBe(true);
  expect(res.absenceIntacte).toBe(true);               // une absence saisie n'est pas écrasée
  expect(res.novembreAbsent).toBe(true);               // le mois voisin ne fuit pas
  expect(res.effacee).toBe(true);                      // l'enregistrement effacé disparaît
  expect(res.froid).toBe(1);                           // mois jamais lu : on lit une fois
  expect(res.janvier).toBe(1);
});

/* L'année scolaire ouverte était lue AVANT l'authentification : les règles
 * Firestore refusent toute lecture à un visiteur non identifié, l'erreur était
 * avalée (« [annee] Missing or insufficient permissions » dans la console) et
 * l'application s'ouvrait sur la première année — close — quelle que soit
 * l'année réellement ouverte. Le faux magasin ci-dessous reproduit ce refus. */
test('démarrage : l’application s’ouvre sur l’année réellement ouverte', async ({ page }) => {
  await page.goto('/index.html');
  const res = await page.evaluate(async () => {
    const journal = [];
    let connectee = false;
    const vrai = new DemoStore();
    const faux = Object.create(Object.getPrototypeOf(vrai));
    Object.assign(faux, vrai);
    faux.getReglages = async () => {
      journal.push(connectee ? 'reglages(connectée)' : 'reglages(AVANT connexion)');
      if (!connectee) throw new Error('Missing or insufficient permissions');
      return { annee_scolaire: 2027 };
    };
    faux.getCurrentUser = async () => {
      journal.push('getCurrentUser');
      connectee = true;
      return { id: 'u-admin', full_name: 'Admin', role: 'admin', active: true };
    };
    createStore = async () => ({ store: faux, mode: 'demo' });
    ME = null;
    await boot();
    await new Promise((r) => setTimeout(r, 300));
    const t = document.querySelector('.toolbar strong');
    return { journal, ANNEE, ANNEE_VUE, mois: t ? t.textContent.trim() : '' };
  });

  // La lecture ne doit jamais précéder l'authentification.
  expect(res.journal[0]).toBe('getCurrentUser');
  expect(res.journal).not.toContain('reglages(AVANT connexion)');
  expect(res.ANNEE).toBe(2027);
  expect(res.ANNEE_VUE).toBe(2027);
  expect(res.mois).toBe('août 2027');
});

/* Les deux lectures du demarrage — l'annee ouverte et la liste des employees —
 * s'enchainaient l'une apres l'autre, alors que la seconde ne depend pas de la
 * premiere : deux attentes reseau la ou une suffit (~180 ms de trop, mesure sur
 * une capture reelle de demarrage). Ce test verifie qu'elles partent ensemble. */
test('démarrage : l’année et la liste des employées sont lues en parallèle', async ({ page }) => {
  await page.goto('/index.html');
  const res = await page.evaluate(async () => {
    const vrai = new DemoStore();
    const faux = Object.create(Object.getPrototypeOf(vrai));
    Object.assign(faux, vrai);
    let reglagesRendus = false;
    let profilsDemandesAvant = null;
    faux.getReglages = async () => {
      await new Promise((r) => setTimeout(r, 80));   // une lecture qui prend du temps
      reglagesRendus = true;
      return { annee_scolaire: 2026 };
    };
    faux.listProfiles = async () => {
      // Demandee AVANT que l'annee soit revenue => les deux attentes se recouvrent.
      if (profilsDemandesAvant === null) profilsDemandesAvant = !reglagesRendus;
      return [{ id: 'u-admin', full_name: 'Admin', role: 'admin', active: true },
              { id: 'e1', full_name: 'Employée', role: 'employee', active: true }];
    };
    faux.getCurrentUser = async () => ({ id: 'u-admin', full_name: 'Admin', role: 'admin', active: true });
    createStore = async () => ({ store: faux, mode: 'demo' });
    ME = null;
    await boot();
    await new Promise((r) => setTimeout(r, 300));
    return { profilsDemandesAvant, selEmp: SEL_EMP, annee: ANNEE };
  });

  expect(res.profilsDemandesAvant, 'les deux lectures doivent se recouvrir').toBe(true);
  // Et le resultat reste le meme : la feuille ouverte est celle d'une employee.
  expect(res.selEmp).toBe('e1');
  expect(res.annee).toBe(2026);
});

/* Les reports sont ecrits a l'ouverture de l'annee, pour les employees actives a
 * ce moment-la. Une employee engagee (ou reactivee) ensuite n'en a aucun : son
 * solde de depart etait ignore et sa feuille annoncait 0h00. Mesure faite lors de
 * la revue des calculs : 10 h de depart affichees 0h00. */
test('heures : le solde de départ sert de report quand aucun n’a été enregistré', async ({ page }) => {
  await page.goto('/index.html');
  const res = await page.evaluate(async () => {
    const profils = [
      // Presente a l'ouverture : son report a bien ete ecrit, il fait foi.
      { id: 'ancienne', role: 'employee', active: true, opening_minutes: 300, soldes: { 2027: 120 } },
      // Engagee APRES l'ouverture : aucun report ecrit pour elle.
      { id: 'nouvelle', role: 'employee', active: true, opening_minutes: 600, soldes: {} },
      // Report enregistre a ZERO : une valeur figee, pas un trou.
      { id: 'azero', role: 'employee', active: true, opening_minutes: 600, soldes: { 2027: 0 } },
    ];
    STORE = { listProfiles: async () => profils, entriesForEmployee: async () => [] };
    ANNEE = 2027; ANNEE_VUE = 2027;
    const lire = async (id) => ({
      report: await openingMinutes(id, 2027),
      affiche: (await monthSummary(id, 2027, 9)).carryIn,
      premiereAnnee: await openingMinutes(id, 2026),
    });
    return { ancienne: await lire('ancienne'), nouvelle: await lire('nouvelle'), azero: await lire('azero') };
  });

  // Un report enregistre fait foi, y compris s'il vaut zero.
  expect(res.ancienne.report).toBe(120);
  expect(res.ancienne.affiche).toBe(120);
  expect(res.azero.report).toBe(0);
  // Aucun report enregistre : le solde de depart n'est plus perdu.
  expect(res.nouvelle.report).toBe(600);
  expect(res.nouvelle.affiche).toBe(600);
  // La premiere annee reste reglee par le solde de depart, comme avant.
  expect(res.ancienne.premiereAnnee).toBe(300);
});

/* Le solde reporté est figé à l'ouverture de l'année — c'est le principe retenu.
 * Mais l'administration peut encore corriger une année close, et la correction
 * ne remonte pas : mesuré à l'audit, deux heures disparaissaient en silence.
 * Elle est désormais signalée, et un bouton la reporte. */
test('années : une correction dans l’année close est signalée et reportable', async ({ page }) => {
  page.on('dialog', (d) => d.accept());
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();
  await expect(page.locator('#nouvelleAnnee')).toBeVisible();

  // Ouverture de l'année suivante : les soldes de fin deviennent les reports.
  await page.locator('#nouvelleAnnee').click();
  await expect(page.locator('#app h2').first()).toContainText('2027-2028');
  await expect(page.locator('#app .msg.error')).toHaveCount(0);   // rien à signaler

  // Correction d'un jour dans l'année refermée.
  await page.locator('.navbtn[data-v="sheet"]').click();
  await page.locator('#anneeSel').selectOption('2026');
  await expect(page.locator('#tClosing')).toBeVisible();
  await page.locator('#nextM').click();
  const row = await firstWorkedRow(page);
  const avant = await page.locator('#tClosing').textContent();
  await pickTime(row.locator('[data-k="end_time"]'), '20:00');
  await expect(page.locator('#tClosing')).not.toHaveText(avant);

  // Le report de l'année ouverte n'a pas bougé (voulu), mais c'est annoncé.
  await page.locator('.navbtn[data-v="employees"]').click();
  const avert = page.locator('#app .msg.error');
  await expect(avert).toHaveCount(1);
  await expect(avert).toContainText('ne correspond plus');
  await expect(avert).toContainText('recalculé à');

  /* La valeur attendue est LUE dans l'avertissement, jamais écrite en dur : les
   * données de démonstration dépendent du jour où le test tourne. */
  const attendu = ((await avert.innerText()).match(/recalculé à\s*([+-]?\d+h\d{2})/) || [])[1];
  expect(attendu, 'la valeur recalculée doit être annoncée').toBeTruthy();

  // Le bouton remet le report à jour.
  await page.locator('#recalcSoldes').click();
  await expect(page.locator('#app .msg.error')).toHaveCount(0);
  // On revient sur l'année ouverte (la consultation était restée sur l'année close).
  await page.locator('.navbtn[data-v="sheet"]').click();
  await page.locator('#anneeSel').selectOption('2027');
  await expect(page.locator('.toolbar strong').first()).toHaveText(/août 2027/i);
  await expect(page.locator('#tCarry')).toHaveText(attendu.replace('+', ''));
});

/* L'inscription Firebase est ouverte (c'est par elle que l'onglet Utilisateurs
 * crée les comptes) et la configuration du projet est publique : l'application
 * créait alors elle-même une fiche « employée active » pour tout compte
 * authentifié sans fiche — n'importe qui pouvait donc se fabriquer un accès aux
 * données des enfants. Elle refuse désormais, et le dit. */
test('accès : un compte authentifié sans fiche est refusé, pas provisionné', async ({ page }) => {
  await page.goto('/index.html');
  const res = await page.evaluate(async () => {
    const journal = [];
    const db = { collection: (c) => ({ doc: (id) => ({
      get: async () => { journal.push('lecture ' + c + '/' + id); return { exists: false, id, data: () => ({}) }; },
      set: async () => { journal.push('ECRITURE ' + c + '/' + id); },
    }) }) };
    const auth = { currentUser: { uid: 'inconnu', email: 'inconnu@example.com' },
      setPersistence: async () => {}, onAuthStateChanged: () => () => {},
      signOut: async () => { journal.push('signOut'); } };
    const store = new FirebaseStore({ auth: () => auth, firestore: () => db });
    let erreur = null;
    try { await store.getCurrentUser(); } catch (e) { erreur = { code: e.code, message: e.message }; }
    return { journal, erreur };
  });

  expect(res.erreur && res.erreur.code).toBe('non-autorise');
  expect(res.erreur.message).toContain("n'est pas autorisé");
  // Le point essentiel : AUCUNE fiche n'est écrite.
  expect(res.journal.filter((l) => l.startsWith('ECRITURE'))).toHaveLength(0);

  // Et l'écran correspondant est explicite, sans jargon de permission.
  const ecran = await page.evaluate(() => {
    showNonAutorise("Ce compte n'est pas autorisé à utiliser le programme.");
    return { titre: document.querySelector('#login h1').textContent,
             shell: document.getElementById('appShell').style.display };
  });
  expect(ecran.titre).toBe('Accès non autorisé');
  expect(ecran.shell).toBe('none');
});

/* Les bibliotheques sont HEBERGEES avec l'application (js/vendor) : un CDN
 * bloque ou lent empechait tout PDF (mesure d'octobre). Ce test empeche de
 * revenir a une adresse exterieure, et garde la version exacte dans le nom du
 * fichier — le service worker sert ces fichiers sur leur adresse exacte. */
test('bibliothèques : hébergées avec l’application, versions figées dans le nom', async ({ page }) => {
  const source = await (await page.request.get('/js/app.js')).text();
  expect(source).not.toMatch(/https:\/\/cdn\.jsdelivr\.net\/npm\//);
  const urls = source.match(/'js\/vendor\/[^']+'/g) || [];
  expect(urls.length).toBe(3);
  for (const u of urls.map((x) => x.slice(1, -1))) {
    expect(u, `version non figée : ${u}`).toMatch(/-\d+\.\d+\.\d+\./);
    const r = await page.request.get('/' + u);
    expect(r.status(), `fichier absent : ${u}`).toBe(200);
  }
  expect(urls.some((u) => u.includes('chart-4.5.1'))).toBe(true);
  expect(urls.some((u) => u.includes('jspdf-2.5.1'))).toBe(true);
});

/* Le chemin REEL des PDF n'etait jamais teste : la suite coupait le CDN. Les
 * bibliotheques etant desormais servies par l'application, chaque export doit
 * produire un vrai fichier PDF. */
test('exports : les sept PDF sortent pour de vrai', async ({ page }) => {
  await loginAdmin(page);
  const exports = [
    ['sheet', '#pdfBtn', /^prestations_.+\.pdf$/],
    ['recap', '#recapPdfBtn', /^recapitulatif_\d{4}-\d{2}\.pdf$/],
    ['children', '#listePdfBtn', /^liste_enfants_.+\.pdf$/],
    ['children', 'fiche', /^fiche_.+\.pdf$/],
    ['stats', '#statsPdfBtn', /^statistiques_.+\.pdf$/],
    ['children', '#onePdfBtn', /^presences_ONE_\d{4}-\d{2}\.pdf$/],
    ['benevoles', '#benPdfBtn', /^presences_benevoles_\d{4}-\d{2}\.pdf$/],
  ];
  for (const [vue, bouton, nom] of exports) {
    await page.locator(`.navbtn[data-v="${vue}"]`).click();
    let sel = bouton;
    if (bouton === 'fiche') { await page.locator('[data-fiche]').first().click(); sel = '#fichePdf'; }
    await expect(page.locator(sel)).toBeVisible();
    const [dl] = await Promise.all([page.waitForEvent('download'), page.locator(sel).click()]);
    expect(dl.suggestedFilename()).toMatch(nom);
    const debut = require('fs').readFileSync(await dl.path()).subarray(0, 5).toString('latin1');
    expect(debut, `${sel} : ce n'est pas un PDF`).toBe('%PDF-');
  }
});

/* Trois boutons s'appelaient « Export PDF » : on ne savait pas ce qu'on
 * telechargeait. Chaque libelle nomme le document et sa periode, et un message
 * nomme le fichier arrive. */
test('exports : chaque bouton dit ce qu’il télécharge, et le fichier est nommé', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="sheet"]').click();
  await expect(page.locator('#pdfBtn')).toContainText(/PDF — Prestations de .+, septembre 2026/);
  const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('#pdfBtn').click()]);
  await expect(page.locator('#toast')).toContainText(`PDF téléchargé : ${dl.suggestedFilename()}`);
  await page.locator('.navbtn[data-v="recap"]').click();
  await expect(page.locator('#recapPdfBtn')).toContainText('Récapitulatif des heures, septembre 2026');
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('#listePdfBtn')).toContainText('PDF — Liste des enfants');
  await page.locator('[data-fiche]').first().click();
  await expect(page.locator('#fichePdf')).toContainText('Fiche de présence 2026-2027');
  await page.locator('.navbtn[data-v="stats"]').click();
  await expect(page.locator('#statsPdfBtn')).toContainText('Statistiques 2026');
  // Plus aucun bouton anonyme « Export PDF ».
  await expect(page.locator('button', { hasText: /^🖨️ Export PDF$/ })).toHaveCount(0);
});

/* Le bouton des statistiques n'etait branche qu'une fois les graphiques charges :
 * pendant ce temps, un clic ne faisait rien, sans message. */
test('statistiques : l’export PDF répond même pendant le chargement du graphique', async ({ page }) => {
  let relacher;
  const bloque = new Promise((ok) => { relacher = ok; });
  await page.route(/\/js\/vendor\/chart-/, async (route) => { await bloque; await route.continue(); });
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="stats"]').click();
  await expect(page.locator('#statsPdfBtn')).toBeVisible();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('#statsPdfBtn').click()]);
  expect(dl.suggestedFilename()).toMatch(/^statistiques_/);
  relacher();
});

/* Repli quand jsPDF reste introuvable : il ouvrait une fenetre surgissante apres
 * un `await`, que Chrome bloquait. Il imprime maintenant depuis un cadre de la
 * page : aucune fenetre ne s'ouvre. */
test('exports : sans jsPDF, le repli imprime sans fenêtre surgissante', async ({ page }) => {
  await page.route(/\/js\/vendor\/jspdf/, (route) => route.abort());
  await loginAdmin(page);
  await page.evaluate(() => { window.__imprime = 0; });
  let fenetres = 0;
  page.on('popup', () => { fenetres++; });
  await page.locator('.navbtn[data-v="recap"]').click();
  // On intercepte l'impression du cadre (la vraie boite d'impression bloquerait le test).
  await page.evaluate(() => {
    const ajout = Node.prototype.appendChild;
    Node.prototype.appendChild = function (n) {
      const r = ajout.call(this, n);
      if (n.tagName === 'IFRAME') n.contentWindow.print = () => { window.__imprime++; };
      return r;
    };
  });
  await page.locator('#recapPdfBtn').click();
  await expect.poll(() => page.evaluate(() => window.__imprime)).toBe(1);
  expect(fenetres).toBe(0);
  await expect(page.locator('#toast')).not.toContainText('bloquée');
});

/* Le pré-remplissage écrit le mois entier : un mois à venir s'affichait
 * « Total presté 88h00 » alors que rien n'avait été travaillé. Les totaux
 * restent ceux du mois complet (sinon l'écart, donc le solde, serait faux) ;
 * une mention dit ce qui est réellement presté à ce jour. */
test('feuille : un mois à venir annonce ce qui est réellement presté', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('#empSel').selectOption({ label: 'Employée 1' });
  const mention = page.locator('#app p:has-text("Jours à venir compris")');

  // Mois suivant : entièrement à venir.
  await page.locator('#nextM').click();
  await expect(page.locator('#tPlanned')).toBeVisible();
  await expect(mention).toHaveCount(1);
  await expect(mention).toContainText('0h00');
  // Les totaux du mois complet, eux, ne bougent pas.
  await expect(page.locator('#tWorked')).toHaveText(await page.locator('#tPlanned').textContent());
  await expect(page.locator('#tDelta')).toHaveText('—');

  // Un mois passé n'affiche rien de plus.
  await page.locator('#prevM').click();
  await page.locator('#prevM').click();
  await expect(page.locator('.toolbar strong').first()).toHaveText(/août 2026/i);
  await expect(mention).toHaveCount(0);
});

/* L'écran de connexion n'était pas un formulaire et son champ mot de passe était
 * retiré du DOM juste après la connexion : aucun gestionnaire de mots de passe
 * ne voyait passer une connexion, et il fallait retaper son mot de passe à
 * chaque fois — plusieurs fois par jour, la déconnexion automatique tombant au
 * bout de 15 minutes. (La fenêtre « Enregistrer le mot de passe ? » est une
 * décision du navigateur, invisible d'un test : on vérifie la structure.) */
test('connexion : un vrai formulaire, que le navigateur peut retenir', async ({ page }) => {
  await page.goto('/index.html');
  await expect(page.locator('#loginForm')).toBeVisible();
  // Les deux champs sont DANS le formulaire, avec leurs attributs d'autocomplétion.
  await expect(page.locator('#loginForm #email')).toHaveAttribute('autocomplete', 'username');
  await expect(page.locator('#loginForm #pwd')).toHaveAttribute('autocomplete', 'current-password');
  await expect(page.locator('#loginForm #loginBtn')).toHaveAttribute('type', 'submit');

  // Entrée depuis le champ email suffit (avant, seul le champ mot de passe réagissait).
  await page.locator('#email').press('Enter');
  await expect(page.locator('#appShell')).toBeVisible();

  // Et le champ n'est plus arraché du DOM après la connexion.
  await expect(page.locator('#login')).toBeHidden();
  await expect(page.locator('#loginForm #pwd')).toHaveCount(1);
});

/* `assets/icon.svg` n'était référencé nulle part (les icônes servies sont
 * icon-192.png et icon-512.png) : supprimé. Ce test empêche qu'un fichier
 * fantôme revienne s'installer sans être utilisé. */
test('ressources : aucune icône fantôme dans le manifeste ni dans le service worker', async ({ page }) => {
  const manifeste = await (await page.request.get('/manifest.webmanifest')).text();
  const sw = await (await page.request.get('/sw.js')).text();
  const html = await (await page.request.get('/index.html')).text();
  for (const [nom, contenu] of [['manifeste', manifeste], ['service worker', sw], ['index.html', html]]) {
    expect(contenu, `${nom} référence assets/icon.svg, qui n'existe plus`).not.toContain('icon.svg');
  }
  // Et les icônes réellement annoncées répondent bien.
  for (const f of ['assets/icon-192.png', 'assets/icon-512.png', 'assets/logo.svg']) {
    expect((await page.request.get('/' + f)).status(), f).toBe(200);
  }
  expect((await page.request.get('/assets/icon.svg')).status()).toBe(404);
});

/* Liste imprimable des enfants et de leurs jours habituels — administration
 * seule. Le document qu'on affiche au local ou qu'on glisse dans le dossier. */
test('enfants : l’administration télécharge la liste et les jours habituels en PDF', async ({ page }) => {
  await loginAdmin(page);
  await page.evaluate(() => {
    const db = JSON.parse(localStorage.getItem('ecole_db'));
    db.kids = [
      { id: 'a', first_name: 'Lucas', last_name: 'Martin', school: 'ARAHF', grade: '3e', birthdate: '2016-04-05', days: [1, 3, 5], active: true },
      { id: 'b', first_name: 'Emma', last_name: 'Bernard', school: 'Saint-Remacle', grade: 'M2', birthdate: '2020-11-30', days: [2, 4], active: true },
      { id: 'c', first_name: 'Noah', last_name: 'Dubois', school: '', grade: '', birthdate: '', days: [], active: true },
      { id: 'd', first_name: 'Parti', last_name: 'Ancien', school: 'ARAHF', grade: '5e', birthdate: '2015-01-01', days: [1], active: false },
    ];
    localStorage.setItem('ecole_db', JSON.stringify(db));
  });
  await page.reload();
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('#listePdfBtn')).toBeVisible();

  // jsPDF vient d'un CDN, coupé pendant les tests : on note ce qu'on lui demande.
  await page.evaluate(() => {
    window.__pdf = { tables: [], texts: [], saved: null };
    class FauxDoc {
      constructor() { this.internal = { pageSize: { getHeight: () => 297 } }; }
      setFontSize() {} setTextColor() {} addImage() {} addPage() {}
      text(t) { window.__pdf.texts.push(t); }
      autoTable(o) {
        window.__pdf.tables.push({ head: o.head[0], body: o.body });
        this.lastAutoTable = { finalY: window.__pdf.tables.length * 40 };
      }
      save(n) { window.__pdf.saved = n; }
    }
    window.jspdf = { jsPDF: FauxDoc };
  });
  await page.locator('#listePdfBtn').click();
  await expect.poll(async () => (await page.evaluate(() => window.__pdf)).saved).toBeTruthy();
  const r = await page.evaluate(() => window.__pdf);

  expect(r.saved).toMatch(/^liste_enfants_\d{4}-\d{2}-\d{2}\.pdf$/);
  expect(r.tables[0].head).toEqual(['Enfant', 'Année', 'École', 'Naissance', 'Jours habituels']);
  // Trois enfants actifs, par ordre alphabétique ; l'enfant retiré n'y est pas.
  expect(r.tables[0].body.map((l) => l[0])).toEqual(['BERNARD Emma', 'DUBOIS Noah', 'MARTIN Lucas']);
  expect(r.texts.join(' ')).toContain('3 enfants');
  // Les jours sont écrits dans l'ordre de la semaine, lundi d'abord.
  expect(r.tables[0].body[2][4]).toBe('Lun Mer Ven');
  expect(r.tables[0].body[1][4]).toBe('-');          // aucun jour renseigné
  // Et l'effectif attendu par jour est rappelé.
  expect(r.tables[1].body).toEqual([['Lundi', '1'], ['Mardi', '1'], ['Mercredi', '1'], ['Jeudi', '1'], ['Vendredi', '1']]);
  await expect(page.locator('#toast')).not.toContainText('impossible');
});

test('enfants : la liste PDF n’est pas proposée aux employées', async ({ page }) => {
  await loginEmployee(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('table.attend')).toBeVisible();
  await expect(page.locator('#listePdfBtn')).toHaveCount(0);
});

test('bénévoles : l’administration ajoute une fiche, une présence se coche, la fiche montre le contact', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="benevoles"]').click();
  await page.locator('#bToggle').click();
  await page.locator('#bFirst').fill('Test');
  await page.locator('#bLast').fill('<b>Essai</b>');
  await page.locator('#bEmail').fill('test@example.com');
  await page.locator('#bPhone').fill('0470/00 00 00');
  await page.locator('#bAdd').click();
  const ligne = page.locator('table.attend tbody tr', { hasText: 'ESSAI' });
  await expect(ligne).toHaveCount(1);
  // Un 1er octobre (jeudi) : case encodable, cycle vide → présent → absent.
  await page.locator('#nextM').click();
  const ligneOct = page.locator('table.attend tbody tr', { hasText: 'ESSAI' });
  const cell = ligneOct.locator('td.daycell button').first();
  await cell.click();
  await expect(cell).toHaveText('✓');
  await cell.click();
  await expect(cell).toHaveText('✗');
  // Fiche : contact affiché, nom échappé (pas de balise <b> interprétée).
  await ligneOct.locator('button.kidnom').click();
  const fiche = page.locator('#ficheBenevole');
  await expect(fiche).toContainText('test@example.com');
  await expect(fiche).toContainText('0470/00 00 00');
  await expect(fiche.locator('h3 b')).toHaveCount(0);
});

test('bénévoles : une employée encode les présences mais ne modifie aucune fiche', async ({ page }) => {
  await loginEmployee(page);
  await page.locator('.navbtn[data-v="benevoles"]').click();
  await expect(page.locator('table.attend')).toBeVisible();
  await expect(page.locator('#bToggle')).toHaveCount(0);
  await expect(page.locator('[data-editben]')).toHaveCount(0);
  await expect(page.locator('[data-archben]')).toHaveCount(0);
  await expect(page.locator('#app .msg')).toContainText('administration');
});

/* ================================================================
 * Stages et fermetures
 * Le pre-encodage marquait « present » tous les enfants a leurs jours habituels,
 * conges et jours feries compris (mesure : 3 enfants « presents » le 11 novembre).
 * Une periode suspend la grille habituelle ; un stage compte un NOMBRE par jour.
 * ================================================================ */
async function joursHabituelsLundiJeudi(page) {
  await page.evaluate(async () => {
    for (const k of await STORE.listKids()) await STORE.setKidInfo(k.id, { ...k, days: [1, 2, 3, 4] });
  });
}
async function allerEnNovembre(page) {
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('table.attend')).toBeVisible();
  await page.locator('#nextM').click();
  await page.locator('#nextM').click();
  await expect(page.locator('.toolbar strong').first()).toHaveText(/novembre 2026/i);
}

test('fermeture : un jour férié déclaré n’est plus pré-encodé ni compté', async ({ page }) => {
  await loginAdmin(page);
  await joursHabituelsLundiJeudi(page);
  // Déclarée par l'interface, comme le fera l'administration.
  await page.locator('.navbtn[data-v="children"]').click();
  await page.locator('#perToggle').click();
  await page.locator('#perType').selectOption('fermeture');
  await page.locator('#perDebut').fill('2026-11-11');
  await page.locator('#perFin').fill('2026-11-11');
  await page.locator('#perIntitule').fill('Armistice');
  await page.locator('#perAdd').click();
  await expect(page.locator('#toast')).toContainText('Période enregistrée');

  await allerEnNovembre(page);
  const r = await page.evaluate(async () => {
    const att = await STORE.kidAttendanceForMonth(2026, 11);
    const n = (d) => att.filter((a) => a.entry_date === d).length;
    return { mer11: n('2026-11-11'), mer18: n('2026-11-18') };
  });
  expect(r.mer11).toBe(0);    // le jour férié n'est pas pré-encodé
  expect(r.mer18).toBe(3);    // un mercredi ordinaire l'est toujours
  await expect(page.locator('[data-daytot="11"]').first()).toHaveText('0');
  await expect(page.locator('[data-daytot="18"]').first()).toHaveText('3');
  await expect(page.locator('button.presbtn[data-date="2026-11-11"]')).toHaveCount(0);   // cases neutralisées
  await expect(page.locator('.periodes-mois')).toContainText('Fermé — Armistice');
});

test('stage : un nombre par jour remplace la grille, et revient après suppression', async ({ page }) => {
  await loginAdmin(page);
  await joursHabituelsLundiJeudi(page);
  // Novembre pré-encodé AVANT la déclaration du stage : ces présences existent déjà.
  await allerEnNovembre(page);
  await expect(page.locator('[data-daytot="2"]').first()).toHaveText('3');
  await page.evaluate(() => STORE.savePeriode({ type: 'stage', debut: '2026-11-02', fin: '2026-11-06', intitule: "Stage d'automne" }));
  await page.locator('#prevM').click(); await page.locator('#nextM').click();
  await expect(page.locator('tr.stagerow')).toBeVisible();
  // Les présences déjà encodées sont ignorées, pas effacées.
  await expect(page.locator('[data-daytot="2"]').first()).toHaveText('0');
  const champ = page.locator('input.stagecnt[data-date="2026-11-02"]');
  await champ.fill('12'); await champ.press('Enter');
  await expect(page.locator('[data-daytot="2"]').first()).toHaveText('12');
  await expect(page.locator('#stageTot')).toHaveText('12');
  const stats = await page.evaluate(async () => (await STORE.allChildrenEntre('2026-11-01', '2026-11-30'))
    .filter((x) => x.entry_date <= '2026-11-06'));
  expect(stats).toEqual([{ entry_date: '2026-11-02', children: 12 }]);
  // Le nombre est bien enregistré (survit à un nouvel affichage).
  await page.locator('#prevM').click(); await page.locator('#nextM').click();
  await expect(page.locator('input.stagecnt[data-date="2026-11-02"]')).toHaveValue('12');
  // Suppression de la période : la grille habituelle et ses présences reviennent.
  page.on('dialog', (d) => d.accept());
  await page.locator('#perToggle').click();
  await page.locator('[data-delper]').first().click();
  await expect(page.locator('#toast')).toContainText('Période supprimée');
  await expect(page.locator('tr.stagerow')).toHaveCount(0);
  await expect(page.locator('[data-daytot="2"]').first()).toHaveText('3');
});

test('stage : une employée encode le nombre, mais ne déclare pas de période', async ({ page }) => {
  await page.goto('/index.html');
  await page.evaluate(async () => {
    await new DemoStore().savePeriode({ type: 'stage', debut: '2026-09-21', fin: '2026-09-25', intitule: 'Stage' });
  });
  await loginEmployee(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('tr.stagerow')).toBeVisible();
  await expect(page.locator('#perToggle')).toHaveCount(0);
  await expect(page.locator('#perCard')).toHaveCount(0);
  const champ = page.locator('input.stagecnt[data-date="2026-09-22"]');
  await champ.fill('8'); await champ.press('Enter');
  await expect(page.locator('[data-daytot="22"]').first()).toHaveText('8');
});

test('périodes : une déclaration incohérente est refusée avec un message clair', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="children"]').click();
  await page.locator('#perToggle').click();
  await page.locator('#perDebut').fill('2026-11-10');
  await page.locator('#perFin').fill('2026-11-05');
  await page.locator('#perAdd').click();
  await expect(page.locator('#toast')).toContainText('La date de fin précède la date de début');
  const n = await page.evaluate(async () => (await STORE.listPeriodes()).length);
  expect(n).toBe(0);
});

/* Tant que les regles Firestore des deux nouvelles collections ne sont pas
 * publiees, toute lecture est refusee : l'onglet Enfants ne doit pas tomber. */
test('périodes : avant publication des règles Firestore, rien ne casse', async ({ page }) => {
  await page.goto('/index.html');
  const r = await page.evaluate(async () => {
    const refus = () => Promise.reject(Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' }));
    const requete = { where() { return requete; }, get: refus };
    const db = { collection: () => ({ get: refus, where: () => requete }) };
    const store = new FirebaseStore({ auth: () => ({ setPersistence: async () => {}, onAuthStateChanged: () => () => {} }),
      firestore: () => db });
    const periodes = await store.listPeriodes();
    const effectifs = await store.stageEffectifsEntre('2026-11-01', '2026-11-30');
    return { periodes, effectifs, signal: store.periodesIndisponibles };
  });
  expect(r.periodes).toEqual([]);
  expect(r.effectifs).toEqual([]);
  expect(r.signal).toBe(true);
});

/* Tableau pour l'ONE : un nombre par jour ecoule, aucun nom, et les memes
 * comptes que la grille (stage = nombre encode, fermeture = personne). */
test('ONE : le PDF du mois donne un nombre par jour, sans aucun nom', async ({ page }) => {
  await loginAdmin(page);
  await page.evaluate(async () => {
    await STORE.savePeriode({ type: 'stage', debut: '2026-09-07', fin: '2026-09-08', intitule: 'Stage nature' });
    await STORE.savePeriode({ type: 'fermeture', debut: '2026-09-09', fin: '2026-09-09', intitule: 'Journée pédagogique' });
    await STORE.setStageEffectif('2026-09-07', 9);
  });
  await page.locator('.navbtn[data-v="children"]').click();
  await expect(page.locator('#onePdfBtn')).toContainText('PDF — ONE, septembre 2026');
  const grille = {};
  for (const d of [1, 2, 3, 4, 7, 8, 9, 10]) grille[d] = Number(await page.locator(`[data-daytot="${d}"]`).first().innerText());
  const noms = await page.evaluate(async () => (await STORE.listKids()).flatMap((k) => [k.first_name, k.last_name]));
  await page.evaluate(() => {
    window.__pdf = { tables: [], textes: [], nom: null };
    class FauxDoc {
      constructor() { this.lastAutoTable = { finalY: 60 }; this.internal = { pageSize: { getHeight: () => 297, getWidth: () => 210 } }; }
      addImage() {} setFontSize() {} setTextColor() {}
      text(t) { window.__pdf.textes.push(String(t)); }
      autoTable(o) { window.__pdf.tables.push({ head: o.head, body: o.body }); }
      save(n) { window.__pdf.nom = n; }
    }
    window.jspdf = { jsPDF: FauxDoc };
  });
  await page.locator('#onePdfBtn').click();
  await expect.poll(() => page.evaluate(() => window.__pdf.nom)).toBe('presences_ONE_2026-09.pdf');
  const pdf = await page.evaluate(() => window.__pdf);
  const lignes = pdf.tables[0].body;
  // Les jours de semaine écoulés au 10/09 (date figée des tests), week-ends exclus.
  expect(lignes.map((l) => l[0])).toEqual(['Mar 01/09', 'Mer 02/09', 'Jeu 03/09', 'Ven 04/09',
    'Lun 07/09', 'Mar 08/09', 'Mer 09/09', 'Jeu 10/09']);
  const parJour = Object.fromEntries(lignes.map((l) => [Number(l[0].slice(-5, -3)), l]));
  expect(parJour[7][1]).toBe('9');  expect(parJour[7][2]).toBe('Stage - Stage nature');
  expect(parJour[8][1]).toBe('0');  expect(parJour[8][2]).toBe('Stage - Stage nature');
  expect(parJour[9][1]).toBe('-');  expect(parJour[9][2]).toBe('Fermé - Journée pédagogique');
  // Mêmes comptes que la ligne « Total présents / jour » de la grille.
  for (const d of [1, 2, 3, 4, 7, 8, 10]) expect(Number(parJour[d][1]), `jour ${d}`).toBe(grille[d]);
  const total = [1, 2, 3, 4, 7, 8, 10].reduce((s, d) => s + grille[d], 0);
  expect(pdf.tables[1].body[0]).toEqual(['Total des présences du mois', String(total)]);
  // Aucun nom d'enfant nulle part dans le document.
  const tout = JSON.stringify(pdf);
  for (const n of noms.filter(Boolean)) expect(tout).not.toContain(n);
});

/* PDF du mois des benevoles : une ligne par benevole, puis le nombre de benevoles
 * presents chaque jour, et un bilan. */
test('bénévoles : le PDF du mois reprend chaque bénévole et chaque jour', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="benevoles"]').click();
  await expect(page.locator('#benPdfBtn')).toContainText('Présences des bénévoles, septembre 2026');
  // Une absence saisie : Alice (mardis) absente le 8.
  await page.evaluate(() => STORE.setBenevoleAttendance('b1', '2026-09-08', 'absent'));
  await page.locator('.navbtn[data-v="children"]').click();
  await page.locator('.navbtn[data-v="benevoles"]').click();
  await page.evaluate(() => {
    window.__pdf = { tables: [], nom: null };
    class FauxDoc {
      constructor() { this.lastAutoTable = { finalY: 60 }; }
      addImage() {} setFontSize() {} setTextColor() {} text() {}
      autoTable(o) { window.__pdf.tables.push({ head: o.head, body: o.body }); }
      save(n) { window.__pdf.nom = n; }
    }
    window.jspdf = { jsPDF: FauxDoc };
  });
  await page.locator('#benPdfBtn').click();
  await expect.poll(() => page.evaluate(() => window.__pdf.nom)).toBe('presences_benevoles_2026-09.pdf');
  const pdf = await page.evaluate(() => window.__pdf);
  const parNom = Object.fromEntries(pdf.tables[0].body.map((l) => [l[0], l]));
  expect(parNom['DUPUIS Alice']).toEqual(['DUPUIS Alice', '01, 15, 22, 29', '4', '1']);
  expect(parNom['SIMON Marc']).toEqual(['SIMON Marc', '03, 10, 17, 24', '4', '0']);
  expect(pdf.tables[1].body.length).toBe(8);                       // 8 jours avec un bénévole
  expect(pdf.tables[2].body[0]).toEqual(['Total des présences du mois', '8']);
});

/* Les semaines de stage comptent dans les statistiques, critere d'agrement
 * « 6 a 15 ans » compris (enfants sans fiche : comptes par defaut). */
test('statistiques : les jours de stage comptent, critère des 6-15 ans compris', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="stats"]').click();
  const critere = page.locator('table tbody tr', { hasText: '6 à 15 ans' });
  const avant = parseFloat(await critere.locator('td').nth(1).innerText());
  await page.evaluate(async () => {
    await STORE.savePeriode({ type: 'stage', debut: '2026-09-07', fin: '2026-09-08', intitule: 'Stage' });
    await STORE.setStageEffectif('2026-09-07', 30);
    await STORE.setStageEffectif('2026-09-08', 30);
  });
  await page.locator('.navbtn[data-v="sheet"]').click();
  await page.locator('.navbtn[data-v="stats"]').click();
  await expect(critere).toContainText('dont 2 jour(s) de stage');
  const apres = parseFloat(await critere.locator('td').nth(1).innerText());
  expect(apres).toBeGreaterThan(avant);
  // Et la moyenne générale aussi.
  await expect(page.locator('.hero-stat')).toContainText(/\d+ enfants encodés/);
  const total = await page.evaluate(async () => (await STORE.allChildrenEntre('2026-09-07', '2026-09-08'))
    .reduce((s, x) => s + x.children, 0));
  expect(total).toBe(60);
});

/* Une semaine ne compte comme ouverte que si des enfants etaient la : l'equipe
 * peut etre a l'EDD sans aucun enfant (reunion, preparation). */
test('statistiques : une semaine sans enfants ne compte pas comme ouverte', async ({ page }) => {
  await loginAdmin(page);
  const semaines = async () => {
    await page.locator('.navbtn[data-v="sheet"]').click();
    await page.locator('.navbtn[data-v="stats"]').click();
    const c = page.locator('table tbody tr', { hasText: 'Ouvert' });
    await expect(c).toContainText('seuls comptent les jours où des enfants étaient présents');
    return parseInt(await c.locator('td').nth(1).innerText(), 10);
  };
  const avant = await semaines();
  // Les travailleuses ont presté la semaine du 31/08 (données de démonstration) ;
  // on retire tous les enfants de cette semaine-là.
  const prestees = await page.evaluate(async () => {
    const jours = ['2026-08-31', '2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04'];
    const att = await STORE.kidAttendanceEntre('2026-08-31', '2026-09-04');
    await STORE.setKidAttendances(att.map((a) => ({ kid_id: a.kid_id, entry_date: a.entry_date, status: null })));
    const ent = await STORE.allEntriesEntre('2026-08-31', '2026-09-04');
    return ent.reduce((s, e) => s + effectiveWorked(e), 0) >= 120 && jours.length;
  });
  expect(prestees, 'il faut des heures prestées cette semaine-là').toBeTruthy();
  expect(await semaines()).toBe(avant - 1);
});

/* Les 31 colonnes se ressemblaient : rien ne separait les semaines. Un trait
 * avant chaque lundi, et le week-end (EDD fermee sauf exception) en retrait,
 * mais toujours cliquable. Meme traitement dans l'onglet Benevoles. */
test('grilles : les semaines sont séparées et le week-end est en retrait', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginAdmin(page);
  for (const vue of ['children', 'benevoles']) {
    await page.locator(`.navbtn[data-v="${vue}"]`).click();
    await expect(page.locator('table.attend')).toBeVisible();
    const m = await page.evaluate(() => {
      const ths = [...document.querySelectorAll('table.attend thead tr:first-child th.daycol')];
      const lundis = ths.filter((th) => th.querySelector('.dini').textContent === 'L');
      const larg = (th) => th.getBoundingClientRect().width;
      const semaine = ths.find((th) => !th.classList.contains('weekend'));
      const weekend = ths.find((th) => th.classList.contains('weekend'));
      return {
        lundis: lundis.length,
        separes: lundis.filter((th) => parseFloat(getComputedStyle(th).borderLeftWidth) >= 2).length,
        largSemaine: larg(semaine), largWeekend: larg(weekend),
      };
    });
    expect(m.lundis).toBeGreaterThanOrEqual(4);
    expect(m.separes, `${vue} : chaque lundi porte le trait de semaine`).toBe(m.lundis);
    expect(m.largWeekend, `${vue} : le week-end est plus étroit`).toBeLessThan(m.largSemaine);
  }
  // Une case de week-end reste cliquable (grande exception).
  await page.locator('.navbtn[data-v="children"]').click();
  const caseWE = page.locator('td.daycell.weekend button.presbtn').first();
  await caseWE.click();
  await expect(caseWE).toHaveClass(/pres-p/);
});

/* Sur ordinateur, la grille des enfants n'a plus son propre cadre defilant : on
 * ne voyait qu'une partie des enfants (mesure : 518 px visibles sur 839 avec 12
 * enfants, ecran de 760 px). La page defile ; l'en-tete des jours reste colle
 * sous la barre du haut. */
test('enfants : sur ordinateur, tous les enfants sont visibles sans cadre défilant', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await loginAdmin(page);
  await page.evaluate(async () => { for (let i = 0; i < 9; i++) await STORE.addKid('Enfant' + i, 'Test', '', '', [1, 2, 4], ''); });
  for (const vue of ['children', 'benevoles']) {
    await page.locator(`.navbtn[data-v="${vue}"]`).click();
    await expect(page.locator('table.attend')).toBeVisible();
    const g = await page.evaluate(() => { const w = document.querySelector('.attend-wrap'); return { vu: w.clientHeight, total: w.scrollHeight }; });
    expect(g.vu, `${vue} : la grille ne défile plus dans un cadre`).toBe(g.total);
  }
  await page.locator('.navbtn[data-v="children"]').click();
  await page.mouse.wheel(0, 500);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(100);
  const pos = await page.evaluate(() => ({
    entete: Math.round(document.querySelector('table.attend thead tr:first-child th').getBoundingClientRect().top),
    barre: Math.round(document.querySelector('.topbar').getBoundingClientRect().bottom),
  }));
  expect(pos.entete, 'l’en-tête des jours reste collé sous la barre du haut').toBe(pos.barre);
});

/* Barre de defilement permanente : sa presence ne doit plus changer la largeur
 * utile d'un onglet a l'autre (decalage d'environ 21 px observe sous Windows). */
test('mise en page : la barre de défilement de la page est permanente', async ({ page }) => {
  await loginAdmin(page);
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflowY)).toBe('scroll');
});

/* Icones dessinees : plus d'emoji dans les onglets ni dans les boutons. */
test('icônes : onglets et boutons utilisent les icônes dessinées, plus d’emoji', async ({ page }) => {
  await loginAdmin(page);
  const r = await page.evaluate(() => {
    const emoji = /\p{Extended_Pictographic}/u;
    const onglets = [...document.querySelectorAll('.navbtn')];
    return {
      onglets: onglets.length,
      avecIcone: onglets.filter((b) => b.querySelector('.ic')).length,
      emojisOnglets: onglets.filter((b) => emoji.test(b.textContent)).length,
      enTete: [...document.querySelectorAll('.topbar button')].filter((b) => b.offsetParent && emoji.test(b.textContent)).length,
    };
  });
  expect(r.avecIcone).toBe(r.onglets);
  expect(r.emojisOnglets).toBe(0);
  expect(r.enTete).toBe(0);
  for (const v of ['sheet', 'children', 'benevoles', 'stats', 'employees']) {
    await page.locator(`.navbtn[data-v="${v}"]`).click();
    await expect(page.locator('#app > .card:not(.hidden)').first()).toBeVisible();
    const restes = await page.evaluate(() => [...document.querySelectorAll('#app button, .toolbar button')]
      .filter((b) => b.offsetParent && /\p{Extended_Pictographic}/u.test(b.textContent)).map((b) => b.textContent.trim()));
    expect(restes, `${v} : boutons avec emoji`).toEqual([]);
  }
});

/* Bouton « Aujourd'hui » : plus l'aspect gris d'un bouton en panne ; actif des
 * qu'on quitte le mois en cours, et il y ramene. */
test('barre du mois : « Aujourd’hui » est un bouton secondaire qui ramène au mois en cours', async ({ page }) => {
  await loginAdmin(page);
  const today = page.locator('#todayM');
  await expect(today).not.toHaveClass(/\bgray\b/);
  await expect(today).toHaveClass(/\bsecondaire\b/);
  const mois = page.locator('.toolbar strong').first();
  const courant = await mois.textContent();
  await expect(today).toBeDisabled();
  await expect(today).toHaveAttribute('title', /déjà sur le mois en cours/);
  await page.locator('#prevM').click();
  await expect(mois).not.toHaveText(courant);
  await expect(today).toBeEnabled();
  await today.click();
  await expect(mois).toHaveText(courant);
});

/* Icones en couleur sur fond clair, blanches sur un bouton plein. */
test('icônes : couleur propre sur les onglets inactifs, blanche sur l’onglet actif', async ({ page }) => {
  await loginAdmin(page);
  const c = await page.evaluate(() => {
    const coul = (el) => getComputedStyle(el).backgroundColor;
    const actif = document.querySelector('.navbtn.active');
    const inactif = document.querySelector('.navbtn:not(.active)');
    return {
      actifIc: coul(actif.querySelector('.ic')), actifTexte: getComputedStyle(actif).color,
      inactifIc: coul(inactif.querySelector('.ic')), inactifTexte: getComputedStyle(inactif).color,
    };
  });
  expect(c.actifIc).toBe(c.actifTexte);
  expect(c.inactifIc).not.toBe(c.inactifTexte);
});

/* Pas de saut vertical d'un onglet a l'autre : la barre du mois a partout la
 * meme hauteur et la carte commence au meme endroit. */
test('mise en page : la barre du mois a la même hauteur et position sur tous les onglets', async ({ page }) => {
  await page.setViewportSize({ width: 1536, height: 864 }); // ecran 1920 px a 125 %, le poste reel
  await loginAdmin(page);
  const mesures = {};
  for (const v of ['sheet', 'recap', 'children', 'benevoles', 'stats']) {
    await page.locator(`.navbtn[data-v="${v}"]`).click();
    await expect(page.locator('.toolbar').first()).toBeVisible();
    mesures[v] = await page.evaluate(() => {
      const barre = document.querySelector('.toolbar');
      const t = barre.getBoundingClientRect();
      const milieux = [...barre.children].filter((e) => e.offsetWidth).map((e) => { const r = e.getBoundingClientRect(); return r.top + r.height / 2; });
      return {
        uneLigne: Math.max(...milieux) - Math.min(...milieux) < 10,
        haut: Math.round(t.top), hauteur: Math.round(t.height), fleche: Math.round(document.querySelector('#prevM').getBoundingClientRect().top),
      };
    });
  }
  // Une barre trop chargee pour la largeur passe a la ligne : c'est voulu, et
  // cela depend des polices installees (en CI, celle d'Enfants deborde deja).
  // On compare les onglets dont la barre tient sur une ligne.
  const uneLigne = Object.entries(mesures).filter(([, m]) => m.uneLigne);
  expect(uneLigne.map(([v]) => v)).toEqual(expect.arrayContaining(['sheet', 'recap', 'stats']));
  const ref = mesures.sheet;
  for (const [v, m] of uneLigne) expect(m, v).toEqual(ref);
});

/* Dates de contrat : une employée engagée en cours d'année n'a rien à encoder
 * avant son premier jour. Les jours déjà pré-remplis avant sont supprimés. */
test('contrat : une date de début supprime les jours antérieurs et les grise', async ({ page }) => {
  await loginAdmin(page);
  await expect(page.locator('#sheetTable')).toBeVisible();   // septembre pré-rempli
  await page.locator('.navbtn[data-v="employees"]').click();
  const debut = page.locator('input.contrat[data-contrat="u-flora"][data-bord="debut"]');
  let message = '';
  page.once('dialog', (d) => { message = d.message(); d.accept(); });
  await debut.fill('2026-09-08');
  await debut.blur();
  await expect(page.locator('#toast')).toContainText('à partir du 8 septembre 2026');
  expect(message).toMatch(/5 jour\(s\) déjà écrit\(s\).*seront supprimés/);
  const avant = await page.evaluate(async () => (await STORE.entriesForEmployee('u-flora'))
    .filter((e) => e.entry_date < '2026-09-08').length);
  expect(avant).toBe(0);
  // L'autre employée n'est pas touchée.
  expect(await page.evaluate(async () => (await STORE.entriesForEmployee('u-sarah'))
    .filter((e) => e.entry_date < '2026-09-08').length)).toBe(5);

  await page.locator('.navbtn[data-v="sheet"]').click();
  const lignes = page.locator('#sheetTable tbody tr');
  await expect(lignes.nth(6)).toHaveClass(/hors-contrat/);          // 07/09
  await expect(lignes.nth(6)).toContainText('Hors contrat');
  await expect(lignes.nth(6).locator('select')).toHaveCount(0);
  await expect(lignes.nth(7)).not.toHaveClass(/hors-contrat/);      // 08/09
  await expect(lignes.nth(7).locator('[data-k="start_time"]')).toBeEnabled();
  // Données de démo : jours ouvrables du 1er au 10 septembre, à 4 h. Restent
  // les 8, 9 et 10.
  await expect(page.locator('#tPlanned')).toHaveText('12h00');

  // Août : mois entièrement hors contrat, pas de grille.
  await page.locator('#prevM').click();
  await expect(page.locator('#horsContratMsg')).toContainText('à partir du 8 septembre 2026');
  await expect(page.locator('#sheetTable')).toHaveCount(0);

  // Récapitulatif d'août : « Hors contrat » au lieu du statut.
  await page.locator('.navbtn[data-v="recap"]').click();
  await expect(page.locator('#app tbody tr', { hasText: 'Employée 1' })).toContainText('Hors contrat');
  await expect(page.locator('#app tbody tr', { hasText: 'Employée 2' })).not.toContainText('Hors contrat');
});

test('contrat : une date de fin grise les jours suivants sans archiver le compte', async ({ page }) => {
  await loginAdmin(page);
  await expect(page.locator('#sheetTable')).toBeVisible();
  await page.locator('.navbtn[data-v="employees"]').click();
  const fin = page.locator('input.contrat[data-contrat="u-flora"][data-bord="fin"]');
  page.once('dialog', (d) => d.accept());
  await fin.fill('2026-09-20');
  await fin.blur();
  await expect(page.locator('#toast')).toContainText("jusqu'au 20 septembre 2026");
  await expect(page.locator('#usersTable tr', { hasText: 'Employée 1' })).toContainText('Actif');
  await page.locator('.navbtn[data-v="sheet"]').click();
  const lignes = page.locator('#sheetTable tbody tr');
  await expect(lignes.nth(19)).not.toHaveClass(/hors-contrat/);     // 20/09
  await expect(lignes.nth(20)).toHaveClass(/hors-contrat/);         // 21/09
});

test('contrat : refuser la confirmation ne change rien ; fin avant début refusée', async ({ page }) => {
  await loginAdmin(page);
  await expect(page.locator('#sheetTable')).toBeVisible();
  await page.locator('.navbtn[data-v="employees"]').click();
  const debut = page.locator('input.contrat[data-contrat="u-flora"][data-bord="debut"]');
  page.once('dialog', (d) => d.dismiss());
  await debut.fill('2026-09-08');
  await debut.blur();
  await expect(debut).toHaveValue('');
  expect(await page.evaluate(async () => (await STORE.listProfiles()).find((p) => p.id === 'u-flora').contrat_debut || ''))
    .toBe('');
  // Chaque date s'enregistre en quittant son champ : le début d'abord…
  page.once('dialog', (d) => d.accept());
  await debut.fill('2026-10-01');
  await debut.blur();
  await expect(page.locator('#toast')).toContainText('à partir du 1er octobre 2026');
  // … puis une fin antérieure, refusée.
  const fin = page.locator('input.contrat[data-contrat="u-flora"][data-bord="fin"]');
  await fin.fill('2026-09-01');
  await fin.blur();
  await expect(page.locator('#toast')).toContainText('La fin du contrat précède son début');
});

test('contrat : la date de début se donne à la création du compte', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();
  await page.locator('#addBtn').click();
  await page.locator('#nName').fill('Nouvelle Recrue');
  await page.locator('#nEmail').fill('recrue@ecole.be');
  await page.locator('#nPwd').fill('secret123');
  await page.locator('#nDebut').fill('2026-11-19');
  await page.locator('#saveEmp').click();
  const ligne = page.locator('#usersTable tr', { hasText: 'Nouvelle Recrue' });
  await expect(ligne.locator('input.contrat[data-bord="debut"]')).toHaveValue('2026-11-19');
  await expect(ligne.locator('input.contrat[data-bord="fin"]')).toHaveValue('');
});

test('contrat : le pré-remplissage d’un nouveau mois commence au premier jour du contrat', async ({ page }) => {
  await loginAdmin(page);
  await page.locator('.navbtn[data-v="employees"]').click();
  const debut = page.locator('input.contrat[data-contrat="u-flora"][data-bord="debut"]');
  page.once('dialog', (d) => d.accept());
  await debut.fill('2026-10-19');
  await debut.blur();
  await expect(page.locator('#toast')).toContainText('19 octobre 2026');
  await page.locator('.navbtn[data-v="sheet"]').click();
  await page.locator('#nextM').click();
  await expect(page.locator('.toolbar strong')).toContainText('octobre 2026');
  // 10 jours ouvrables du 19 au 30 octobre, à 4 h ; rien d'écrit avant.
  await expect(page.locator('#tPlanned')).toHaveText('40h00');
  expect(await page.evaluate(async () => (await STORE.entriesForEmployee('u-flora'))
    .filter((e) => e.entry_date >= '2026-10-01' && e.entry_date < '2026-10-19').length)).toBe(0);
});

/* Un homme a été engagé : l'interface dit « employé(e) », plus « employée ».
 * (Les comptes de démonstration s'appellent encore « Employée 1 » et « 2 » :
 * ce sont des noms, retirés du texte avant la vérification.) */
test('vocabulaire : l’interface écrit « employé(e) », jamais « employée »', async ({ page }) => {
  await loginAdmin(page);
  for (const v of ['sheet', 'recap', 'children', 'benevoles', 'stats', 'employees']) {
    await page.locator(`.navbtn[data-v="${v}"]`).click();
    await expect(page.locator('#app > .card:not(.hidden)').first()).toBeVisible();
    const restes = await page.evaluate(() => {
      const texte = [document.body.innerText,
        ...[...document.querySelectorAll('[title]')].map((e) => e.title),
        ...[...document.querySelectorAll('option')].map((o) => o.textContent)].join('\n');
      return (texte.replace(/Employée [12]/g, '').match(/[^\n]{0,30}employées?[^\n]{0,30}/gi) || []);
    });
    expect(restes, v).toEqual([]);
  }
});

/* Cas réel : « Récup. » posé pendant le congé d'automne, sur des jours SANS
 * horaire prévu. La journée valait 0 h prévue, 0 h prestée : rien n'était
 * retiré du solde, et le corriger en « Maladie » ne changeait rien non plus.
 * La feuille le signale désormais. */
test('feuille : un motif posé un jour sans horaire prévu est signalé', async ({ page }) => {
  await loginAdmin(page);
  await expect(page.locator('#sheetTable')).toBeVisible();
  const banniere = page.locator('#sansPrevuBanner');
  await expect(banniere).toBeHidden();

  // Jour AVEC horaire prévu : rien à signaler.
  await page.locator('select[data-k="jour_type"][data-date="2026-09-03"]').selectOption('recup');
  await expect(page.locator('#tDelta')).not.toHaveText('+0h15');
  await expect(banniere).toBeHidden();

  // Jour SANS horaire prévu (14 septembre, jamais pré-rempli dans la démo).
  const sel = page.locator('select[data-k="jour_type"][data-date="2026-09-14"]');
  await sel.selectOption('recup');
  await expect(page.locator('#toast')).toContainText('aucun horaire prévu ce jour-là');
  await expect(sel).toHaveClass(/\berr\b/);
  await expect(banniere).toBeVisible();
  await expect(banniere).toContainText('1 jour(s) marqué(s)');

  // L'horaire prévu inscrit : l'avertissement disparaît.
  const ligne = page.locator('#sheetTable tbody tr', { has: sel });
  await pickTime(ligne.locator('[data-k="planned_start"]'), '14:00');
  await pickTime(ligne.locator('[data-k="planned_end"]'), '18:00');
  await expect(sel).not.toHaveClass(/\berr\b/);
  await expect(banniere).toBeHidden();

  // Après rechargement, le signal est recalculé à l'identique.
  await page.locator('select[data-k="jour_type"][data-date="2026-09-15"]').selectOption('maladie');
  await page.reload();
  await expect(page.locator('#sansPrevuBanner')).toContainText('1 jour(s) marqué(s)');
  await expect(page.locator('select[data-k="jour_type"][data-date="2026-09-15"]')).toHaveClass(/\berr\b/);
});

test('enfants : la fiche montre d’un coup les absences de toute l’année scolaire', async ({ page }) => {
  await loginAdmin(page);
  // Deux absences encodées dans deux mois différents (septembre et novembre 2026),
  // et une en août 2027 qui appartient à l'année suivante : elle ne doit pas figurer.
  await page.evaluate(async () => {
    const k = (await STORE.listKids())[0];
    await STORE.setKidAttendances([
      { kid_id: k.id, entry_date: '2026-09-08', status: 'absent' },
      { kid_id: k.id, entry_date: '2026-11-17', status: 'unjustified' },
      { kid_id: k.id, entry_date: '2027-08-03', status: 'absent' },
    ]);
  });
  await page.locator('.navbtn[data-v="children"]').click();
  await page.locator('[data-fiche]').first().click();
  const fiche = page.locator('#ficheEnfant');
  await expect(fiche).toContainText('2026-2027');
  await expect(fiche.locator('.abs-tag', { hasText: '08/09' })).toHaveCount(1);
  await expect(fiche.locator('.abs-tag.nj', { hasText: '17/11' })).toHaveCount(1);
  await expect(fiche.locator('.abs-tag', { hasText: '/08' })).toHaveCount(0);
  // Douze mois, d'août à juillet.
  await expect(fiche.locator('tbody tr')).toHaveCount(12);
  await expect(fiche.locator('tbody tr').first()).toContainText(/août 2026/i);
  await expect(fiche.locator('tbody tr').last()).toContainText(/juillet 2027/i);
});

/* Le motif d'écart est tapé par l'employé(e), puis relu par l'administration.
 * Deux sorties le reprenaient sans le neutraliser. */
test('sécurité : un motif piégé ne s’exécute pas dans l’impression de secours', async ({ page }) => {
  await loginAdmin(page);
  const row = await firstWorkedRow(page);
  const piege = '<img src=x onerror="window.top.__pirate=1">';
  await row.locator('[data-k="justification"]').fill(piege);
  await row.locator('[data-k="justification"]').press('Tab');
  // jsPDF indisponible : l'application bascule sur l'impression de secours.
  await page.route(/js\/vendor\/jspdf/, (r) => r.abort());
  await page.locator('#pdfBtn').click();
  const cadre = page.frameLocator('iframe[aria-hidden="true"]').last();
  await expect(cadre.locator('h2')).toContainText('Prestations');
  await expect(cadre.locator('td', { hasText: piege })).toHaveCount(1);   // affiché en texte
  await expect(cadre.locator('img[src="x"]')).toHaveCount(0);            // jamais interprété
  expect(await page.evaluate(() => window.__pirate)).toBeUndefined();
});

test('sécurité : le CSV neutralise une formule tapée dans le motif', async ({ page }) => {
  await loginAdmin(page);
  const row = await firstWorkedRow(page);
  await row.locator('[data-k="justification"]').fill('=HYPERLINK("http://exemple.test","clic")');
  await row.locator('[data-k="justification"]').press('Tab');
  await page.locator('.navbtn[data-v="employees"]').click();
  const dl = page.waitForEvent('download');
  await page.locator('#expCsvPresta').click();
  let csv = ''; for await (const c of await (await dl).createReadStream()) csv += c;
  expect(csv).toContain(`"'=HYPERLINK(""http://exemple.test"",""clic"")"`);
  expect(csv).not.toMatch(/;"?=HYPERLINK/);
});
