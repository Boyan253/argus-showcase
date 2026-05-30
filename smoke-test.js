// smoke-test.js — Quick health check for AutomatON demo
// Runs in <5 seconds. Checks all critical endpoints.
// Usage: node smoke-test.js

const http = require('http');
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 3000;
const BASE = `http://localhost:${PORT}`;
const SAMPLE_DIR = path.join(__dirname, 'sample-invoices');

let passed = 0;
let failed = 0;
let authToken = null;

// ── Helpers ──────────────────────────────────────────────────────────────────

function getJSON(urlPath) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout (3s)')), 3000);
    const opts = { hostname: 'localhost', port: PORT, path: urlPath, method: 'GET', headers: {} };
    if (authToken) opts.headers['Authorization'] = `Bearer ${authToken}`;
    http.get(`${BASE}${urlPath}`, { headers: opts.headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        clearTimeout(timer);
        try { resolve({ status: res.statusCode, data: JSON.parse(text), headers: res.headers }); }
        catch { resolve({ status: res.statusCode, data: null, raw: text, headers: res.headers }); }
      });
    }).on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

function postJSON(urlPath, body) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout (3s)')), 3000);
    const data = JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const options = {
      hostname: 'localhost',
      port: PORT,
      path: urlPath,
      method: 'POST',
      headers,
    };
    const req = http.request(options, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        clearTimeout(timer);
        try { resolve({ status: res.statusCode, data: JSON.parse(text), headers: res.headers }); }
        catch { resolve({ status: res.statusCode, data: null, raw: text, headers: res.headers }); }
      });
    });
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.write(data);
    req.end();
  });
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.png': 'image/png' }[ext] || 'application/octet-stream';
}

function uploadInvoice(filePath, clientEik) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout (5s)')), 5000);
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

    const headers = {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length,
    };
    if (authToken) headers['Authorization'] = `Bearer ${authToken}`;
    const options = {
      hostname: 'localhost',
      port: PORT,
      path: '/api/process',
      method: 'POST',
      headers,
    };

    const req = http.request(options, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        clearTimeout(timer);
        try { resolve({ status: res.statusCode, data: JSON.parse(text) }); }
        catch { resolve({ status: res.statusCode, data: null, raw: text }); }
      });
    });
    req.on('error', (err) => { clearTimeout(timer); reject(err); });
    req.write(body);
    req.end();
  });
}

function check(name, condition) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}`);
  }
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function run() {
  console.log('');
  console.log('╔══════════════════════════════════════════════╗');
  console.log('║        AutomatON Smoke Test                  ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log('');

  try {
    // 1. Health check
    const health = await getJSON('/health');
    check('Server /health responds', health.data && health.data.ok === true);

    // 2. Login
    const login = await postJSON('/api/auth/login', { email: 'demo@example.com', password: 'DemoPass2026!' });
    check('Login works (demo@example.com)', login.data && login.data.success === true);
    if (login.data && login.data.token) {
      authToken = login.data.token;
    }

    // 3. Dashboard
    const dashboard = await getJSON('/api/dashboard?client_eik=204567893');
    check('/api/dashboard returns data', dashboard.status === 200 && dashboard.data !== null);

    // 4. History
    const history = await getJSON('/api/history?client_eik=204567893');
    check('/api/history returns data', history.status === 200 && history.data !== null);

    // 5. Smetkoplan
    const smetkoplan = await getJSON('/api/smetkoplan');
    check('/api/smetkoplan returns accounts', smetkoplan.data && Array.isArray(smetkoplan.data.accounts));

    // 6. Clients
    const clients = await getJSON('/api/clients');
    check('/api/clients returns clients', clients.data && Array.isArray(clients.data.clients) && clients.data.clients.length > 0);

    // 7. Sample invoice upload (use Sample Lidl which is less likely to collide with demo-ready data)
    const samplePath = path.join(SAMPLE_DIR, 'abv-delta.pdf');
    if (fs.existsSync(samplePath)) {
      const upload = await uploadInvoice(samplePath, '204567893');
      check('Sample invoice upload works', upload.data && upload.data.success === true);
    } else {
      // Fall back to any available sample
      const files = fs.readdirSync(SAMPLE_DIR).filter(f => f.endsWith('.pdf') && !f.startsWith('neg-'));
      if (files.length > 0) {
        const upload = await uploadInvoice(path.join(SAMPLE_DIR, files[0]), '204567893');
        check('Sample invoice upload works', upload.data && upload.data.success === true);
      } else {
        check('Sample invoice upload works (no PDF found)', false);
      }
    }

    // 8. Export CSV (unified endpoint)
    const exportCsv = await getJSON('/api/export/csv-generic?client_eik=204567893');
    // Export returns CSV (text/csv), not JSON — so a non-error status is fine
    check('Export CSV-generic responds (200)', exportCsv.status === 200);

    // 9. Write operation tests — login, upload, verify history
    const writeLogin = await postJSON('/api/auth/login', { email: 'demo@example.com', password: 'DemoPass2026!' });
    if (writeLogin.data && writeLogin.data.token) {
      authToken = writeLogin.data.token;
    }
    check('Write: login returns token', writeLogin.data && !!writeLogin.data.token);

    // Upload a test invoice
    const writeUploadPath = path.join(SAMPLE_DIR, 'abv-delta.pdf');
    if (fs.existsSync(writeUploadPath)) {
      const writeUpload = await uploadInvoice(writeUploadPath, '204567893');
      check('Write: invoice upload succeeds', writeUpload.data && writeUpload.data.success === true);
    } else {
      const allPdfs = fs.existsSync(SAMPLE_DIR)
        ? fs.readdirSync(SAMPLE_DIR).filter(f => f.endsWith('.pdf') && !f.startsWith('neg-'))
        : [];
      if (allPdfs.length > 0) {
        const writeUpload = await uploadInvoice(path.join(SAMPLE_DIR, allPdfs[0]), '204567893');
        check('Write: invoice upload succeeds', writeUpload.data && writeUpload.data.success === true);
      } else {
        check('Write: invoice upload succeeds (no PDF found)', false);
      }
    }

    // Verify history returns results after upload
    const writeHistory = await getJSON('/api/history?client_eik=204567893');
    check('Write: history returns entries after upload',
      writeHistory.status === 200 &&
      writeHistory.data &&
      Array.isArray(writeHistory.data.history) &&
      writeHistory.data.history.length > 0
    );

  } catch (err) {
    console.log(`  ✗ FATAL: ${err.message}`);
    failed++;
    if (err.code === 'ECONNREFUSED') {
      console.log('');
      console.log('  Server is not running! Start it first:');
      console.log('    node demo-ready.js');
      console.log('    OR: node start-demo.js');
    }
  }

  console.log('');
  console.log('─'.repeat(48));
  if (failed === 0) {
    console.log(`  ALL ${passed} CHECKS PASSED — demo is ready!`);
  } else {
    console.log(`  ${passed} passed, ${failed} FAILED — fix issues before demo!`);
  }
  console.log('─'.repeat(48));
  console.log('');

  process.exit(failed > 0 ? 1 : 0);
}

run();
