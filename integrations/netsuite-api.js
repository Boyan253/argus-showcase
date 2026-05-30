// integrations/netsuite-api.js — NetSuite REST API integration via OAuth 1.0 TBA
// Uses Node.js built-in crypto — no external dependencies required.

const crypto = require('crypto');
const https = require('https');
const url = require('url');

// ========================
// OAuth 1.0 TBA (Token-Based Authentication) for NetSuite
// ========================

/**
 * Generate a random nonce string for OAuth.
 */
function generateNonce(length = 32) {
  return crypto.randomBytes(length).toString('hex').slice(0, length);
}

/**
 * Percent-encode a string per RFC 3986 (required by OAuth 1.0).
 */
function percentEncode(str) {
  return encodeURIComponent(str)
    .replace(/!/g, '%21')
    .replace(/\*/g, '%2A')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
}

/**
 * Build the NetSuite REST API base URL from an account ID.
 * NetSuite account IDs look like TSTDRV12345 or 1234567.
 * The REST base URL is: https://<account_id>.suitetalk.api.netsuite.com/services/rest
 * Account IDs with underscores in SB (sandbox) need special handling.
 */
function getBaseUrl(accountId) {
  // NetSuite account IDs: replace underscores with hyphens for the URL
  const sanitized = accountId.toLowerCase().replace(/_/g, '-');
  return `https://${sanitized}.suitetalk.api.netsuite.com/services/rest`;
}

/**
 * Generate OAuth 1.0 HMAC-SHA256 signature for a NetSuite API request.
 *
 * @param {string} httpMethod - GET, POST, PUT, DELETE
 * @param {string} requestUrl - Full URL (without query params for signature base)
 * @param {object} params - Query parameters (merged with OAuth params for signature)
 * @param {string} consumerSecret - OAuth consumer secret
 * @param {string} tokenSecret - OAuth token secret
 * @param {object} oauthParams - OAuth header parameters (nonce, timestamp, etc.)
 * @returns {string} Base64-encoded HMAC-SHA256 signature
 */
function generateSignature(httpMethod, requestUrl, params, consumerSecret, tokenSecret, oauthParams) {
  // 1. Combine all parameters (query + OAuth) for signature base string
  const allParams = { ...params, ...oauthParams };
  delete allParams.oauth_signature;
  delete allParams.realm;

  // 2. Sort parameters alphabetically by key
  const sortedKeys = Object.keys(allParams).sort();
  const paramString = sortedKeys
    .map(key => `${percentEncode(key)}=${percentEncode(allParams[key])}`)
    .join('&');

  // 3. Build the signature base string
  const baseString = [
    httpMethod.toUpperCase(),
    percentEncode(requestUrl),
    percentEncode(paramString),
  ].join('&');

  // 4. Build the signing key
  const signingKey = `${percentEncode(consumerSecret)}&${percentEncode(tokenSecret)}`;

  // 5. Generate HMAC-SHA256
  const hmac = crypto.createHmac('sha256', signingKey);
  hmac.update(baseString);
  return hmac.digest('base64');
}

/**
 * Build the OAuth 1.0 Authorization header for NetSuite.
 *
 * @param {object} config - NetSuite config { account_id, consumer_key, consumer_secret, token_id, token_secret }
 * @param {string} httpMethod - GET, POST, etc.
 * @param {string} requestUrl - Full URL (without query string)
 * @param {object} queryParams - Query string parameters (if any)
 * @returns {string} Authorization header value
 */
function buildAuthHeader(config, httpMethod, requestUrl, queryParams = {}) {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = generateNonce();

  const oauthParams = {
    oauth_consumer_key: config.consumer_key,
    oauth_nonce: nonce,
    oauth_signature_method: 'HMAC-SHA256',
    oauth_timestamp: timestamp,
    oauth_token: config.token_id,
    oauth_version: '1.0',
  };

  const signature = generateSignature(
    httpMethod,
    requestUrl,
    queryParams,
    config.consumer_secret,
    config.token_secret,
    oauthParams
  );

  oauthParams.oauth_signature = signature;

  // Build Authorization header string
  // NetSuite requires realm = account ID (uppercase, underscores)
  const realm = config.account_id.toUpperCase().replace(/-/g, '_');
  const authParts = [`realm="${percentEncode(realm)}"`];
  for (const [key, value] of Object.entries(oauthParams)) {
    authParts.push(`${percentEncode(key)}="${percentEncode(value)}"`);
  }

  return 'OAuth ' + authParts.join(', ');
}

// ========================
// HTTPS Request Helper
// ========================

/**
 * Make an HTTPS request to NetSuite REST API.
 * Enforces HTTPS, 10s timeout, returns parsed JSON.
 *
 * @param {object} config - NetSuite config
 * @param {string} method - HTTP method
 * @param {string} endpoint - API endpoint path (e.g., /record/v1/vendorbill)
 * @param {object} [body] - Request body (for POST/PUT)
 * @param {object} [queryParams] - Query string parameters
 * @returns {Promise<{status: number, data: object, headers: object}>}
 */
function netsuiteRequest(config, method, endpoint, body = null, queryParams = {}) {
  return new Promise((resolve, reject) => {
    const baseUrl = getBaseUrl(config.account_id);
    const fullUrl = baseUrl + endpoint;

    // Build query string
    const qs = Object.keys(queryParams).length > 0
      ? '?' + Object.entries(queryParams).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
      : '';

    const parsedUrl = new URL(fullUrl + qs);

    // Enforce HTTPS
    if (parsedUrl.protocol !== 'https:') {
      return reject(new Error('NetSuite API изисква HTTPS връзка.'));
    }

    const authHeader = buildAuthHeader(config, method, fullUrl, queryParams);

    const requestBody = body ? JSON.stringify(body) : null;

    const options = {
      hostname: parsedUrl.hostname,
      port: 443,
      path: parsedUrl.pathname + parsedUrl.search,
      method: method.toUpperCase(),
      timeout: 10000,
      headers: {
        'Authorization': authHeader,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Prefer': 'respond-async, wait=5',
      },
    };

    if (requestBody) {
      options.headers['Content-Length'] = Buffer.byteLength(requestBody, 'utf8');
    }

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        let parsed = null;
        try {
          parsed = data ? JSON.parse(data) : {};
        } catch (e) {
          parsed = { rawBody: data };
        }
        resolve({
          status: res.statusCode,
          data: parsed,
          headers: res.headers,
        });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Заявката към NetSuite изтече (таймаут 10s). Проверете мрежовата свързаност.'));
    });

    req.on('error', (err) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND') {
        reject(new Error(`Не може да се свърже с NetSuite (${err.code}). Проверете Account ID.`));
      } else if (err.message && err.message.includes('timeout')) {
        reject(new Error('Заявката към NetSuite изтече (таймаут 10s). Проверете мрежовата свързаност.'));
      } else {
        reject(new Error(`Мрежова грешка при свързване с NetSuite: ${err.message}`));
      }
    });

    if (requestBody) {
      req.write(requestBody);
    }
    req.end();
  });
}

/**
 * Parse a NetSuite API error response into a user-friendly Bulgarian message.
 */
function parseNetSuiteError(status, data) {
  if (status === 401 || status === 403) {
    return 'Неуспешна автентикация. Проверете Consumer Key, Consumer Secret, Token ID и Token Secret.';
  }
  if (status === 404) {
    return 'Ресурсът не е намерен в NetSuite. Проверете Account ID и endpoint.';
  }
  if (status === 429) {
    return 'Твърде много заявки към NetSuite. Моля, изчакайте и опитайте отново.';
  }
  if (status >= 500) {
    return 'Вътрешна грешка на NetSuite сървъра. Опитайте по-късно.';
  }
  if (data && data['o:errorDetails'] && data['o:errorDetails'].length > 0) {
    const detail = data['o:errorDetails'][0];
    return `NetSuite грешка: ${detail.detail || detail.message || JSON.stringify(detail)}`;
  }
  if (data && data.title) {
    return `NetSuite грешка: ${data.title}`;
  }
  if (data && data.message) {
    return `NetSuite грешка: ${data.message}`;
  }
  return `NetSuite грешка (HTTP ${status}): Неочакван отговор.`;
}

// ========================
// Exported API Functions
// ========================

/**
 * Test NetSuite API connectivity.
 * Performs a lightweight GET to /record/v1/metadata-catalog/ to validate credentials.
 *
 * @param {object} config - { account_id, consumer_key, consumer_secret, token_id, token_secret, subsidiary_id }
 * @returns {Promise<{success: boolean, message: string, details?: object}>}
 */
async function testConnection(config) {
  // Validate required fields
  const required = ['account_id', 'consumer_key', 'consumer_secret', 'token_id', 'token_secret'];
  for (const field of required) {
    if (!config[field]) {
      return { success: false, message: `Липсващо поле: ${field}` };
    }
  }

  try {
    const response = await netsuiteRequest(config, 'GET', '/record/v1/metadata-catalog/', null, { limit: 1 });
    if (response.status === 200 || response.status === 204) {
      return {
        success: true,
        message: 'Успешна връзка с NetSuite!',
        details: {
          account_id: config.account_id,
          status: response.status,
        },
      };
    }
    return {
      success: false,
      message: parseNetSuiteError(response.status, response.data),
      details: { status: response.status, response: response.data },
    };
  } catch (err) {
    return {
      success: false,
      message: err.message || 'Неизвестна грешка при тестване на връзката.',
    };
  }
}

/**
 * Look up a vendor in NetSuite by EIK (stored as externalId or custentity_eik custom field).
 * Uses SuiteQL query via /query/v1/suiteql endpoint.
 *
 * @param {object} config - NetSuite config
 * @param {string} eik - Bulgarian EIK number
 * @returns {Promise<{found: boolean, vendor?: object, error?: string}>}
 */
async function getVendorByEik(config, eik) {
  if (!eik) {
    return { found: false, error: 'Не е посочен ЕИК.' };
  }

  try {
    // Try SuiteQL to find vendor by externalId matching the EIK
    const query = `SELECT id, entityid, companyname, externalid FROM vendor WHERE externalid = '${eik.replace(/'/g, "''")}'`;
    const response = await netsuiteRequest(config, 'POST', '/query/v1/suiteql', { q: query }, { limit: 1 });

    if (response.status === 200 && response.data && response.data.items && response.data.items.length > 0) {
      const vendor = response.data.items[0];
      return {
        found: true,
        vendor: {
          id: vendor.id,
          entityId: vendor.entityid,
          companyName: vendor.companyname,
          externalId: vendor.externalid,
        },
      };
    }

    // Not found
    if (response.status === 200) {
      return { found: false };
    }

    return { found: false, error: parseNetSuiteError(response.status, response.data) };
  } catch (err) {
    return { found: false, error: err.message };
  }
}

/**
 * Create a new vendor in NetSuite.
 *
 * @param {object} config - NetSuite config
 * @param {object} vendorData - { companyName, eik, subsidiary_id? }
 * @returns {Promise<{success: boolean, vendorId?: string, error?: string}>}
 */
async function createVendor(config, vendorData) {
  if (!vendorData.companyName) {
    return { success: false, error: 'Името на доставчика е задължително.' };
  }

  const body = {
    companyName: vendorData.companyName,
    externalId: vendorData.eik || undefined,
    subsidiary: {
      id: vendorData.subsidiary_id || config.subsidiary_id || 1,
    },
  };

  // Remove undefined fields
  if (!body.externalId) delete body.externalId;

  try {
    const response = await netsuiteRequest(config, 'POST', '/record/v1/vendor', body);

    if (response.status === 204 || response.status === 201) {
      // NetSuite returns the created record ID in the Location header
      const location = response.headers['location'] || '';
      const idMatch = location.match(/\/vendor\/(\d+)$/);
      const vendorId = idMatch ? idMatch[1] : null;
      return {
        success: true,
        vendorId: vendorId,
        message: `Доставчик "${vendorData.companyName}" е създаден успешно.`,
      };
    }

    return {
      success: false,
      error: parseNetSuiteError(response.status, response.data),
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Create a Vendor Bill in NetSuite via SuiteTalk REST API.
 *
 * @param {object} config - NetSuite config
 * @param {object} invoiceData - Invoice data from Argus DB
 * @returns {Promise<{success: boolean, netsuiteId?: string, error?: string}>}
 */
async function createVendorBill(config, invoiceData) {
  if (!invoiceData.invoice_number) {
    return { success: false, error: 'Номерът на фактурата е задължителен.' };
  }

  // Look up or create the vendor
  let vendorId = null;
  if (invoiceData.supplier_eik) {
    const vendorLookup = await getVendorByEik(config, invoiceData.supplier_eik);
    if (vendorLookup.found) {
      vendorId = vendorLookup.vendor.id;
    } else if (!vendorLookup.error) {
      // Vendor not found — create it
      const createResult = await createVendor(config, {
        companyName: invoiceData.supplier_name || `Доставчик ${invoiceData.supplier_eik}`,
        eik: invoiceData.supplier_eik,
      });
      if (createResult.success) {
        vendorId = createResult.vendorId;
      } else {
        return {
          success: false,
          error: `Грешка при създаване на доставчик: ${createResult.error}`,
        };
      }
    } else {
      return {
        success: false,
        error: `Грешка при търсене на доставчик: ${vendorLookup.error}`,
      };
    }
  }

  // Parse invoice date (DD.MM.YYYY -> YYYY-MM-DD for NetSuite REST API)
  let tranDate = null;
  if (invoiceData.invoice_date) {
    const parts = invoiceData.invoice_date.split('.');
    if (parts.length === 3) {
      tranDate = `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
    }
  }

  // Calculate amounts
  const taxBase = parseFloat(invoiceData.tax_base) || 0;
  const vatAmount = parseFloat(invoiceData.vat_amount) || 0;
  const totalAmount = parseFloat(invoiceData.total_amount) || (taxBase + vatAmount);

  // Build vendor bill body
  const body = {
    externalId: invoiceData.invoice_id || undefined,
    tranId: invoiceData.invoice_number,
    tranDate: tranDate || undefined,
    memo: `Фактура ${invoiceData.invoice_number}${invoiceData.supplier_eik ? ' | ЕИК: ' + invoiceData.supplier_eik : ''}`,
    subsidiary: {
      id: config.subsidiary_id || 1,
    },
    expense: {
      items: [
        {
          account: { id: invoiceData.debit_account || '60000' },
          amount: taxBase,
          memo: `${invoiceData.debit_name || 'Разход'} - данъчна основа`,
        },
      ],
    },
  };

  // Add vendor reference if we have one
  if (vendorId) {
    body.entity = { id: vendorId };
  }

  // Add VAT line if applicable
  if (vatAmount > 0) {
    body.expense.items.push({
      account: { id: '4532' },
      amount: vatAmount,
      memo: `ДДС ${invoiceData.vat_rate || 20}% - ${invoiceData.invoice_number}`,
    });
  }

  // Remove undefined fields
  if (!body.externalId) delete body.externalId;
  if (!body.tranDate) delete body.tranDate;

  try {
    const response = await netsuiteRequest(config, 'POST', '/record/v1/vendorBill', body);

    if (response.status === 204 || response.status === 201) {
      const location = response.headers['location'] || '';
      const idMatch = location.match(/\/vendorBill\/(\d+)$/i);
      const netsuiteId = idMatch ? idMatch[1] : null;
      return {
        success: true,
        netsuiteId: netsuiteId,
        message: `Фактура ${invoiceData.invoice_number} е създадена в NetSuite.`,
      };
    }

    return {
      success: false,
      error: parseNetSuiteError(response.status, response.data),
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Sync a batch of invoices to NetSuite.
 * Creates vendors as needed, then creates vendor bills.
 *
 * @param {object} config - NetSuite config
 * @param {Array} invoices - Array of invoice objects from Argus DB
 * @returns {Promise<{success: boolean, results: Array, summary: object}>}
 */
async function syncInvoiceBatch(config, invoices) {
  if (!invoices || invoices.length === 0) {
    return {
      success: false,
      results: [],
      summary: { total: 0, synced: 0, failed: 0 },
    };
  }

  // Validate config
  const required = ['account_id', 'consumer_key', 'consumer_secret', 'token_id', 'token_secret'];
  for (const field of required) {
    if (!config[field]) {
      return {
        success: false,
        results: [],
        summary: { total: invoices.length, synced: 0, failed: invoices.length, error: `Липсващо поле: ${field}` },
      };
    }
  }

  const results = [];
  let synced = 0;
  let failed = 0;

  // Process invoices sequentially to avoid rate limiting
  for (const invoice of invoices) {
    try {
      const result = await createVendorBill(config, invoice);
      if (result.success) {
        synced++;
        results.push({
          invoice_id: invoice.invoice_id,
          invoice_number: invoice.invoice_number,
          status: 'synced',
          netsuite_id: result.netsuiteId,
          message: result.message,
        });
      } else {
        failed++;
        results.push({
          invoice_id: invoice.invoice_id,
          invoice_number: invoice.invoice_number,
          status: 'failed',
          error: result.error,
        });
      }
    } catch (err) {
      failed++;
      results.push({
        invoice_id: invoice.invoice_id,
        invoice_number: invoice.invoice_number,
        status: 'failed',
        error: err.message || 'Неизвестна грешка',
      });
    }

    // Small delay between requests to respect rate limits (200ms)
    if (invoices.indexOf(invoice) < invoices.length - 1) {
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }

  return {
    success: synced > 0,
    results,
    summary: {
      total: invoices.length,
      synced,
      failed,
    },
  };
}

module.exports = {
  testConnection,
  createVendorBill,
  getVendorByEik,
  createVendor,
  syncInvoiceBatch,
  // Exposed for testing
  _internal: {
    generateNonce,
    percentEncode,
    getBaseUrl,
    generateSignature,
    buildAuthHeader,
  },
};
