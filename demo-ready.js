// demo-ready.js — Golden Path Demo Script
// Kills port 3000, resets DB, starts server, pre-loads demo data, opens browser.
// Usage: node demo-ready.js

const http = require('http');
const path = require('path');
const fs = require('fs');
const { exec, execSync } = require('child_process');

const PORT = process.env.PORT || 3000;
const BASE = `http://localhost:${PORT}`;
const SAMPLE_DIR = path.join(__dirname, 'sample-invoices');
const DB_PATH = path.join(__dirname, 'data', 'automaton.db');

// ── Helpers ──────────────────────────────────────────────────────────────────

function log(msg) {
  console.log(`[demo-ready] ${msg}`);
}

function logOk(msg) {
  console.log(`  ✓ ${msg}`);
}

function logErr(msg) {
  console.error(`  ✗ ${msg}`);
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.png': 'image/png' }[ext] || 'application/octet-stream';
}

function postJSON(urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const options = {
      hostname: 'localhost',
      port: PORT,
      path: urlPath,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    };
    const req = http.request(options, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        try { resolve(JSON.parse(text)); } catch { reject(new Error(`Bad JSON: ${text.substring(0, 200)}`)); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function getJSON(urlPath) {
  return new Promise((resolve, reject) => {
    http.get(`${BASE}${urlPath}`, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        try { resolve(JSON.parse(text)); } catch { reject(new Error(`Bad JSON: ${text.substring(0, 200)}`)); }
      });
    }).on('error', reject);
  });
}

function uploadInvoice(filePath, clientEik) {
  return new Promise((resolve, reject) => {
    const filename = path.basename(filePath);
    const fileBuffer = fs.readFileSync(filePath);
    const boundary = '----FormBoundary' + Date.now().toString(16);
    const parts = [];

    parts.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${getMimeType(filePath)}\r\n\r\n`
    ));
    parts.push(fileBuffer);
    parts.push(Buffer.from('\r\n'));

    parts.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="client_eik"\r\n\r\n` +
      `${clientEik}\r\n`
    ));

    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const body = Buffer.concat(parts);

    const options = {
      hostname: 'localhost',
      port: PORT,
      path: '/api/process',
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    };

    const req = http.request(options, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        try { resolve(JSON.parse(text)); } catch { reject(new Error(`Bad JSON: ${text.substring(0, 200)}`)); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ── Step 1: Kill existing process on port ────────────────────────────────────

function killPort(port) {
  log(`Killing any process on port ${port}...`);
  try {
    // Windows: find PID listening on port and kill it
    const output = execSync(`netstat -ano | findstr :${port} | findstr LISTENING`, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = output.trim().split('\n');
    const pids = new Set();
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      const pid = parts[parts.length - 1];
      if (pid && pid !== '0') pids.add(pid);
    }
    for (const pid of pids) {
      try {
        execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
        logOk(`Killed PID ${pid}`);
      } catch { /* already dead */ }
    }
  } catch {
    logOk('Port is free');
  }
}

// ── Step 2: Delete old database ──────────────────────────────────────────────

function deleteDB() {
  log('Deleting old database...');
  for (const suffix of ['', '-wal', '-shm']) {
    const p = DB_PATH + suffix;
    try { fs.unlinkSync(p); } catch { /* not found, OK */ }
  }
  logOk('Database cleared');
}

// ── Step 3: Start server ─────────────────────────────────────────────────────

function startServer() {
  log('Starting server (FIXTURE_MODE=force, SKIP_AUTH=true)...');
  process.env.FIXTURE_MODE = 'force';
  process.env.SKIP_AUTH = 'true';
  process.env.JWT_SECRET = 'dev-secret-change-me';

  require('dotenv').config();
  const { resetDemo } = require('./reset-demo');
  resetDemo();

  const { startServer: boot } = require('./server');
  return boot(PORT);
}

// ── Step 4: Wait for /health ─────────────────────────────────────────────────

function waitForHealth(maxRetries = 30, interval = 500) {
  log('Waiting for server to become healthy...');
  return new Promise((resolve, reject) => {
    let retries = 0;
    const check = () => {
      http.get(`${BASE}/health`, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          try {
            const json = JSON.parse(text);
            if (json.ok) { logOk('Server healthy'); resolve(); return; }
          } catch { /* retry */ }
          retry();
        });
      }).on('error', retry);
    };
    const retry = () => {
      retries++;
      if (retries >= maxRetries) {
        reject(new Error('Server did not become healthy within timeout'));
      } else {
        setTimeout(check, interval);
      }
    };
    check();
  });
}

// ── Step 5: Pre-load demo data ───────────────────────────────────────────────

async function preloadDemoData() {
  log('Pre-loading demo data...');

  const ABV_EIK = '204567893';

  // 1. Upload Меркурий Кеш invoice
  const metro = await uploadInvoice(path.join(SAMPLE_DIR, 'abv-merkuriy.pdf'), ABV_EIK);
  if (!metro.success) throw new Error(`Меркурий Кеш upload failed: ${metro.error}`);
  logOk(`Меркурий Кеш invoice uploaded (ID: ${metro.invoice_id})`);

  // 2. Upload ВолтПро Енергия invoice
  const electro = await uploadInvoice(path.join(SAMPLE_DIR, 'abv-voltpro.pdf'), ABV_EIK);
  if (!electro.success) throw new Error(`ВолтПро Енергия upload failed: ${electro.error}`);
  logOk(`ВолтПро Енергия invoice uploaded (ID: ${electro.invoice_id})`);

  // 3. Upload Офис Партнър invoice
  const office = await uploadInvoice(path.join(SAMPLE_DIR, 'abv-office.pdf'), ABV_EIK);
  if (!office.success) throw new Error(`Офис Партнър upload failed: ${office.error}`);
  logOk(`Офис Партнър invoice uploaded (ID: ${office.invoice_id})`);

  // 4. Approve Меркурий Кеш invoice (shows learning)
  const approveMetro = await postJSON('/api/approve', { invoice_id: metro.invoice_id });
  if (!approveMetro.success) throw new Error(`Меркурий Кеш approve failed: ${approveMetro.error}`);
  logOk('Меркурий Кеш invoice approved');

  // 5. Correct Офис Партнър debit account to 302 (shows correction flow + memory)
  const correctOffice = await postJSON('/api/correct', {
    invoice_id: office.invoice_id,
    new_account_code: '302',
  });
  if (!correctOffice.success) throw new Error(`Офис Партнър correction failed: ${correctOffice.error}`);
  logOk('Офис Партнър corrected to account 302 (Материали)');

  return {
    metro: metro.invoice_id,
    electrohold: electro.invoice_id,
    office: office.invoice_id,
  };
}

// ── Step 6: Open browser ─────────────────────────────────────────────────────

function openBrowser() {
  log('Opening browser...');
  const url = BASE;
  // Cross-platform open (Windows)
  exec(`start "" "${url}"`);
  logOk(`Browser opened to ${url}`);
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('');
  console.log('╔══════════════════════════════════════════════╗');
  console.log('║       AutomatON Demo — Getting Ready...      ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log('');

  try {
    killPort(PORT);
    deleteDB();
    const server = startServer();

    if (server.listening) {
      await waitForHealth();
    } else {
      await new Promise((resolve, reject) => {
        server.once('listening', resolve);
        server.once('error', reject);
      });
      await waitForHealth();
    }

    const ids = await preloadDemoData();

    console.log('');
    console.log('╔══════════════════════════════════════════════╗');
    console.log('║            Demo ready! 3 invoices            ║');
    console.log('╠══════════════════════════════════════════════╣');
    console.log('║  Меркурий Кеш  — Approved                    ║');
    console.log('║  ВолтПро       — Pending (awaiting review)   ║');
    console.log('║  Офис Партнър  — Corrected (302)             ║');
    console.log('╠══════════════════════════════════════════════╣');
    console.log(`║  URL: ${BASE.padEnd(39)}║`);
    console.log('║  Login: demo@example.com / DemoPass2026!        ║');
    console.log('║  Auth: SKIP_AUTH=true (no login needed)      ║');
    console.log('╠══════════════════════════════════════════════╣');
    console.log('║  Smoke test:  node smoke-test.js             ║');
    console.log('║  Share URL:   node tunnel.js                 ║');
    console.log('╚══════════════════════════════════════════════╝');
    console.log('');

    openBrowser();

    // Keep process alive
    process.on('SIGINT', () => {
      log('Shutting down...');
      server.close();
      process.exit(0);
    });

  } catch (err) {
    logErr(`Fatal: ${err.message}`);
    console.error(err);
    process.exit(1);
  }
}

main();
