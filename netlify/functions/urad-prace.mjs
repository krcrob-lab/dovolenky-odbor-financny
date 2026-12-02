import { getStore } from '@netlify/blobs';

// Zdieľané úložisko dovoleniek – Odbor finančný
//  data                 … aktuálny stav { people, state, updated }
//  backup/<čas>         … záloha po každej zmene (drží sa posledných MAX_BACKUPS)
//  daily/<RRRR-MM-DD>   … denná záloha (posledný stav dňa, drží sa natrvalo)
//
//  GET  ?health=1            … test funkcie
//  GET                       … aktuálne dáta
//  GET  ?list=1              … zoznam záloh
//  GET  ?backup=<kľúč>       … obsah jednej zálohy
//  POST { ops:[...] }        … zmeny (zlúčia sa so serverovým stavom)
//  POST { restore:<kľúč>, key:<RESTORE_KEY> } … obnova zo zálohy

const MAX_BACKUPS = 300;
const EMPTY = { people: [], state: {}, updated: null };

// dnešný dátum v slovenskom čase (RRRR-MM-DD)
function todaySK() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Bratislava' }).format(new Date());
}

// Heslo správcu pre pridanie / vymazanie zamestnanca.
// Dá sa zmeniť v Netlify cez premennú prostredia ADMIN_KEY (inak platí predvolené).
const ADMIN_KEY = () => process.env.ADMIN_KEY || 'Epikuros';

// Povolené typy neprítomnosti (D = Dovolenka, NV = Náhradné voľno, L = Lekár, LS = Lekár – sprievod,
// PN, OCR = OČR, PV = Platené voľno, SC = Služobná cesta)
const ABS_CODES = ['D', 'NV', 'L', 'LS', 'PN', 'OCR', 'PV', 'SC'];

function cleanPerson(p) {
  return {
    id: String(p.id || '').slice(0, 40),
    dept: String(p.dept || '').slice(0, 20),
    name: String(p.name || '').slice(0, 60),
    role: String(p.role || '').slice(0, 60),
    g: p.g === 'f' ? 'f' : 'm',
    c: Array.isArray(p.c) ? p.c.slice(0, 2).map(x => String(x).slice(0, 9)) : ['#3FC2B8', '#0C6B6B'],
    ...(p.until ? { until: String(p.until).slice(0, 10) } : {})
  };
}

// Vráti počet zamietnutých operácií
function applyOps(data, ops) {
  let rejected = 0;
  const today = todaySK();
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    if (op.t === 'cell' && typeof op.k === 'string' && op.k.length < 80) {
      const ds = op.k.split('|')[1] || '';
      if (ds < today) { rejected++; continue; }          // minulé dni sa nedajú meniť
      if (!op.v) delete data.state[op.k];
      else if (op.v === true) data.state[op.k] = 'D';                 // staršia verzia stránky = Dovolenka
      else if (ABS_CODES.includes(op.v)) data.state[op.k] = op.v;
      else rejected++;
    } else if (op.t === 'seed' && Array.isArray(op.people)) {
      // prvé naplnenie – len ak je zoznam na serveri prázdny
      if (!data.people.length) data.people = op.people.slice(0, 500).map(cleanPerson).filter(p => p.id);
    } else if (op.t === 'roster' && Array.isArray(op.people) && typeof op.v === 'number') {
      // jednorazové prevzatie novej verzie predvoleného zoznamu zamestnancov
      if ((data.rosterV || 0) < op.v) { data.people = op.people.slice(0, 500).map(cleanPerson).filter(p => p.id); data.rosterV = op.v; }
    } else if (op.t === 'upsert' && op.person && op.person.id) {
      const p = cleanPerson(op.person);
      const i = data.people.findIndex(x => x.id === p.id);
      if (i >= 0) data.people[i] = p;                         // úprava existujúceho – bez hesla
      else if (op.key === ADMIN_KEY()) data.people.push(p);   // pridanie – len s heslom
      else rejected++;
    } else if (op.t === 'remove' && typeof op.id === 'string') {
      if (op.key === ADMIN_KEY()) data.people = data.people.filter(x => x.id !== op.id);  // záznamy dovoleniek ostávajú
      else rejected++;
    } else {
      rejected++;
    }
  }
  return rejected;
}

async function writeWithBackup(store, data) {
  const now = new Date();
  data.updated = now.toISOString();
  await store.setJSON('data', data);
  await store.setJSON('backup/' + data.updated, data);
  await store.setJSON('daily/' + data.updated.slice(0, 10), data);
  // prečistenie starých záloh po zmenách
  try {
    const { blobs } = await store.list({ prefix: 'backup/' });
    if (blobs.length > MAX_BACKUPS) {
      const old = blobs.map(b => b.key).sort().slice(0, blobs.length - MAX_BACKUPS);
      await Promise.all(old.map(k => store.delete(k)));
    }
  } catch (e) { /* prečistenie nie je kritické */ }
}

export default async (req) => {
  const url = new URL(req.url);
  if (url.searchParams.get('health') === '1') return Response.json({ ok: true, msg: 'Funkcia beží.' });

  let store;
  try {
    store = getStore({ name: 'urad-prace-dovolenky', consistency: 'strong' });
  } catch (e) {
    return Response.json({ error: 'Blobs nie je nakonfigurované', detail: String(e) }, { status: 500 });
  }

  try {
    if (req.method === 'GET') {
      if (url.searchParams.get('list') === '1') {
        const [b, d] = await Promise.all([store.list({ prefix: 'backup/' }), store.list({ prefix: 'daily/' })]);
        return Response.json({
          backups: b.blobs.map(x => x.key).sort().reverse(),
          daily: d.blobs.map(x => x.key).sort().reverse()
        });
      }
      const bk = url.searchParams.get('backup');
      if (bk) {
        if (!/^(backup|daily)\//.test(bk)) return new Response('Neplatný kľúč', { status: 400 });
        const b = await store.get(bk, { type: 'json' });
        return b ? Response.json(b) : new Response('Záloha neexistuje', { status: 404 });
      }
      const data = await store.get('data', { type: 'json' });
      return Response.json(data || EMPTY, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (req.method === 'POST') {
      const body = await req.json();

      if (body && body.restore) {
        const need = process.env.RESTORE_KEY;
        if (need && body.key !== need) return Response.json({ error: 'Nesprávny kľúč na obnovu' }, { status: 403 });
        if (!/^(backup|daily)\//.test(body.restore)) return new Response('Neplatný kľúč', { status: 400 });
        const b = await store.get(body.restore, { type: 'json' });
        if (!b) return Response.json({ error: 'Záloha neexistuje' }, { status: 404 });
        const data = { people: b.people || [], state: b.state || {}, rosterV: b.rosterV || 0 };
        await writeWithBackup(store, data);
        return Response.json({ ok: true, data });
      }

      const ops = Array.isArray(body && body.ops) ? body.ops.slice(0, 2000) : [];
      const cur = (await store.get('data', { type: 'json' })) || { people: [], state: {} };
      const data = { people: cur.people || [], state: cur.state || {}, rosterV: cur.rosterV || 0 };
      const rejected = applyOps(data, ops);
      await writeWithBackup(store, data);
      return Response.json({ ok: true, rejected, data });
    }

    return new Response('Nepovolená metóda', { status: 405 });
  } catch (e) {
    return Response.json({ error: 'Chyba pri práci s úložiskom', detail: String(e) }, { status: 500 });
  }
};
