const express = require('express');
const path = require('path');
const { createClient } = require('@libsql/client');

const app = express();
app.use(express.json({ limit: '1mb' }));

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

async function listBookingTables(client) {
  const rs = await client.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const names = rs.rows.map(r => String(r[0]));
  const likely = names.filter(n => /(booking|reservation|hire|event|order)/i.test(n));
  return { names, selected: likely.length ? likely : names };
}

async function readTables(client) {
  const { names, selected } = await listBookingTables(client);
  const tables = [];
  for (const table of selected.slice(0, 12)) {
    const safe = table.replace(/"/g, '""');
    try {
      const rs = await client.execute(`SELECT * FROM "${safe}" ORDER BY rowid DESC LIMIT 1000`);
      const columns = rs.columns.map(String);
      tables.push({ name: table, columns, rows: rs.rows.map(r => rowToObject(r, columns)) });
    } catch (e) {
      try {
        const rs = await client.execute(`SELECT * FROM "${safe}" LIMIT 1000`);
        const columns = rs.columns.map(String);
        tables.push({ name: table, columns, rows: rs.rows.map(r => rowToObject(r, columns)) });
      } catch (e2) {
        tables.push({ name: table, columns: [], rows: [], error: e2.message });
      }
    }
  }
  return { allTableNames: names, tables };
}

app.get('/api/health', async (req, res) => {
  try {
    const client = dbClient();
    await client.execute('SELECT 1 AS ok');
    const { names } = await listBookingTables(client);
    res.json({ ok: true, database: true, tables: names, pinsConfigured: configuredPins().size });
  } catch (err) {
    console.error('Health error:', err);
    res.status(500).json({ ok: false, error: err.message || 'Server error', type: err.name || 'Error' });
  }
});

app.all('/api', async (req, res) => {
  const action = String(req.query.action || 'health');
  try {
    if (action === 'health') {
      const client = dbClient();
      await client.execute('SELECT 1 AS ok');
      const { names } = await listBookingTables(client);
      return res.json({ ok: true, database: true, tables: names, pinsConfigured: configuredPins().size });
    }

    const pin = req.get('X-App-Pin') || (req.body && req.body.pin) || '';
    const identity = getIdentity(pin);
    if (identity && identity.configError) return res.status(500).json({ ok: false, error: identity.configError });
    if (!identity) return res.status(401).json({ ok: false, error: 'Incorrect PIN' });

    if (action === 'login') {
      const client = dbClient();
      await client.execute('SELECT 1');
      return res.json({ ok: true, user: identity });
    }

    if (action === 'bookings') {
      const client = dbClient();
      const data = await readTables(client);
      return res.json({ ok: true, user: identity, ...data, fetchedAt: new Date().toISOString() });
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
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Delivery Dash running on port ${PORT}`);
});
