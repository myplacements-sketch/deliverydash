const express = require('express');
const path = require('path');
const { createClient } = require('@libsql/client');

const app = express();
app.use(express.json({ limit: '4mb' }));

function configuredPins() {
  const out = new Map();
  const raw = String(process.env.APP_PINS || '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const key = String(k).trim();
          const val = String(v).trim();
          if (/^\d{4}$/.test(key)) out.set(key, val || 'Staff');
          else if (/^\d{4}$/.test(val)) out.set(val, key || 'Staff');
        }
      }
    } catch (_) {
      const parts = raw.split(/[;,\s]+/).map(s => s.trim()).filter(Boolean);
      for (const part of parts) {
        const m = part.match(/^([^:=]+)[:=](\d{4})$/);
        if (m) out.set(m[2], m[1].trim());
      }
    }
  }
  for (const [envName, name] of [['CARMEN_PIN','Carmen'],['MOSIE_PIN','Mosie'],['DRIVERS_PIN','Drivers']]) {
    const pin = String(process.env[envName] || '').trim();
    if (/^\d{4}$/.test(pin)) out.set(pin, name);
  }
  return out;
}

function getIdentity(pin) {
  const pins = configuredPins();
  if (!pins.size) return { configError: 'No app PINs are configured on Render.' };
  const name = pins.get(String(pin || '').trim());
  return name ? { name, role: name === 'Carmen' ? 'Owner' : name === 'Drivers' ? 'Driver' : 'Staff' } : null;
}

function dbClient() {
  const url = process.env.TURSO_DATABASE_URL || process.env.TURSO_URL;
  const authToken = process.env.TURSO_AUTH_TOKEN || process.env.TURSO_TOKEN;
  if (!url) throw new Error('Missing TURSO_DATABASE_URL (or TURSO_URL)');
  if (!authToken) throw new Error('Missing TURSO_AUTH_TOKEN (or TURSO_TOKEN)');
  return createClient({ url, authToken });
}

function scalar(v) {
  if (typeof v === 'bigint') return Number(v);
  if (v instanceof Uint8Array) return Buffer.from(v).toString('base64');
  return v;
}

function rowToObject(row, columns) {
  const obj = {};
  columns.forEach((c, i) => { obj[c] = scalar(row[i]); });
  return obj;
}

async function ensureSchema(client) {
  await client.execute(`CREATE TABLE IF NOT EXISTS bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    external_id TEXT NOT NULL,
    business TEXT NOT NULL DEFAULT 'jj',
    customer_name TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    address TEXT DEFAULT '',
    booking_date TEXT DEFAULT '',
    collection_date TEXT DEFAULT '',
    status TEXT DEFAULT 'confirmed',
    product_name TEXT DEFAULT '',
    extras TEXT DEFAULT '',
    notes TEXT DEFAULT '',
    setup_notes TEXT DEFAULT '',
    balloon_colors TEXT DEFAULT '',
    delivery_time TEXT DEFAULT '',
    collection_time TEXT DEFAULT '',
    delivered INTEGER NOT NULL DEFAULT 0,
    collected INTEGER NOT NULL DEFAULT 0,
    hub_notes TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(business, external_id)
  )`);

  await client.execute(`CREATE TABLE IF NOT EXISTS stock (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_name TEXT NOT NULL,
    category TEXT DEFAULT '',
    item_type TEXT DEFAULT 'equipment',
    quantity INTEGER NOT NULL DEFAULT 0,
    available_quantity INTEGER NOT NULL DEFAULT 0,
    motor_quantity INTEGER NOT NULL DEFAULT 0,
    notes TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);

  const cols = (await client.execute('PRAGMA table_info(bookings)')).rows.map(r=>String(r[1]));
  for(const [name,def] of Object.entries({delivery_order:"TEXT DEFAULT ''",collection_order:"TEXT DEFAULT ''",confirm_sent:'INTEGER DEFAULT 0',pack_checks:"TEXT DEFAULT '{}'"})) { if(!cols.includes(name)) { try {await client.execute('ALTER TABLE bookings ADD COLUMN '+name+' '+def);} catch(e){if(!/duplicate column/i.test(e.message))throw e;} } }
  await client.execute('CREATE INDEX IF NOT EXISTS idx_bookings_date ON bookings(booking_date)');
  await client.execute('CREATE INDEX IF NOT EXISTS idx_bookings_business ON bookings(business)');
}

async function listTables(client) {
  const rs = await client.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  return rs.rows.map(r => String(r[0]));
}

async function readBookingTable(client) {
  const rs = await client.execute('SELECT * FROM bookings ORDER BY booking_date DESC, id DESC LIMIT 3000');
  const columns = rs.columns.map(String);
  return {
    allTableNames: await listTables(client),
    tables: [{ name: 'bookings', columns, rows: rs.rows.map(r => rowToObject(r, columns)) }]
  };
}

function text(v) { return v === undefined || v === null ? '' : String(v); }
function boolInt(v) { return v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true' ? 1 : 0; }

function bookingParams(source, b, index) {
  const externalId = text(b.id ?? b.external_id ?? b._id ?? index);
  const extras = Array.isArray(b.extras) ? b.extras.join('|') : text(b.extras);
  return {
    external_id: externalId,
    business: text(source || b._source || b.business || 'jj'),
    customer_name: text(b.name ?? b.customer_name),
    phone: text(b.phone),
    address: text(b.addr ?? b.address),
    booking_date: text(b.date ?? b.booking_date),
    collection_date: text(b.edate ?? b.collection_date ?? b.date),
    status: text(b.status || 'confirmed'),
    product_name: text(b.castleNameRaw ?? b.product_name ?? b.product ?? b.item),
    extras,
    notes: text(b.notes),
    setup_notes: text(b.setup ?? b.setup_notes),
    balloon_colors: text(b.balloonColors ?? b.balloon_colors),
    delivery_time: text(b._delivTime ?? b.delivery_time),
    collection_time: text(b._collectTime ?? b.collection_time),
    delivered: boolInt(b._delivered ?? b.delivered),
    collected: boolInt(b._collected ?? b.collected),
    hub_notes: text(b._hubNotes ?? b.hub_notes)
  };
}

async function upsertBookings(client, source, bookings) {
  let saved = 0;
  for (let i = 0; i < bookings.length; i++) {
    const p = bookingParams(source, bookings[i], i);
    await client.execute({
      sql: `INSERT INTO bookings (
        external_id,business,customer_name,phone,address,booking_date,collection_date,status,
        product_name,extras,notes,setup_notes,balloon_colors,delivery_time,collection_time,
        delivered,collected,hub_notes,updated_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(business, external_id) DO UPDATE SET
        customer_name=excluded.customer_name,
        phone=excluded.phone,
        address=excluded.address,
        booking_date=excluded.booking_date,
        collection_date=excluded.collection_date,
        status=excluded.status,
        product_name=excluded.product_name,
        extras=excluded.extras,
        notes=excluded.notes,
        setup_notes=excluded.setup_notes,
        balloon_colors=excluded.balloon_colors,
        delivery_time=excluded.delivery_time,
        collection_time=excluded.collection_time,
        delivered=excluded.delivered,
        collected=excluded.collected,
        hub_notes=excluded.hub_notes,
        updated_at=CURRENT_TIMESTAMP`,
      args: [
        p.external_id,p.business,p.customer_name,p.phone,p.address,p.booking_date,p.collection_date,p.status,
        p.product_name,p.extras,p.notes,p.setup_notes,p.balloon_colors,p.delivery_time,p.collection_time,
        p.delivered,p.collected,p.hub_notes
      ]
    });
    saved++;
  }
  return saved;
}

const editableFieldMap = {
  _delivTime: 'delivery_time',
  _collectTime: 'collection_time',
  _delivered: 'delivered',
  _collected: 'collected',
  _hubNotes: 'hub_notes',
  status: 'status', _delivOrder:'delivery_order', _collectOrder:'collection_order', _confirmSent:'confirm_sent', _packChecks:'pack_checks'
};

async function updateBookingFieldInDb(client, source, externalId, field, value) {
  const col = editableFieldMap[field];
  if (!col) throw new Error('This booking field is not allowed to sync.');
  const val = field === '_packChecks' ? JSON.stringify(value || {}) : field === '_confirmSent' ? boolInt(value) : (field === '_delivered' || field === '_collected') ? boolInt(value) : text(value);
  const rs = await client.execute({
    sql: `UPDATE bookings SET "${col}" = ?, updated_at = CURRENT_TIMESTAMP WHERE business = ? AND external_id = ?`,
    args: [val, text(source), text(externalId)]
  });
  return Number(rs.rowsAffected || 0);
}

async function healthPayload() {
  const client = dbClient();
  await client.execute('SELECT 1 AS ok');
  await ensureSchema(client);
  const names = await listTables(client);
  const countRs = await client.execute('SELECT COUNT(*) AS n FROM bookings');
  const bookingCount = Number(countRs.rows[0]?.[0] || 0);
  return { ok: true, database: true, tables: names, bookingCount, pinsConfigured: configuredPins().size, schemaReady: true };
}

app.get('/api/health', async (req, res) => {
  try {
    res.json(await healthPayload());
  } catch (err) {
    console.error('Health error:', err);
    res.status(500).json({ ok: false, error: err.message || 'Server error', type: err.name || 'Error' });
  }
});

app.all('/api', async (req, res) => {
  const action = String(req.query.action || 'health');
  try {
    if (action === 'health') return res.json(await healthPayload());

    const pin = req.get('X-App-Pin') || (req.body && req.body.pin) || '';
    const identity = getIdentity(pin);
    if (identity && identity.configError) return res.status(500).json({ ok: false, error: identity.configError });
    if (!identity) return res.status(401).json({ ok: false, error: 'Incorrect PIN' });

    const client = dbClient();
    await ensureSchema(client);

    if (action === 'login') {
      await client.execute('SELECT 1');
      return res.json({ ok: true, user: identity });
    }

    if (action === 'bookings') {
      const data = await readBookingTable(client);
      return res.json({ ok: true, user: identity, ...data, fetchedAt: new Date().toISOString() });
    }

    if (action === 'save-bookings') {
      if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST required' });
      const source = text(req.body?.source || 'jj');
      const bookings = Array.isArray(req.body?.bookings) ? req.body.bookings : [];
      if (!['jj','jab','bbb'].includes(source)) return res.status(400).json({ ok: false, error: 'Invalid business source' });
      if (bookings.length > 3000) return res.status(413).json({ ok: false, error: 'Too many bookings in one sync' });
      const saved = await upsertBookings(client, source, bookings);
      return res.json({ ok: true, saved, source });
    }

    if (action === 'update-booking') {
      if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST required' });
      const { source, externalId, field, value } = req.body || {};
      if (!['jj','jab','bbb'].includes(text(source))) return res.status(400).json({ ok: false, error: 'Invalid business source' });
      const changed = await updateBookingFieldInDb(client, source, externalId, field, value);
      return res.json({ ok: true, changed });
    }

    if(action==='delete-booking'){if(req.method!=='POST')return res.sendStatus(405);if(!['Carmen','Mosie'].includes(identity.name))return res.sendStatus(403);await client.execute({sql:'DELETE FROM bookings WHERE business=? AND external_id=?',args:[text(req.body.source),text(req.body.externalId)]});return res.json({ok:true});}
    if (action === 'clear-bookings') {
      if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST required' });
      if (!['Carmen','Mosie'].includes(identity.name)) return res.status(403).json({ ok: false, error: 'Only Carmen or Mosie can clear all Turso bookings.' });
      const beforeRs = await client.execute('SELECT COUNT(*) AS n FROM bookings');
      const deleted = Number(beforeRs.rows[0]?.[0] || 0);
      await client.execute('DELETE FROM bookings');
      // Reset AUTOINCREMENT only when SQLite has created the sequence table.
      try { await client.execute("DELETE FROM sqlite_sequence WHERE name='bookings'"); } catch (_) {}
      return res.json({ ok: true, deleted });
    }

    return res.status(404).json({ ok: false, error: 'Unknown action' });
  } catch (err) {
    console.error('Delivery Dash API error:', err);
    return res.status(500).json({ ok: false, error: err.message || 'Server error', type: err.name || 'Error' });
  }
});

app.use(express.static(__dirname, { index: 'index.html' }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const PORT = Number(process.env.PORT || 10000);
app.listen(PORT, '0.0.0.0', async () => {
  console.log(`Delivery Dash running on port ${PORT}`);
  try {
    const client = dbClient();
    await ensureSchema(client);
    console.log('Turso schema ready: bookings + stock tables checked/created.');
  } catch (err) {
    console.error('Startup database/schema check failed:', err.message || err);
  }
});
