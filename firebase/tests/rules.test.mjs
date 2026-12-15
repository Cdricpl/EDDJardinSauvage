// Tests des règles Firestore (firebase/firestore.rules) dans l'émulateur local.
// Chaque ligne : une action, et ce que les règles DOIVENT répondre.
// Lancement : cd firebase/tests && npm install && npm test   (Java 21+ requis)
import { initializeTestEnvironment, assertSucceeds, assertFails } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, getDocs, collection, deleteDoc } from 'firebase/firestore';
import fs from 'node:fs';

const rulesPath = new URL('../firestore.rules', import.meta.url);
const env = await initializeTestEnvironment({
  projectId: 'demo-edd',
  firestore: { rules: fs.readFileSync(rulesPath, 'utf8'), host: '127.0.0.1', port: 8080 },
});

// Données de départ (règles désactivées)
await env.withSecurityRulesDisabled(async (ctx) => {
  const db = ctx.firestore();
  await setDoc(doc(db, 'profiles/admin'), { role: 'admin', active: true, full_name: 'Admin', email: 'a@x.be' });
  await setDoc(doc(db, 'profiles/empA'), { role: 'employee', active: true, full_name: 'A', email: 'a2@x.be' });
  await setDoc(doc(db, 'profiles/empB'), { role: 'employee', active: true, full_name: 'B', email: 'b@x.be' });
  await setDoc(doc(db, 'profiles/archived'), { role: 'employee', active: false, full_name: 'Old', email: 'o@x.be' });
  await setDoc(doc(db, 'kids/k1'), { first_name: 'Enfant', last_name: 'REEL', birthdate: '2016-01-01', school: 'ARAHF', active: true });
  await setDoc(doc(db, 'kid_attendance/k1_2026-09-01'), { kid_id: 'k1', entry_date: '2026-09-01', status: 'present' });
  await setDoc(doc(db, 'day_entries/empB_2026-09-01'), { employee_id: 'empB', entry_date: '2026-09-01', planned_minutes: 240, worked_minutes: 240 });
  await setDoc(doc(db, 'day_entries/empA_2026-09-02'), { employee_id: 'empA', entry_date: '2026-09-02', planned_start: '14:00', planned_end: '18:00', planned_minutes: 240 });
});

const res = [];
async function check(label, p, expectOk) {
  let ok;
  try { await p; ok = true; } catch (e) { ok = false; }
  res.push({ label, autorise: ok, attendu: expectOk ? 'autorisé' : 'refusé', conforme: ok === expectOk });
}

// 1. Inconnu qui vient de créer un compte (inscription ouverte) : aucun profil.
const stranger = env.authenticatedContext('stranger').firestore();
await check('inconnu : lit la liste des enfants (avant profil)', getDocs(collection(stranger, 'kids')), false);
await check('inconnu : s\'auto-crée un profil employée ACTIVE', setDoc(doc(stranger, 'profiles/stranger'), { role: 'employee', active: true, full_name: 'X', email: 'x@x' }), false);
await check('inconnu : lit la liste des enfants (après profil)', getDocs(collection(stranger, 'kids')), false);
await check('inconnu : lit les présences des enfants', getDocs(collection(stranger, 'kid_attendance')), false);
await check('inconnu : lit les profils (emails du personnel)', getDocs(collection(stranger, 'profiles')), false);
await check('inconnu : crée un enfant avec un id piégé', setDoc(doc(stranger, 'kids/x" onmouseover="alert(1)'), { first_name: '<img src=x onerror=alert(1)>', active: true }), false);
await check('inconnu : efface une présence', deleteDoc(doc(stranger, 'kid_attendance/k1_2026-09-01')), false);

// 2. Employée A écrase la prestation de l'employée B.
const a = env.authenticatedContext('empA').firestore();
await check('employée A : lit la prestation de B', getDoc(doc(a, 'day_entries/empB_2026-09-01')), false);
await check('employée A : ÉCRASE la prestation de B (employee_id changé)', setDoc(doc(a, 'day_entries/empB_2026-09-01'), { employee_id: 'empA', entry_date: '2026-09-01', worked_minutes: 0 }), false);
await check('employée A : modifie son horaire PRÉVU (fixé par l\'admin)', setDoc(doc(a, 'day_entries/empA_2026-09-02'), { employee_id: 'empA', entry_date: '2026-09-02', planned_start: '14:00', planned_end: '15:00', planned_minutes: 60 }, { merge: true }), false);
await check('employée A : encode son heure réelle (cas normal)', setDoc(doc(a, 'day_entries/empA_2026-09-02'), { employee_id: 'empA', entry_date: '2026-09-02', start_time: '14:00', end_time: '18:30', worked_minutes: 270, worked_touched: true }, { merge: true }), true);
await check('employée A : encode une présence (cas normal)', setDoc(doc(a, 'kid_attendance/k1_2026-09-03'), { kid_id: 'k1', entry_date: '2026-09-03', status: 'present' }), true);
await check('employée A : lit les enfants (cas normal)', getDocs(collection(a, 'kids')), true);

// 3. Employée archivée.
const old = env.authenticatedContext('archived').firestore();
await check('employée archivée : lit la liste des enfants', getDocs(collection(old, 'kids')), false);
await check('employée archivée : lit son propre profil (cas normal)', getDoc(doc(old, 'profiles/archived')), true);

// 4. Admin : cas normaux.
const ad = env.authenticatedContext('admin').firestore();
await check('admin : lit tout (cas normal)', getDocs(collection(ad, 'day_entries')), true);
await check('admin : crée un profil employée (cas normal)', setDoc(doc(ad, 'profiles/nouvelle'), { role: 'employee', active: true, full_name: 'N', email: 'n@x' }), true);

// 5. Profil auto-créé inactif (comportement corrigé attendu) : autorisé, puis aucun accès.
const s2 = env.authenticatedContext('stranger2').firestore();
await check('nouveau compte : s\'auto-crée un profil INACTIF (en attente)', setDoc(doc(s2, 'profiles/stranger2'), { role: 'employee', active: false, full_name: 'Y', email: 'y@x' }), true);
await check('nouveau compte inactif : lit les enfants', getDocs(collection(s2, 'kids')), false);

// 6. Cas normaux supplementaires (ne doivent pas etre casses).
await check('employée A : crée un jour sans horaire prévu (cas normal)', setDoc(doc(a, 'day_entries/empA_2026-09-07'), { employee_id: 'empA', entry_date: '2026-09-07', start_time: '14:00', end_time: '17:00', worked_minutes: 180, worked_touched: true }, { merge: true }), true);
await check('employée A : crée un jour AVEC horaire prévu', setDoc(doc(a, 'day_entries/empA_2026-09-08'), { employee_id: 'empA', entry_date: '2026-09-08', planned_minutes: 999 }), false);
await check('employée A : écrit une prestation sous un id incohérent', setDoc(doc(a, 'day_entries/zzz'), { employee_id: 'empA', entry_date: '2026-09-09' }), false);
await check('employée A : efface une présence (3e état, cas normal)', deleteDoc(doc(a, 'kid_attendance/k1_2026-09-03')), true);
await check('employée A : présence avec statut inventé', setDoc(doc(a, 'kid_attendance/k1_2026-09-04'), { kid_id: 'k1', entry_date: '2026-09-04', status: '<b>x</b>' }), false);
await check('employée A : crée une fiche enfant', setDoc(doc(a, 'kids/k9'), { first_name: 'X', active: true }), false);
await check('employée A : lit les profils (récap, cas normal)', getDocs(collection(a, 'profiles')), true);
await check('employée A : marque un mois pré-encodé (cas normal)', setDoc(doc(a, 'kid_prefill/k1_2026-09'), { kid_id: 'k1', month: '2026-09' }), true);
await check('admin : crée/modifie une fiche enfant (cas normal)', setDoc(doc(ad, 'kids/k2'), { first_name: 'Y', active: true }), true);
await check('admin : écrit l\'horaire prévu de A (cas normal)', setDoc(doc(ad, 'day_entries/empA_2026-09-10'), { employee_id: 'empA', entry_date: '2026-09-10', planned_start: '14:00', planned_end: '18:00', planned_minutes: 240 }), true);
await check('admin : réactive un compte en attente (cas normal)', setDoc(doc(ad, 'profiles/stranger2'), { active: true }, { merge: true }), true);
await check('inconnu : s\'auto-active après coup', setDoc(doc(stranger, 'profiles/stranger'), { active: true }, { merge: true }), false);
console.table(res);
const ko = res.filter((r) => !r.conforme).length;
console.log(ko ? `${ko} NON CONFORME(S)` : 'TOUT CONFORME');
await env.cleanup();
process.exit(ko ? 1 : 0);
