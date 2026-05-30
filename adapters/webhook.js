// adapters/webhook.js — HTTP POST webhook export
const { todayISO, computeAmounts } = require('./helpers');

module.exports = {
  id: 'webhook',
  name: 'Webhook (HTTP POST)',
  nameBG: 'Webhook',
  icon: '\uD83D\uDD17',
  category: 'api',
  description: 'Изпраща данни за фактурите чрез HTTP POST към конфигуриран URL',
  fileExtension: 'json',
  mimeType: 'application/json',

  /**
   * Webhook export generates the JSON payload.
   * The actual HTTP POST is handled by the unified endpoint when webhook_url is provided.
   * If no URL is configured, it returns the JSON as a downloadable file.
   */
  async export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    const payload = {
      export_date: today,
      client_eik: clientEik,
      invoice_count: invoices.length,
      invoices: invoices.map(row => {
        const { totalAmount, vatAmount, taxBase } = computeAmounts(row);
        return {
          invoice_id: row.invoice_id || null,
          invoice_number: row.invoice_number || '',
          invoice_date: row.invoice_date || '',
          supplier_name: row.supplier_name || '',
          supplier_eik: row.supplier_eik || '',
          buyer_eik: row.buyer_eik || clientEik,
          debit_account: row.debit_account || '',
          debit_name: row.debit_name || '',
          credit_account: '401',
          tax_base: taxBase,
          vat_amount: vatAmount,
          total_amount: totalAmount,
          status: row.status || '',
          primary_expense_type: row.primary_expense_type || ''
        };
      })
    };

    const content = JSON.stringify(payload, null, 2);
    const filename = `webhook-payload-${clientEik}-${today}.json`;

    // Actually POST to webhook URL if configured (with SSRF protection)
    if (options.webhook_url) {
      const url = new URL(options.webhook_url);
      // Block private/internal IPs to prevent SSRF
      const hostname = url.hostname;
      const blockedPatterns = /^(localhost|127\.|10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|169\.254\.|0\.|::1|fc|fd|fe80)/i;
      if (blockedPatterns.test(hostname)) {
        console.warn('[webhook] Blocked SSRF attempt to private IP:', hostname);
        return { content, filename, mimeType: 'application/json' };
      }
      const lib = url.protocol === 'https:' ? require('https') : require('http');
      const postData = JSON.stringify(payload);
      const reqOpts = {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
      };
      if (options.webhook_headers) {
        try {
          Object.assign(reqOpts.headers, JSON.parse(options.webhook_headers));
        } catch (e) {}
      }
      if (options.webhook_secret) {
        const crypto = require('crypto');
        const sig = crypto.createHmac('sha256', options.webhook_secret).update(postData).digest('hex');
        reqOpts.headers['X-Webhook-Signature'] = sig;
      }
      // Await delivery — don't mark as exported if webhook fails
      const deliveryResult = await new Promise((resolve) => {
        const req = lib.request(url, reqOpts, (res) => {
          let body = '';
          res.on('data', c => body += c);
          res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', (err) => resolve({ status: 0, error: err.message }));
        req.setTimeout(10000, () => { req.destroy(); resolve({ status: 0, error: 'timeout' }); });
        req.write(postData);
        req.end();
      });

      if (deliveryResult.status < 200 || deliveryResult.status >= 300) {
        console.error('[webhook] Delivery failed:', deliveryResult.status, deliveryResult.error || deliveryResult.body);
        return { content, filename, mimeType: 'application/json', deliveryError: 'Webhook delivery failed: ' + (deliveryResult.error || 'HTTP ' + deliveryResult.status) };
      }
    }

    return { content, filename, mimeType: 'application/json' };
  },

  validateConfig(config) {
    if (config.webhook_url) {
      try {
        new URL(config.webhook_url);
        return { valid: true };
      } catch (e) {
        return { valid: false, error: 'Невалиден URL' };
      }
    }
    return { valid: true };
  },

  getConfigFields() {
    return [
      { name: 'webhook_url', label: 'Webhook URL', type: 'url', required: false, placeholder: 'https://example.com/api/invoices' },
      { name: 'webhook_secret', label: 'Secret / API Key', type: 'password', required: false },
      { name: 'webhook_headers', label: 'Допълнителни Headers (JSON)', type: 'text', required: false, placeholder: '{"X-Custom": "value"}' }
    ];
  }
};
