const fs = require("fs");
const path = require("path");

// Paths
const envPath = path.join(__dirname, "../env/environments.json");
const pkgPath = path.join(__dirname, "../package.json");

// Read environment.json
if (!fs.existsSync(envPath)) {
  console.error("environments.json not found at:", envPath);
  process.exit(1);
}

const env = JSON.parse(fs.readFileSync(envPath, "utf8"));
const rawVersion = env?.common?.APP_VERSION;

if (!rawVersion) {
  console.error("APP_VERSION not found in environments.json");
  process.exit(1);
}

let version = rawVersion.toString().trim();
version = version.replace(/^v/i, "");
if (/^\d+\.\d+$/.test(version)) {
  version = `${version}.0`;
}

// Final validation (strict semver)
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`Invalid APP_VERSION format: ${rawVersion}`);
  process.exit(1);
}

// Read package.json
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
pkg.version = version;
// Write back
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));