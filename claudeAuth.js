// claudeAuth.js — OAuth authentication for Claude API
const fs = require('fs');
const path = require('path');
const https = require('https');

const CREDENTIALS_PATH = path.join(
  process.env.HOME || process.env.USERPROFILE,
  '.claude', '.credentials.json'
);

let cachedToken = null;
let tokenExpiry = 0;

function readCredentials() {
  const raw = fs.readFileSync(CREDENTIALS_PATH, 'utf-8');
  const creds = JSON.parse(raw);
  return creds.claudeAiOauth;
}

function writeCredentials(nextOauthData) {
  const raw = fs.readFileSync(CREDENTIALS_PATH, 'utf-8');
  const creds = JSON.parse(raw);
  const currentOauthData = creds.claudeAiOauth || {};

  creds.claudeAiOauth = {
    ...currentOauthData,
    ...nextOauthData,
  };

  fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(creds, null, 2), 'utf-8');
}

function normalizeTimestamp(value) {
  if (!value) {
    return 0;
  }

  if (typeof value === 'number') {
    return value;
  }

  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function refreshToken(oauthData) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: oauthData.refreshToken,
      client_id: oauthData.clientId || 'claude-ai',
    });

    const options = {
      hostname: 'platform.claude.com',
      path: '/v1/oauth/token',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
      },
    };

    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        if (res.statusCode === 200) {
          const data = JSON.parse(body);
          resolve(data);
        } else {
          reject(new Error(`Token refresh failed: ${res.statusCode} ${body}`));
        }
      });
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

async function getAccessToken() {
  // Direct API key for cloud deployment (simplest)
  if (process.env.ANTHROPIC_API_KEY) {
    return process.env.ANTHROPIC_API_KEY;
  }

  // Return cached token if still valid (with 60s buffer)
  if (cachedToken && Date.now() < tokenExpiry - 60000) {
    return cachedToken;
  }

  const oauthData = readCredentials();
  const credentialsExpiry = normalizeTimestamp(oauthData.expiresAt);

  // Check if current token is still valid
  if (credentialsExpiry && Date.now() < credentialsExpiry - 60000) {
    cachedToken = oauthData.accessToken;
    tokenExpiry = credentialsExpiry;
    return cachedToken;
  }

  // Token expired — refresh it
  const refreshed = await refreshToken(oauthData);
  cachedToken = refreshed.access_token;
  tokenExpiry = Date.now() + ((refreshed.expires_in || 3600) * 1000);

  writeCredentials({
    accessToken: cachedToken,
    refreshToken: refreshed.refresh_token || oauthData.refreshToken,
    expiresAt: tokenExpiry,
    clientId: oauthData.clientId || 'claude-ai',
  });

  return cachedToken;
}

module.exports = { getAccessToken };
