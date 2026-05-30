require('dotenv').config();

const db = require('./db');

function resetDemo() {
  db.initDB();
  db.resetAll();
  console.log('Demo state reset. All SQLite tables cleared.');
}

// Run directly if called as main script
if (require.main === module) {
  resetDemo();
}

module.exports = { resetDemo };
