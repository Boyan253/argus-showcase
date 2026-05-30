// tunnel.js — Cloudflare Quick Tunnel for shareable demo URL
// 100% free, no account needed, no credit card.
// Usage: node tunnel.js

const { spawn, execSync } = require('child_process');
const http = require('http');

const PORT = process.env.PORT || 3000;
const BASE = `http://localhost:${PORT}`;

// ── Check if cloudflared is installed ────────────────────────────────────────

function isCloudflaredInstalled() {
  try {
    execSync('cloudflared --version', { stdio: ['pipe', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

// ── Check if server is running ───────────────────────────────────────────────

function checkServer() {
  return new Promise((resolve) => {
    http.get(`${BASE}/health`, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        try {
          const json = JSON.parse(text);
          resolve(json.ok === true);
        } catch {
          resolve(false);
        }
      });
    }).on('error', () => resolve(false));
  });
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('');
  console.log('╔══════════════════════════════════════════════╗');
  console.log('║     Cloudflare Quick Tunnel                  ║');
  console.log('╚══════════════════════════════════════════════╝');
  console.log('');

  // Check cloudflared
  if (!isCloudflaredInstalled()) {
    console.log('  cloudflared is NOT installed.');
    console.log('');
    console.log('  Install it (pick one):');
    console.log('');
    console.log('    Windows (winget):');
    console.log('      winget install Cloudflare.cloudflared');
    console.log('');
    console.log('    Windows (direct download):');
    console.log('      https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
    console.log('');
    console.log('    macOS:');
    console.log('      brew install cloudflared');
    console.log('');
    console.log('    Linux:');
    console.log('      curl -L https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared');
    console.log('      chmod +x /usr/local/bin/cloudflared');
    console.log('');
    process.exit(1);
  }

  // Check server
  const serverOk = await checkServer();
  if (!serverOk) {
    console.log('  Server is not running on port ' + PORT + '!');
    console.log('  Start it first: node demo-ready.js');
    console.log('');
    process.exit(1);
  }

  console.log(`  Server is running on port ${PORT}`);
  console.log('  Starting Cloudflare Quick Tunnel...');
  console.log('  (This is 100% FREE — no account needed)');
  console.log('');

  // Start cloudflared
  const tunnel = spawn('cloudflared', ['tunnel', '--url', `http://localhost:${PORT}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let urlFound = false;

  function parseForUrl(data) {
    const text = data.toString();
    // Cloudflare prints the URL to stderr as:
    //   https://random-words.trycloudflare.com
    const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match && !urlFound) {
      urlFound = true;
      const publicUrl = match[0];
      console.log('  ╔══════════════════════════════════════════════╗');
      console.log('  ║  TUNNEL IS LIVE!                             ║');
      console.log('  ╠══════════════════════════════════════════════╣');
      console.log(`  ║  Share this URL:                              ║`);
      console.log(`  ║  ${publicUrl.padEnd(44)}║`);
      console.log('  ╠══════════════════════════════════════════════╣');
      console.log('  ║  Press Ctrl+C to stop the tunnel             ║');
      console.log('  ╚══════════════════════════════════════════════╝');
      console.log('');
    }
  }

  tunnel.stdout.on('data', parseForUrl);
  tunnel.stderr.on('data', parseForUrl);

  tunnel.on('close', (code) => {
    console.log(`\n  Tunnel closed (exit code: ${code})`);
    process.exit(code || 0);
  });

  tunnel.on('error', (err) => {
    console.error(`  Failed to start cloudflared: ${err.message}`);
    process.exit(1);
  });

  // Forward Ctrl+C to cloudflared
  process.on('SIGINT', () => {
    console.log('\n  Stopping tunnel...');
    tunnel.kill('SIGINT');
  });
}

main();
