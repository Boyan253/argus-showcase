// adapters/registry.js — Adapter Registry for AutomatON Export System
// Manages all export adapters with registration, lookup, and categorization.

const adapters = new Map();

/**
 * Register an adapter. The adapter must have at minimum: id, name, export function.
 */
function registerAdapter(adapter) {
  if (!adapter.id || !adapter.name || typeof adapter.export !== 'function') {
    throw new Error('Adapter must have id, name, and export function. Got: ' + JSON.stringify({ id: adapter.id, name: adapter.name }));
  }
  if (adapters.has(adapter.id)) {
    throw new Error('Duplicate adapter id: ' + adapter.id);
  }
  adapters.set(adapter.id, adapter);
}

/**
 * Get adapter by ID.
 */
function getAdapter(id) {
  return adapters.get(id) || null;
}

/**
 * Get all registered adapters.
 */
function getAllAdapters() {
  return Array.from(adapters.values());
}

/**
 * Get all unique categories.
 */
function getCategories() {
  const cats = new Set();
  for (const a of adapters.values()) {
    if (a.category) cats.add(a.category);
  }
  return Array.from(cats);
}

/**
 * Get adapter metadata (without export function) for API responses.
 */
function getAdapterMeta(adapter) {
  return {
    id: adapter.id,
    name: adapter.name,
    nameBG: adapter.nameBG || adapter.name,
    icon: adapter.icon || '',
    category: adapter.category || 'generic',
    description: adapter.description || '',
    fileExtension: adapter.fileExtension || '',
    mimeType: adapter.mimeType || '',
    configFields: typeof adapter.getConfigFields === 'function' ? adapter.getConfigFields() : []
  };
}

// --- Auto-register all built-in adapters ---
registerAdapter(require('./csv-generic'));
registerAdapter(require('./netsuite-vendor-bill'));
registerAdapter(require('./netsuite-journal'));
registerAdapter(require('./nap-vat'));
registerAdapter(require('./microinvest-delta'));
registerAdapter(require('./ajur'));
registerAdapter(require('./sap-b1-journal'));
registerAdapter(require('./webhook'));
registerAdapter(require('./plus-minus'));
registerAdapter(require('./workflow'));
registerAdapter(require('./saf-t'));
registerAdapter(require('./business-navigator'));
registerAdapter(require('./1c-enterprise'));
registerAdapter(require('./boman'));
registerAdapter(require('./softsystems'));
registerAdapter(require('./bulmar'));
registerAdapter(require('./alma-prim'));
registerAdapter(require('./presenta'));
registerAdapter(require('./zeron-excel'));

module.exports = {
  registerAdapter,
  getAdapter,
  getAllAdapters,
  getCategories,
  getAdapterMeta
};
