// integrations/bank-sync.js — GoCardless Bank Account Data API (formerly Nordigen)
// Real PSD2 Open Banking integration for bank transaction sync
// API docs: https://bankaccountdata.gocardless.com/api/v2/

'use strict';

const https = require('https');

const BASE_URL = 'https://bankaccountdata.gocardless.com';
const TOKEN_PATH = '/api/v2/token/new/';
const INSTITUTIONS_PATH = '/api/v2/institutions/';
const REQUISITIONS_PATH = '/api/v2/requisitions/';
const ACCOUNTS_PATH = '/api/v2/accounts/';

const REQUEST_TIMEOUT = 15000; // 15 seconds

// ========================
// HTTP helper — uses built-in https module, no npm packages
// ========================

function httpsRequest(method, urlStr, body, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const options = {
      hostname: url.hostname,
      port: url.port || 443,
      path: url.pathname + url.search,
      method: method,
      headers: headers || {},
      timeout: timeoutMs || REQUEST_TIMEOUT,
    };
    if (body && !options.headers['Content-Type']) {
      options.headers['Content-Type'] = 'application/json';
    }

    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(raw);
        } catch (e) {
          parsed = raw;
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, body: parsed, raw });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Заявката към GoCardless изтече (таймаут ' + (timeoutMs || REQUEST_TIMEOUT) + 'мс).'));
    });

    req.on('error', (err) => {
      reject(new Error('Грешка при свързване с GoCardless: ' + err.message));
    });

    if (body) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

// ========================
// Token management
// ========================

// In-memory token cache (per secret_id)
const tokenCache = {};

/**
 * Obtain an access token from GoCardless.
 * Caches token in memory until near expiry.
 * @param {{ secret_id: string, secret_key: string }} config
 * @returns {Promise<string>} access token
 */
async function getAccessToken(config) {
  if (!config || !config.secret_id || !config.secret_key) {
    throw new Error('GoCardless API идентификационни данни не са конфигурирани (secret_id, secret_key).');
  }

  const cacheKey = config.secret_id;
  const cached = tokenCache[cacheKey];
  if (cached && cached.expires_at > Date.now() + 60000) {
    return cached.access;
  }

  const res = await httpsRequest('POST', BASE_URL + TOKEN_PATH, {
    secret_id: config.secret_id,
    secret_key: config.secret_key,
  });

  if (res.statusCode !== 200) {
    const errMsg = (res.body && res.body.detail) || (res.body && res.body.summary) || JSON.stringify(res.body);
    throw new Error('GoCardless автентификация неуспешна: ' + errMsg);
  }

  const data = res.body;
  tokenCache[cacheKey] = {
    access: data.access,
    refresh: data.refresh,
    expires_at: Date.now() + (data.access_expires - 60) * 1000,
  };

  return data.access;
}

// ========================
// Public API functions
// ========================

/**
 * Test GoCardless API credentials.
 * @param {{ secret_id: string, secret_key: string }} config
 * @returns {Promise<{ success: boolean, message: string }>}
 */
async function testConnection(config) {
  try {
    const token = await getAccessToken(config);
    if (!token) {
      return { success: false, message: 'Не беше получен токен от GoCardless.' };
    }
    return { success: true, message: 'Връзката с GoCardless е успешна.' };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

/**
 * Get available banking institutions for a country.
 * @param {{ secret_id: string, secret_key: string }} config
 * @param {string} country — ISO 3166 country code, e.g. 'BG'
 * @returns {Promise<Array<{ id: string, name: string, bic: string, logo: string }>>}
 */
async function getInstitutions(config, country) {
  const token = await getAccessToken(config);
  const url = BASE_URL + INSTITUTIONS_PATH + '?country=' + encodeURIComponent(country || 'BG');
  const res = await httpsRequest('GET', url, null, {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
  });

  if (res.statusCode !== 200) {
    const errMsg = (res.body && res.body.detail) || JSON.stringify(res.body);
    throw new Error('Грешка при извличане на банки: ' + errMsg);
  }

  return (res.body || []).map((inst) => ({
    id: inst.id,
    name: inst.name,
    bic: inst.bic || '',
    logo: inst.logo || '',
    countries: inst.countries || [],
    transaction_total_days: inst.transaction_total_days || 90,
  }));
}

/**
 * Create a requisition (bank connection request) — initiates PSD2 consent flow.
 * @param {{ secret_id: string, secret_key: string }} config
 * @param {string} institutionId — GoCardless institution ID (e.g. 'UNICREDIT_BULBANK_UNCRBGSF')
 * @param {string} redirectUrl — URL to redirect user after bank authentication
 * @param {string} [reference] — optional unique reference for the requisition
 * @returns {Promise<{ id: string, link: string, status: string }>}
 */
async function createRequisition(config, institutionId, redirectUrl, reference) {
  const token = await getAccessToken(config);
  const body = {
    redirect: redirectUrl,
    institution_id: institutionId,
  };
  if (reference) {
    body.reference = reference;
  }

  const res = await httpsRequest('POST', BASE_URL + REQUISITIONS_PATH, body, {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  });

  if (res.statusCode !== 201 && res.statusCode !== 200) {
    const errMsg = (res.body && res.body.detail) || (res.body && res.body.summary) || JSON.stringify(res.body);
    throw new Error('Грешка при създаване на заявка за банкова връзка: ' + errMsg);
  }

  return {
    id: res.body.id,
    link: res.body.link,
    status: res.body.status,
    institution_id: res.body.institution_id,
    created: res.body.created,
  };
}

/**
 * Get requisition details (check if user completed consent).
 * @param {{ secret_id: string, secret_key: string }} config
 * @param {string} requisitionId
 * @returns {Promise<{ id: string, status: string, accounts: string[] }>}
 */
async function getRequisition(config, requisitionId) {
  const token = await getAccessToken(config);
  const res = await httpsRequest('GET', BASE_URL + REQUISITIONS_PATH + requisitionId + '/', null, {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
  });

  if (res.statusCode !== 200) {
    const errMsg = (res.body && res.body.detail) || JSON.stringify(res.body);
    throw new Error('Грешка при проверка на заявката: ' + errMsg);
  }

  return {
    id: res.body.id,
    status: res.body.status,
    accounts: res.body.accounts || [],
    institution_id: res.body.institution_id,
    reference: res.body.reference,
    link: res.body.link,
    created: res.body.created,
  };
}

/**
 * Get account details (IBAN, owner, etc.).
 * @param {{ secret_id: string, secret_key: string }} config
 * @param {string} accountId — GoCardless account UUID
 * @returns {Promise<{ id: string, iban: string, currency: string, ownerName: string, status: string }>}
 */
async function getAccountDetails(config, accountId) {
  const token = await getAccessToken(config);
  const res = await httpsRequest('GET', BASE_URL + ACCOUNTS_PATH + accountId + '/details/', null, {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
  });

  if (res.statusCode !== 200) {
    const errMsg = (res.body && res.body.detail) || JSON.stringify(res.body);
    throw new Error('Грешка при извличане на данни за сметката: ' + errMsg);
  }

  const acc = res.body.account || res.body;
  return {
    id: accountId,
    iban: acc.iban || '',
    currency: acc.currency || 'BGN',
    ownerName: acc.ownerName || '',
    status: acc.status || 'unknown',
    product: acc.product || '',
    resourceId: acc.resourceId || '',
  };
}

/**
 * Get connected accounts for a requisition.
 * @param {{ secret_id: string, secret_key: string }} config
 * @param {string} requisitionId
 * @returns {Promise<Array<{ id: string, iban: string, currency: string, ownerName: string }>>}
 */
async function getAccounts(config, requisitionId) {
  const reqData = await getRequisition(config, requisitionId);

  if (reqData.status !== 'LN') {
    throw new Error('Банковата връзка не е завършена. Статус: ' + reqData.status +
      '. Потребителят трябва да завърши автентификацията в банката.');
  }

  const accountIds = reqData.accounts || [];
  if (accountIds.length === 0) {
    return [];
  }

  const accounts = [];
  for (const accId of accountIds) {
    try {
      const details = await getAccountDetails(config, accId);
      accounts.push(details);
    } catch (err) {
      accounts.push({ id: accId, error: err.message });
    }
  }
  return accounts;
}

/**
 * Fetch real transactions for a bank account.
 * @param {{ secret_id: string, secret_key: string }} config
 * @param {string} accountId — GoCardless account UUID
 * @param {string} [dateFrom] — YYYY-MM-DD
 * @param {string} [dateTo] — YYYY-MM-DD
 * @returns {Promise<{ booked: Array, pending: Array }>}
 */
async function getTransactions(config, accountId, dateFrom, dateTo) {
  const token = await getAccessToken(config);
  let url = BASE_URL + ACCOUNTS_PATH + accountId + '/transactions/';
  const params = [];
  if (dateFrom) params.push('date_from=' + encodeURIComponent(dateFrom));
  if (dateTo) params.push('date_to=' + encodeURIComponent(dateTo));
  if (params.length > 0) url += '?' + params.join('&');

  const res = await httpsRequest('GET', url, null, {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
  }, 30000); // 30s timeout for transactions

  if (res.statusCode !== 200) {
    const errMsg = (res.body && res.body.detail) || JSON.stringify(res.body);
    throw new Error('Грешка при извличане на транзакции: ' + errMsg);
  }

  const txData = res.body.transactions || res.body;
  const booked = (txData.booked || []).map(normalizeTx);
  const pending = (txData.pending || []).map(normalizeTx);

  return { booked, pending };
}

/**
 * Normalize a GoCardless transaction to our internal format.
 */
function normalizeTx(tx) {
  return {
    transactionId: tx.transactionId || tx.internalTransactionId || '',
    bookingDate: tx.bookingDate || '',
    valueDate: tx.valueDate || tx.bookingDate || '',
    amount: tx.transactionAmount ? parseFloat(tx.transactionAmount.amount) : 0,
    currency: tx.transactionAmount ? tx.transactionAmount.currency : 'BGN',
    description: tx.remittanceInformationUnstructured ||
      (tx.remittanceInformationUnstructuredArray || []).join(' ') || '',
    creditorName: tx.creditorName || '',
    creditorIban: tx.creditorAccount ? tx.creditorAccount.iban : '',
    debtorName: tx.debtorName || '',
    debtorIban: tx.debtorAccount ? tx.debtorAccount.iban : '',
    reference: tx.entryReference || '',
    bankTransactionCode: tx.bankTransactionCode || '',
    additionalInfo: tx.additionalInformation || '',
  };
}

/**
 * Delete a requisition (revoke bank connection).
 * @param {{ secret_id: string, secret_key: string }} config
 * @param {string} requisitionId
 */
async function deleteRequisition(config, requisitionId) {
  const token = await getAccessToken(config);
  const res = await httpsRequest('DELETE', BASE_URL + REQUISITIONS_PATH + requisitionId + '/', null, {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
  });

  if (res.statusCode !== 200 && res.statusCode !== 204) {
    const errMsg = (res.body && res.body.detail) || JSON.stringify(res.body);
    throw new Error('Грешка при изтриване на банковата връзка: ' + errMsg);
  }
  return { success: true };
}

/**
 * Get account balances.
 * @param {{ secret_id: string, secret_key: string }} config
 * @param {string} accountId
 * @returns {Promise<Array<{ amount: number, currency: string, type: string }>>}
 */
async function getBalances(config, accountId) {
  const token = await getAccessToken(config);
  const res = await httpsRequest('GET', BASE_URL + ACCOUNTS_PATH + accountId + '/balances/', null, {
    Authorization: 'Bearer ' + token,
    Accept: 'application/json',
  });

  if (res.statusCode !== 200) {
    const errMsg = (res.body && res.body.detail) || JSON.stringify(res.body);
    throw new Error('Грешка при извличане на баланси: ' + errMsg);
  }

  return (res.body.balances || []).map((b) => ({
    amount: b.balanceAmount ? parseFloat(b.balanceAmount.amount) : 0,
    currency: b.balanceAmount ? b.balanceAmount.currency : 'BGN',
    type: b.balanceType || '',
    referenceDate: b.referenceDate || '',
  }));
}

module.exports = {
  testConnection,
  getInstitutions,
  createRequisition,
  getRequisition,
  getAccounts,
  getAccountDetails,
  getTransactions,
  getBalances,
  deleteRequisition,
};
