# DMS Desktop Client - Environment Configuration

## Quick Start

To run the app with a specific environment (e.g., **QA**):

**Option 1: Edit one file (simplest)**
```json
// env/active.json
{
  "NODE_ENV": "qa"
}
```
Then run: `npm run start`

**Option 2: Use npm script**
```bash
npm run start:qa
```

**Option 3: Set shell variable**
```powershell
$env:NODE_ENV = 'qa'
npm run start
```

---

## Environment Structure

### Available Environments

- **dev** → DEV endpoints
- **live** → LIVE/PRODUCTION endpoints  
- **qa** → QA endpoints
- **mdms** → MDMS endpoints

### Configuration Files

All environments are defined in a **single file**:

```
env/
├── environments.json       # ⭐ All 4 environments + shared config
├── active.json             # Local override (gitignored)
└── (per-env files removed)
```

### What's in `env/environments.json`

```json
{
  "common": {
    "APP_VERSION": "V1.0",
    "COMPANY_ID": "91",
    "DEBUG": true,
    "API_VERSION": "v1",
    "APP_BUILD": "client-build",
    "MIGRATION_FAILURE_EMAIL_TO": "alerts@yourcompany.com",
    "MIGRATION_FAILURE_EMAIL_CC": "it-team@yourcompany.com"
  },
  "dev": {
    "DMS_SERVICE_URL": "https://www.officeinfosystems.com/SSODMSService/api/",
    "SSO_SERVICE_URL": "https://www.officeinfosystems.com/SSOAPI/api/"
  },
  "live": {
    "DMS_SERVICE_URL": "https://www.officeinfosystems.com/OISDMSAPI/api/",
    "SSO_SERVICE_URL": "https://www.officeinfosystems.com/OISSSOAPI/api/"
  },
  "qa": {
    "DMS_SERVICE_URL": "https://www.nexaois.com/DMSAPI/api/",
    "SSO_SERVICE_URL": "https://www.nexaois.com/SSOQAAPI/api/"
  },
  "mdms": {
    "DMS_SERVICE_URL": "https://www.nexavault.net/MDMSService/api/",
    "SSO_SERVICE_URL": "https://www.nexavault.net/SSOMDMSAPI/api/"
  }
}
```

### Migration Failure Email Recipient

When running **Selection Mode = Migration**, if folder/file migration ends with failures, the app can send an SMTP email.

Configure the recipient using either:
- `MIGRATION_FAILURE_EMAIL_TO` in `env/environments.json` (recommended), or
- the OS environment variable `MIGRATION_FAILURE_EMAIL_TO` before launching the app.

Optional:
- `MIGRATION_FAILURE_EMAIL_CC` in `env/environments.json` (or OS env var) for CC recipients.

Notes:
- You can provide **multiple email addresses** by separating them with commas or semicolons.
  - Example: `"a@x.com, b@y.com"` or `"a@x.com; b@y.com"`

**How it works:**
- `common` values are shared across all environments (merged into each).
- Each environment block (dev, live, qa, mdms) has its own `DMS_SERVICE_URL` and `SSO_SERVICE_URL`.
- When you select an environment, the config loader merges `common` + that environment's values.

---

## How Environment Selection Works

```
┌─────────────────────────────────────────────────────────┐
│ 1. User/CI selects environment via:                     │
│    • env/active.json (easiest for local dev)            │
│    • NODE_ENV variable (for CI/CD)                      │
│    • npm script (npm run start:qa)                       │
└─────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────┐
│ 2. config.js reads choice                               │
│    (priority: active.json > NODE_ENV > "local")         │
└─────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────┐
│ 3. config.js loads env/environments.json                │
│    and merges: common + selected_env                    │
└─────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────┐
│ 4. apiBase.js reads DMS_SERVICE_URL/SSO_SERVICE_URL     │
│    from merged config                                   │
└─────────────────────────────────────────────────────────┘
                           ↓
┌─────────────────────────────────────────────────────────┐
│ 5. All code uses apiBase.getDmsBase()/getSsoBase()      │
│    OR window.apiBase.* in renderer                      │
│    (no hard-coded URLs anywhere)                        │
└─────────────────────────────────────────────────────────┘
```

---

## Usage Examples

### Running Different Environments

| Environment | Method 1 (File) | Method 2 (Script) | Method 3 (Shell) |
|---|---|---|---|
| **DEV** | `env/active.json`: `{ "NODE_ENV": "dev" }` | `npm run start:dev` | `$env:NODE_ENV = 'dev'; npm run start` |
| **LIVE** | `env/active.json`: `{ "NODE_ENV": "live" }` | `npm run start:live` | `$env:NODE_ENV = 'live'; npm run start` |
| **QA** | `env/active.json`: `{ "NODE_ENV": "qa" }` | `npm run start:qa` | `$env:NODE_ENV = 'qa'; npm run start` |
| **MDMS** | `env/active.json`: `{ "NODE_ENV": "mdms" }` | `npm run start:mdms` | `$env:NODE_ENV = 'mdms'; npm run start` |

### Verifying the Correct Environment is Loaded

When running with `DEBUG: true` (enabled in `common`), check the console:

```
🔧 Loaded qa configuration from env/environments.json: {
  APP_VERSION: 'V1.0',
  COMPANY_ID: '91',
  DEBUG: true,
  API_VERSION: 'v1',
  APP_BUILD: 'client-build',
  DMS_SERVICE_URL: 'https://www.nexaois.com/DMSAPI/api',
  SSO_SERVICE_URL: 'https://www.nexaois.com/SSOQAAPI/api',
  ENVIRONMENT: 'qa'
}
```

✅ If you see the correct URLs, the environment is properly configured.

---

## Code Usage

### In Main Process (Node.js)

```javascript
const config = require('./src/config/config');
const apiBase = require('./src/config/apiBase');

// Get config values
const dmsUrl = config.get('DMS_SERVICE_URL');
const ssoUrl = config.get('SSO_SERVICE_URL');

// Or use the helper functions
const dmsBase = apiBase.getDmsBase();
const ssoBase = apiBase.getSsoBase();

// Check environment
if (config.get('ENVIRONMENT') === 'qa') {
}
```

### In Renderer Process (Browser/IPC)

```javascript
// Access via preload bridge
const dmsBase = window.apiBase.getDmsBase();
const ssoBase = window.apiBase.getSsoBase();

// Make API calls using these URLs
const response = await fetch(`${dmsBase}/endpoint`, { ... });
```

---

## Security & Best Practices

- ✅ **All base URLs are in `env/environments.json`** (single source of truth)
- ✅ **No hard-coded URLs in code** (checked: renderer, main process, utils)
- ✅ **`env/active.json` is gitignored** (local overrides stay private)
- ✅ **Startup validation** (app exits if required URLs are missing)
- ✅ **Debug logging** (when `DEBUG: true`, see which URLs were loaded)

### Adding Secrets (Optional)

If you need per-environment secrets (tokens, API keys), add them to `env/environments.json`:

```json
{
  "common": { ... },
  "qa": {
    "DMS_SERVICE_URL": "...",
    "SSO_SERVICE_URL": "...",
    "AUTH_TOKEN": "your-qa-token"
  }
}
```

Then access via `config.get('AUTH_TOKEN')`.

⚠️ **Never commit secrets to git.** Use `.gitignore` or environment variables for CI/CD.

---

## Adding a New Environment

1. Add a new block to `env/environments.json`:
   ```json
   {
     "staging": {
       "DMS_SERVICE_URL": "https://staging.example.com/dms/api/",
       "SSO_SERVICE_URL": "https://staging.example.com/sso/api/"
     }
   }
   ```

2. Add an npm script to `package.json`:
   ```json
   {
     "start:staging": "set NODE_ENV=staging && electron ."
   }
   ```

3. Run: `npm run start:staging`

---

## Troubleshooting

### "No configuration file found" Error
- Check that `env/environments.json` exists.
- Verify the file is valid JSON (no syntax errors).
- Ensure your selected environment key (dev/live/qa/mdms) is spelled correctly.

### URLs are `null` or undefined
- Check console logs for: `[apiBase] getDmsBase: no DMS_SERVICE_URL configured`
- Ensure `env/environments.json` has the `DMS_SERVICE_URL` and `SSO_SERVICE_URL` keys.
- Verify the correct environment is selected in `env/active.json` or via `NODE_ENV`.

### Build fails silently
- Check that `main.js` validation passes (look for "Configuration error" dialog).
- All required base URLs must be present before the app initializes.

---

## Summary

| Task | File | Command |
|---|---|---|
| Switch to QA | Edit `env/active.json` | `{ "NODE_ENV": "qa" }` then `npm run start` |
| Switch to LIVE | Edit `env/active.json` | `{ "NODE_ENV": "live" }` then `npm run start` |
| See all endpoints | View `env/environments.json` | Check `dev`, `live`, `qa`, `mdms` blocks |
| Add new env | Edit `env/environments.json` + `package.json` | Add env block + npm script |
| Access URLs in code | Use `apiBase.getDmsBase()` or `config.get()` | No hard-coded URLs |