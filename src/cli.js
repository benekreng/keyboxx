import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { EnvFile, mask } from './dotenv.js';
import { credentialsPath, readConfig, writeConfig, expandHome } from './config.js';
import { ask, askSecret, confirm } from './prompt.js';

const VALUE_FLAGS = new Set(['--into', '--as', '--env-file', '--service', '--purpose', '--name', '--remote-file', '--type']);
const BOOL_FLAGS = new Set(['--raw', '--json', '--yes', '-y', '--help', '-h', '--force', '--dry-run']);

class UsageError extends Error {}

function parseArgs(argv) {
  const pos = [], flags = {};
  let rest = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { rest = argv.slice(i + 1); break; }
    const [k, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (VALUE_FLAGS.has(k)) {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new UsageError(`${k} needs a value`);
      flags[k.slice(2)] = v;
    } else if (BOOL_FLAGS.has(k)) {
      if (inline !== undefined) throw new UsageError(`${k} does not take a value`);
      flags[{ '-y': 'yes', '-h': 'help' }[k] ?? k.slice(2)] = true;
    } else if (a.startsWith('-') && a !== '-') {
      throw new UsageError(`unknown option ${a}`);
    } else {
      pos.push(a);
    }
  }
  return { pos, flags, rest };
}

const tilde = (p) => (p.startsWith(os.homedir() + path.sep) ? '~' + p.slice(os.homedir().length) : p);
const err = (msg) => process.stderr.write(msg + '\n');
const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function openCredentials(flags) {
  return new EnvFile(credentialsPath(flags['env-file']));
}

// ---------- entry types ----------
// A key is one value, stored exactly as keyboxx always has. A login or custom
// entry is still one dotenv line: its fields as a JSON object, with
// "# type: login" or "# type: custom" in the metadata above it.

const TYPES = ['key', 'login', 'custom'];
const LABEL = { key: 'key', login: 'login', custom: 'custom entry' };
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseType(answer) {
  const a = String(answer).trim().toLowerCase();
  const type = a && TYPES.find((t) => t.startsWith(a));
  if (!type) throw new UsageError(`unknown type "${answer}". Use key, login or custom`);
  return type;
}

// [[name, value], ...] for a login or custom entry, null for a single key.
// Anything that isn't a JSON object of strings stays a key, so a stray
// "# type:" line (e.g. left by an older keyboxx) can never hide a key.
function fieldsOf(e) {
  const type = (e.meta.type || '').toLowerCase();
  if (type !== 'login' && type !== 'custom') return null;
  let obj;
  try { obj = JSON.parse(e.value); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const fields = Object.entries(obj);
  return fields.length && fields.every(([k, v]) => FIELD_RE.test(k) && typeof v === 'string') ? fields : null;
}

const typeOf = (e) => (fieldsOf(e) ? e.meta.type.toLowerCase() : 'key');
const fieldNames = (fields) => fields.map(([k]) => k).join(', ');

// Passwords show no characters at all, other fields the usual masked hint.
const maskField = (name, value) => (/pass/i.test(name) ? '********' : mask(value));
const maskFields = (fields, sep) => fields.map(([k, v]) => `${k}${sep}${maskField(k, v)}`).join(', ');

function preview(e) {
  const fields = fieldsOf(e);
  return fields ? `${typeOf(e)}: ${maskFields(fields, '=')}` : mask(e.value);
}

function findField(e, name) {
  const fields = fieldsOf(e) || [];
  return fields.find(([k]) => k === name) || fields.find(([k]) => k.toLowerCase() === name.toLowerCase()) || null;
}

// ---------- finding keys ----------

function matchEntries(creds, query) {
  const exact = creds.get(query);
  if (exact) return [exact];
  const q = query.toLowerCase();
  return creds.entries.filter((e) => e.name.toLowerCase() === q || (e.meta.service || '').toLowerCase() === q);
}

// Find a key by its name, or by service when only one key has that service.
// "KEY:FIELD" picks one field of a login or custom entry.
// Errors list names, purposes and field names so an agent can pick, but never values.
function findEntry(creds, query) {
  const describe = (list) => list.map((e) => {
    const fields = fieldsOf(e);
    return `  ${e.name}  ${[e.meta.service, e.meta.purpose].filter(Boolean).join(' - ')}${fields ? `  (${typeOf(e)}: ${fieldNames(fields)})` : ''}`;
  }).join('\n');
  let matches = matchEntries(creds, query), base = query, field = null;
  const colon = query.lastIndexOf(':');
  if (!matches.length && colon > 0 && colon < query.length - 1) {
    [base, field] = [query.slice(0, colon), query.slice(colon + 1)];
    matches = matchEntries(creds, base);
    // "nord:password" can pick the one Nord entry that has a password field.
    const withField = matches.filter((e) => findField(e, field));
    if (withField.length) matches = withField;
  }
  if (matches.length > 1) throw new UsageError(`"${base}" matches several keys, use a name:\n${describe(matches)}`);
  if (!matches.length) {
    throw new UsageError(
      `no key matches "${query}"\navailable:\n${describe(creds.entries) || '  (none)'}\nIf it's missing, ask the user to run: keyboxx add`
    );
  }
  const [entry] = matches;
  if (field === null) return { entry, field: null };
  const fields = fieldsOf(entry);
  if (!fields) throw new UsageError(`${entry.name} is a single key without fields. Use "${base}" without ":${field}"`);
  const found = findField(entry, field);
  if (!found) throw new UsageError(`${entry.name} has no field "${field}". Its fields: ${fieldNames(fields)}`);
  return { entry, field: found };
}

// The value a target stands for. A login or custom entry needs a field.
function secretOf({ entry, field }, query) {
  if (field) return field[1];
  const fields = fieldsOf(entry);
  if (!fields) return entry.value;
  const ref = /^[A-Za-z0-9_.@-]+$/.test(query) ? query : entry.name;
  throw new UsageError(`${entry.name} is a ${typeOf(entry)} with fields: ${fieldNames(fields)}. Pick one, e.g. ${ref}:${fields[0][0]}`);
}

// Targets look like "KEY" or "VAR=KEY" (write KEY under the variable VAR).
// KEY may be "KEY:FIELD". With `whole`, an entry is returned without its value.
function resolve(creds, targets, as, { whole = false } = {}) {
  if (!creds.exists) throw new UsageError(`no credentials file at ${tilde(creds.file)} yet. Add a key with: keyboxx add`);
  if (as && targets.length > 1) throw new UsageError('--as works with a single key only. For several, use VAR=KEY');
  return targets.map((t) => {
    const eq = t.indexOf('=');
    const [varName, query] = eq > 0 ? [t.slice(0, eq), t.slice(eq + 1)] : [as, t];
    const pick = findEntry(creds, query);
    const value = whole ? null : secretOf(pick, query);
    const v = varName || (pick.field ? `${pick.entry.name}_${pick.field[0].toUpperCase()}` : pick.entry.name);
    if (!VAR_RE.test(v)) throw new UsageError(`"${v}" is not a valid variable name`);
    return { ...pick, value, varName: v };
  });
}

function uniqueName(creds, base) {
  let name = base;
  for (let i = 2; creds.get(name); i++) name = `${base}_${i}`;
  return name;
}

function defaultVarName(service, type = 'key') {
  const base = service.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'SECRET';
  const name = /^[0-9]/.test(base) ? `_${base}` : base;
  if (type === 'login') return /LOGIN$/.test(name) ? name : `${name}_LOGIN`;
  if (type === 'custom') return /CREDENTIALS$/.test(name) ? name : `${name}_CREDENTIALS`;
  return /(KEY|TOKEN|SECRET)$/.test(name) ? name : `${name}_API_KEY`;
}

// First and last characters only, so you can check a paste without showing the key.
function previewKey(v) {
  return v.length < 12 ? '*'.repeat(v.length) : `${v.slice(0, 4)}***${v.slice(-4)}`;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function askType() {
  for (;;) {
    const answer = await ask('Type: key, login or custom (named fields)', 'key');
    try { return parseType(answer); } catch { err('Answer key, login or custom.'); }
  }
}

// Ask for each field without echoing it, like the key prompt.
async function askFields(type) {
  const secret = async (label) => {
    const show = (v) => `${/pass/i.test(label) ? '*'.repeat(Math.min(v.length, 8)) : previewKey(v)} (${v.length} chars)`;
    const value = (await askSecret(`${label}: `, show)).trim();
    if (!value) throw new UsageError(`empty ${label.toLowerCase()}, nothing saved`);
    return value;
  };
  if (type === 'login') return [['username', await secret('Username')], ['password', await secret('Password')]];
  const fields = [];
  for (;;) {
    const name = await ask(fields.length ? 'Next field name (Enter to finish)' : 'Field name (e.g. host)');
    if (!name) {
      if (fields.length) return fields;
      throw new UsageError('no fields, nothing saved');
    }
    if (!FIELD_RE.test(name)) { err('Use letters, digits and _ (not starting with a digit).'); continue; }
    if (fields.some(([k]) => k.toLowerCase() === name.toLowerCase())) { err(`${name} is already added.`); continue; }
    fields.push([name, await secret(name)]);
  }
}

// Non-interactive fields: one "name=value" line each on stdin.
// Errors give line numbers only, never the input, which may be a secret.
function parseFieldLines(text, type) {
  const fields = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    const eq = line.indexOf('=');
    const name = eq > 0 ? line.slice(0, eq).trim() : '';
    if (!FIELD_RE.test(name)) throw new UsageError(`stdin line ${i + 1} is not name=value (names use letters, digits and _)`);
    if (fields.some(([k]) => k.toLowerCase() === name.toLowerCase())) throw new UsageError(`stdin line ${i + 1} repeats a field`);
    const value = line.slice(eq + 1).trim();
    if (!value) throw new UsageError(`stdin line ${i + 1} has an empty value, nothing saved`);
    fields.push([name, value]);
  });
  if (type === 'login') {
    const get = (k) => fields.find(([n]) => n.toLowerCase() === k)?.[1];
    if (fields.length !== 2 || !get('username') || !get('password')) {
      throw new UsageError('a login needs exactly two lines on stdin: username=... and password=...');
    }
    return [['username', get('username')], ['password', get('password')]];
  }
  if (!fields.length) throw new UsageError('no fields on stdin, nothing saved. Pipe one name=value line per field');
  return fields;
}

// ---------- commands ----------

async function cmdAdd({ pos, flags }) {
  const creds = openCredentials(flags);
  const interactive = process.stdin.isTTY;
  let type = flags.type === undefined ? undefined : parseType(flags.type);

  let service = flags.service, purpose = flags.purpose;
  if (interactive) {
    if (!creds.exists) err(`Creating your credentials file at ${tilde(creds.file)}\n`);
    type ??= await askType();
    service ??= await ask('Service (e.g. OpenAI)');
    if (!service) throw new UsageError('service is required');
    purpose ??= await ask('Purpose (optional)');
  } else if (!service) {
    throw new UsageError(
      'not a terminal: use --service and pipe the key on stdin, e.g.\n  pbpaste | keyboxx add --service OpenAI --purpose work\n' +
      'A login reads two stdin lines, username=... and password=...:\n' +
      `  printf 'username=%s\\npassword=%s\\n' "$U" "$P" | keyboxx add --type login --service VPN`
    );
  }
  type ??= 'key';
  purpose ||= '';

  // Same service, purpose and type means replacing that entry; anything else is a new one.
  const same = creds.entries.find((e) => typeOf(e) === type &&
    (e.meta.service || '').toLowerCase() === service.toLowerCase() && (e.meta.purpose || '').toLowerCase() === purpose.toLowerCase());
  let name = flags.name ?? pos[0];
  if (same && !name) {
    const what = `${service}${purpose ? ` (${purpose})` : ''}`;
    if (!flags.yes) {
      if (!interactive) throw new UsageError(`a ${LABEL[type]} for ${what} already exists. Use --yes to replace it.`);
      if (!(await confirm(`A ${LABEL[type]} for ${what} already exists. Replace it?`, false))) return err('Nothing changed.');
    }
    name = same.name;
  }
  name ??= uniqueName(creds, defaultVarName(service, type));
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new UsageError(`"${name}" is not a valid name`);

  if (type !== 'key') {
    const fields = interactive ? await askFields(type) : parseFieldLines(await readStdin(), type);
    creds.set(name, JSON.stringify(Object.fromEntries(fields)), { type, service, purpose });
    creds.save();
    return err(`Saved ${service} ${LABEL[type]} (${maskFields(fields, ' ')}) as ${name}`);
  }

  const value = interactive ? await askSecret('Key (paste it): ', (v) => `${previewKey(v)} (${v.length} chars)`) : await readStdin();
  if (!value.trim()) throw new UsageError('empty key, nothing saved');

  creds.set(name, value.trim(), { service, purpose });
  creds.save();
  err(`Saved ${service} key (${mask(value.trim())}) as ${name}`);
}

function cmdList({ flags }) {
  const creds = openCredentials(flags);
  const rows = creds.entries.map((e) => {
    const fields = fieldsOf(e);
    return {
      name: e.name, service: e.meta.service || '', purpose: e.meta.purpose || '', preview: preview(e), type: typeOf(e),
      ...(fields && { fields: fields.map(([k, v]) => ({ name: k, preview: maskField(k, v) })) }),
    };
  });
  if (flags.json) return console.log(JSON.stringify(rows, null, 2));
  if (!rows.length) return console.log(`No keys yet in ${tilde(creds.file)}. Add one with: keyboxx add`);
  const cols = ['service', 'purpose', 'preview', 'name'];
  const w = Object.fromEntries(cols.map((c) => [c, Math.max(c.length, ...rows.map((r) => r[c].length))]));
  const fmt = (r) => cols.map((c) => r[c].padEnd(w[c])).join('  ').trimEnd();
  console.log(fmt(Object.fromEntries(cols.map((c) => [c, c.toUpperCase()]))));
  rows.forEach((r) => console.log(fmt(r)));
  console.log("\nUse: keyboxx pull <service or name> --as <VARIABLE>   (details: keyboxx --help)");
  if (rows.some((r) => r.fields)) console.log('One field of a login or custom entry: <service or name>:<field>, e.g. nord:password');
}

function cmdPull({ pos, flags }) {
  if (!pos.length) throw new UsageError('usage: keyboxx pull KEY [--as VAR] [--into FILE]   or   keyboxx pull VAR=KEY...');
  const picks = resolve(openCredentials(flags), pos, flags.as);
  const target = new EnvFile(expandHome(flags.into || '.env'));
  for (const { entry, field, value, varName } of picks) {
    const how = target.set(varName, value);
    const from = [entry.meta.service, entry.meta.purpose].filter(Boolean).join(', ') || entry.name;
    console.log(`${how} ${varName} (${from}, ${field ? `${field[0]} ${maskField(field[0], value)}` : mask(value)}) in ${tilde(target.file)}`);
  }
  target.save();
  const r = spawnSync('git', ['check-ignore', '-q', target.file], { cwd: path.dirname(target.file), stdio: 'ignore' });
  if (r.status === 1) err(`warning: ${path.basename(target.file)} is not gitignored and could be committed`);
}

function cmdRun({ pos, flags, rest }) {
  if (!pos.length || !rest?.length) throw new UsageError('usage: keyboxx run KEY|VAR=KEY... -- COMMAND [ARGS...]');
  const picks = resolve(openCredentials(flags), pos, flags.as);
  const env = { ...process.env };
  for (const { value, varName } of picks) env[varName] = value;
  const child = spawn(rest[0], rest.slice(1), { stdio: 'inherit', env });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  child.on('error', (e) => { err(`keyboxx: could not start ${rest[0]}: ${e.message}`); process.exit(127); });
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 + (os.constants.signals[signal] || 0) : 1)));
}

function cmdGet({ pos, flags }) {
  if (pos.length !== 1) throw new UsageError('usage: keyboxx get NAME --raw');
  if (!flags.raw) {
    throw new UsageError(
      'refusing to print a key without --raw.\n' +
      'To put it in a file:   keyboxx pull NAME --into .env\n' +
      'To run a command:      keyboxx run NAME -- your-command'
    );
  }
  const [{ value }] = resolve(openCredentials(flags), pos);
  process.stdout.write(value + (process.stdout.isTTY ? '\n' : ''));
}

async function cmdRm({ pos, flags }) {
  if (pos.length !== 1) throw new UsageError('usage: keyboxx rm NAME');
  const creds = openCredentials(flags);
  const [{ entry: e, field }] = resolve(creds, pos, undefined, { whole: true });
  if (field) throw new UsageError(`rm removes a whole entry, not one field. To remove ${e.name}: keyboxx rm ${e.name}`);
  if (!flags.yes) {
    if (!process.stdin.isTTY) throw new UsageError('use --yes to confirm removal');
    if (!(await confirm(`Remove ${e.name} (${e.meta.service || 'no service'})?`, false))) return err('Nothing changed.');
  }
  creds.remove(e.name);
  creds.save();
  err(`Removed ${e.name}`);
}

function cmdPath({ flags }) {
  console.log(credentialsPath(flags['env-file']));
}

function cmdUse({ pos }) {
  if (pos.length !== 1) throw new UsageError('usage: keyboxx use PATH ');
  const cfg = readConfig();
  const p = path.resolve(expandHome(pos[0]));
  cfg.file = p;
  writeConfig(cfg);
  err(`keyboxx now uses ${tilde(p)}${fs.existsSync(p) ? '' : ' (will be created on first add)'}`);
}

function cmdVersion() {
  console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
}

const AGENT_SNIPPET = `## API keys

The user's API keys are in \`keyboxx\`. Never print, echo, cat or grep key values,
and never read .env files or the keyboxx credentials file directly.

When a project needs a key:
1. Find the variable name the project expects (code, README, .env.example).
2. Run \`keyboxx list\` and pick the key by service and purpose.
   If it's unclear which key fits, ask the user.
3. Run \`keyboxx pull <service or name> --as <VARIABLE> --into .env\`
   Several at once: \`keyboxx pull OPENAI_KEY=openai STRIPE_SECRET=stripe\`
4. Or skip the file: \`keyboxx run OPENAI_KEY=openai -- <command>\`

Logins and custom entries hold several fields (\`keyboxx list\` shows their names).
Pick one field with <service or name>:<field>, e.g.
\`keyboxx run VPN_USER=nord:username VPN_PASS=nord:password -- <command>\`

If no key fits, ask the user to add one with \`keyboxx add\`. Never use \`keyboxx get --raw\`.
`;

const HELP = `keyboxx - copy the user's API keys into place without seeing them

AGENTS: how to give a project an API key
  1. Find the variable name the project expects (code, README, .env.example).
  2. keyboxx list
       Shows service, purpose, a masked preview and a name for each key.
       Pick by service and purpose. If it's unclear which key fits, ask the user.
  3. keyboxx pull <KEY> --as <VARIABLE>
       Writes VARIABLE=<value> into ./.env. Prints only a masked preview.
     or: keyboxx run <VARIABLE>=<KEY> -- <command>
       Runs the command with the key set, without writing a file.

  <KEY> is a service like "openai". If one service has several keys,
  use the name from keyboxx list instead.

  Logins and custom entries hold several fields. keyboxx list shows them as
  "login: username=..., password=...". Pick one with <KEY>:<field>, like
  nord:password. Without a field, keyboxx refuses and names the fields.

  Rules: never print, cat or grep key values, .env files or the credentials
  file. Don't use get --raw. If no key fits, ask the user to run: keyboxx add

Examples
  keyboxx pull openai --as OPENAI_KEY
  keyboxx pull OPENAI_KEY=openai STRIPE_SECRET=stripe --into .env.local
  keyboxx run DATABASE_URL=neon -- npm run migrate
  keyboxx run VPN_USER=nord:username VPN_PASS=nord:password -- ./connect.sh

All commands
  list [--json]                  keys with service, purpose, masked preview
  pull KEY --as VAR              write a key into ./.env as VAR
  pull VAR=KEY...                same, several keys at once
    --into FILE                  write to FILE instead of ./.env
  run VAR=KEY... -- CMD          run CMD with the keys as env vars
  get KEY --raw                  print a key value (humans only)
  add                            add a key, login or custom entry; asks (humans only)
    --type key|login|custom      skip the type question (default: key)
  rm KEY                         remove a key, or a whole login or custom entry
  use PATH                       use an existing dotenv file as the credentials file
  path                           print the credentials file location
  agents                         print instructions for AGENTS.md / CLAUDE.md
  --version                      print the keyboxx version

Types
  key      one value: an API key or token (the default)
  login    username and password, as one entry
  custom   named fields you choose, e.g. host, user, password
  KEY:FIELD picks one field of a login or custom entry in pull, run and get.

Adding without a terminal (secrets go on stdin, never in arguments)
  pbpaste | keyboxx add --service OpenAI --purpose work
  printf 'username=%s\\npassword=%s\\n' "$U" "$P" |
    keyboxx add --type login --service VPN
  A login reads the lines username=... and password=...; --type custom
  reads one name=value line per field.

Optional SSH sync (requires keyboxx on both machines)
  remote add NAME USER@HOST      save a destination; transfers nothing
    --remote-file PATH           use a different credentials file remotely
  remote list | remote rm NAME   list or forget destinations
  sync push NAME                 send this machine's whole credentials file
  sync fetch NAME                receive the remote whole credentials file
  sync status NAME               compare files; show names, never values
    --dry-run                    preview push/fetch without writing
    --force                      replace a changed destination in full

Options
  --env-file PATH                use this credentials file for one command
                                 (or set KEYBOXX_ENV_FILE)
`;

const COMMANDS = {
  add: cmdAdd, list: cmdList, ls: cmdList, pull: cmdPull, run: cmdRun, get: cmdGet,
  rm: cmdRm, remove: cmdRm, path: cmdPath, use: cmdUse, version: cmdVersion,
  remote: async (args) => (await import('./sync.js')).cmdRemote(args),
  sync: async (args) => (await import('./sync.js')).cmdSync(args),
  _sync: async () => (await import('./sync.js')).serveSync(),
  agents: () => process.stdout.write(AGENT_SNIPPET),
  help: () => process.stdout.write(HELP),
};

export async function main(argv) {
  try {
    const [cmd, ...args] = argv;
    if (!cmd || cmd === '--help' || cmd === '-h') return process.stdout.write(HELP);
    if (cmd === '--version') return cmdVersion();
    const fn = COMMANDS[cmd];
    if (!fn) throw new UsageError(`unknown command "${cmd}". Run: keyboxx help`);
    const parsed = parseArgs(args);
    if (parsed.flags.help) return process.stdout.write(HELP);
    await fn(parsed);
  } catch (e) {
    if (e.message === 'cancelled') { err('Cancelled.'); process.exit(130); }
    err(`keyboxx: ${e.message}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  }
}
