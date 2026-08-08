const fs = require('fs');
const path = require('path');
const { app } = require('electron');

// Downloads go through the Nexus worker and the file hosts, so the app needs
// no credentials of its own - only the last used folder is remembered.
const DEFAULTS = {
  lastFolder: ''
};

function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function read() {
  try {
    const raw = fs.readFileSync(settingsPath(), 'utf8');
    return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULTS };
  }
}

function write(patch) {
  const merged = { ...read(), ...patch };
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

module.exports = { read, write, settingsPath };
