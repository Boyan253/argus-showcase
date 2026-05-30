require('dotenv').config();

const { exec } = require('child_process');
const { resetDemo } = require('./reset-demo');

const port = process.env.PORT || 3000;
const fixtureMode = process.env.FIXTURE_MODE || 'fallback';
const url = `http://localhost:${port}`;

// Respect an explicit override, otherwise default to fallback mode.
process.env.FIXTURE_MODE = fixtureMode;

// Step 1: Reset all data files
resetDemo();

// Step 2: Start the server
const { startServer } = require('./server.js');
const server = startServer(port);

function openDemo() {
  console.log(`\nDemo ready at ${url} (FIXTURE_MODE=${fixtureMode})`);
  exec(`start "" "${url}"`);
}

server.once('error', (error) => {
  console.error('Failed to start demo server:', error.message);
  process.exitCode = 1;
});

if (server.listening) {
  openDemo();
} else {
  server.once('listening', openDemo);
}
