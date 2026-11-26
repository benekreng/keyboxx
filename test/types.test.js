import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse } from '../src/dotenv.js';

const cli = fileURLToPath(new URL('../bin/keyboxx.js', import.meta.url));

// keyboxx 0.1.0 wrote OLD_FILE for OLD_ADDS (made-up values) and printed OLD_LIST.
const OLD_ADDS = [
  [['--service', 'OpenAI', '--purpose', 'work'], 'test-openai-value-0001'],
  [['--service', 'Example VPN', '--name', 'EXAMPLE_VPN_username'], 'alice-test-user\n'],
  [['--service', 'Example VPN', '--name', 'EXAMPLE_VPN_password'], 'not-a-real-pass\n'],
  [['--service', 'Quote Test', '--purpose', 'odd chars'], "it's a test value with spaces"],
  [['--service', 'Google SA', '--purpose', 'json'], '{"type":"service_account","project_id":"test-project"}'],
  [['--service', 'Tiny'], 'short'],
];
const OLD_FILE = `# service: OpenAI
# purpose: work
OPENAI_API_KEY=test-openai-value-0001

# service: Example VPN
EXAMPLE_VPN_username=alice-test-user

# service: Example VPN
EXAMPLE_VPN_password=not-a-real-pass

# service: Quote Test
# purpose: odd chars
QUOTE_TEST_API_KEY="it's a test value with spaces"

# service: Google SA
# purpose: json
GOOGLE_SA_API_KEY='{"type":"service_account","project_id":"test-project"}'

# service: Tiny
TINY_API_KEY=short
`;
const OLD_LIST = `SERVICE      PURPOSE    PREVIEW     NAME
OpenAI       work       tes***0001  OPENAI_API_KEY
Example VPN             ali***user  EXAMPLE_VPN_username
Example VPN             not***pass  EXAMPLE_VPN_password
Quote Test   odd chars  it'***aces  QUOTE_TEST_API_KEY
Google SA    json       {"t***ct"}  GOOGLE_SA_API_KEY
Tiny                    *****       TINY_API_KEY

Use: keyboxx pull <service or name> --as <VARIABLE>   (details: keyboxx --help)
`;
const OLD_JSON = [
  { name: 'OPENAI_API_KEY', service: 'OpenAI', purpose: 'work', preview: 'tes***0001' },
  { name: 'EXAMPLE_VPN_username', service: 'Example VPN', purpose: '', preview: 'ali***user' },
  { name: 'EXAMPLE_VPN_password', service: 'Example VPN', purpose: '', preview: 'not***pass' },
  { name: 'QUOTE_TEST_API_KEY', service: 'Quote Test', purpose: 'odd chars', preview: "it'***aces" },
  { name: 'GOOGLE_SA_API_KEY', service: 'Google SA', purpose: 'json', preview: '{"t***ct"}' },
  { name: 'TINY_API_KEY', service: 'Tiny', purpose: '', preview: '*****' },
];

const LOGIN = 'username=alice@example.test\npassword=test-login-pass-0001\n';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyboxx-types-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'credentials.env');
  const env = { ...process.env, KEYBOXX_HOME: path.join(dir, 'home'), KEYBOXX_ENV_FILE: file };
  const run = (args, input = '') => spawnSync(process.execPath, [cli, ...args], { input, env, cwd: dir, encoding: 'utf8', timeout: 10_000 });
  const ok = (args, input) => {
    const r = run(args, input);
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
  const fail = (args, input) => {
    const r = run(args, input);
    assert.equal(r.status, 2, r.stderr);
    return r;
  };
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  return { dir, file, env, run, ok, fail, read };
}

const noSecrets = (text, ...secrets) => secrets.forEach((s) => assert.ok(!text.includes(s), 'output contains a secret'));

test('single keys are added, listed, read, pulled and run exactly as in 0.1.0', (t) => {
  const f = fixture(t);
  for (const [args, input] of OLD_ADDS) f.ok(['add', ...args], input);
  assert.equal(fs.readFileSync(f.file, 'utf8'), OLD_FILE);
  assert.equal(f.ok(['list']).stdout, OLD_LIST);
  const rows = JSON.parse(f.ok(['list', '--json']).stdout);
  assert.deepEqual(rows.map(({ name, service, purpose, preview }) => ({ name, service, purpose, preview })), OLD_JSON);
  assert.ok(rows.every((r) => r.type === 'key' && !('fields' in r)));
  assert.equal(f.ok(['get', 'quote test', '--raw']).stdout, "it's a test value with spaces");
  assert.equal(f.ok(['get', 'google sa', '--raw']).stdout, '{"type":"service_account","project_id":"test-project"}');
  assert.match(f.fail(['add', '--service', 'openai', '--purpose', 'work'], 'x').stderr, /a key for openai \(work\) already exists\. Use --yes/);
  f.ok(['add', '--service', 'OpenAI', '--purpose', 'work', '--yes'], 'test-openai-value-0002\n');
  assert.equal(f.ok(['get', 'OPENAI_API_KEY', '--raw']).stdout, 'test-openai-value-0002');
  const pulled = f.ok(['pull', 'openai', '--as', 'PROJECT_KEY', '--into', 'project.env']);
  assert.match(pulled.stdout, /^added PROJECT_KEY \(OpenAI, work, tes\*\*\*0002\) in /);
  assert.equal(f.read('project.env'), 'PROJECT_KEY=test-openai-value-0002\n');
  f.ok(['run', 'K=openai', 'T=tiny', '--', process.execPath, '-e', 'process.exit(process.env.K === "test-openai-value-0002" && process.env.T === "short" ? 0 : 1)']);
  assert.match(f.fail(['get', 'example vpn', '--raw']).stderr, /"example vpn" matches several keys, use a name/);
  f.ok(['rm', 'tiny', '--yes']);
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes('TINY_API_KEY'));
});

test('a 0.1.0 file is read as is, and adding or removing a login leaves its lines untouched', (t) => {
  const f = fixture(t);
  const original = OLD_FILE + '# a hand-written comment\nexport EXPORTED_KEY=test-exported-value\n';
  fs.writeFileSync(f.file, original);
  assert.equal(JSON.parse(f.ok(['list', '--json']).stdout).length, 7);
  f.ok(['add', '--type', 'login', '--service', 'Example VPN', '--purpose', 'personal'], 'username=test-user\npassword=test-pass-value\n');
  const text = fs.readFileSync(f.file, 'utf8');
  assert.equal(text, original +
    `\n# type: login\n# service: Example VPN\n# purpose: personal\nEXAMPLE_VPN_LOGIN='{"username":"test-user","password":"test-pass-value"}'\n`);
  parse(text, { strict: true }); // sync (also in 0.1.0) accepts the file
  assert.equal(f.ok(['get', 'EXPORTED_KEY', '--raw']).stdout, 'test-exported-value');
  f.ok(['rm', 'EXAMPLE_VPN_LOGIN', '--yes']);
  assert.equal(fs.readFileSync(f.file, 'utf8'), original);
});

test('a login is one entry: one list line, fields for get, pull and run, one rm', (t) => {
  const f = fixture(t);
  f.ok(['add', '--service', 'Example VPN', '--purpose', 'personal'], 'test-vpn-api-key-0001');
  const saved = f.ok(['add', '--type', 'login', '--service', 'Example VPN', '--purpose', 'personal'], LOGIN);
  assert.match(saved.stderr, /^Saved Example VPN login \(username ali\*\*\*test, password \*{8}\) as EXAMPLE_VPN_LOGIN\n$/);

  const list = f.ok(['list']).stdout;
  noSecrets(list, 'alice@example.test', 'test-login-pass');
  const lines = list.split('\n').filter((l) => l.includes('EXAMPLE_VPN_LOGIN'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^Example VPN +personal +login: username=ali\*\*\*test, password=\*{8} +EXAMPLE_VPN_LOGIN$/);
  assert.match(list, /<service or name>:<field>/);
  const json = f.ok(['list', '--json']).stdout;
  noSecrets(json, 'alice@example.test', 'test-login-pass');
  assert.deepEqual(JSON.parse(json).find((r) => r.name === 'EXAMPLE_VPN_LOGIN'), {
    name: 'EXAMPLE_VPN_LOGIN', service: 'Example VPN', purpose: 'personal',
    preview: 'login: username=ali***test, password=********', type: 'login',
    fields: [{ name: 'username', preview: 'ali***test' }, { name: 'password', preview: '********' }],
  });

  // The service is shared with a key; ":field" picks the entry that has the field.
  assert.equal(f.ok(['get', 'example vpn:username', '--raw']).stdout, 'alice@example.test');
  assert.equal(f.ok(['get', 'EXAMPLE_VPN_LOGIN:PASSWORD', '--raw']).stdout, 'test-login-pass-0001');
  assert.equal(f.ok(['get', 'EXAMPLE_VPN_API_KEY', '--raw']).stdout, 'test-vpn-api-key-0001');

  const pulled = f.ok(['pull', 'VPN_USER=example vpn:username', 'VPN_PASS=EXAMPLE_VPN_LOGIN:password', '--into', 'project.env']);
  noSecrets(pulled.stdout + pulled.stderr, 'alice@example.test', 'test-login-pass');
  assert.match(pulled.stdout, /added VPN_PASS \(Example VPN, personal, password \*{8}\)/);
  assert.equal(f.read('project.env'), 'VPN_USER=alice@example.test\nVPN_PASS=test-login-pass-0001\n');
  f.ok(['pull', 'EXAMPLE_VPN_LOGIN:password', '--into', 'default.env']);
  assert.equal(f.read('default.env'), 'EXAMPLE_VPN_LOGIN_PASSWORD=test-login-pass-0001\n');
  f.ok(['pull', 'EXAMPLE_VPN_LOGIN:username', '--as', 'ONLY_USER', '--into', 'as.env']);
  assert.equal(f.read('as.env'), 'ONLY_USER=alice@example.test\n');
  const ran = f.ok(['run', 'U=EXAMPLE_VPN_LOGIN:username', 'P=EXAMPLE_VPN_LOGIN:password', '--', process.execPath, '-e',
    'process.exit(process.env.U === "alice@example.test" && process.env.P === "test-login-pass-0001" ? 0 : 1)']);
  assert.equal(ran.stdout, '');

  assert.match(f.fail(['rm', 'EXAMPLE_VPN_LOGIN:password', '--yes']).stderr, /rm removes a whole entry/);
  f.ok(['rm', 'EXAMPLE_VPN_LOGIN', '--yes']);
  const rows = JSON.parse(f.ok(['list', '--json']).stdout);
  assert.deepEqual(rows.map((r) => r.name), ['EXAMPLE_VPN_API_KEY']);
  const text = fs.readFileSync(f.file, 'utf8');
  noSecrets(text, 'alice@example.test', 'test-login-pass', '# type');
});

test('custom entries keep named fields; stdin lines tolerate spaces, CRLF and = in values', (t) => {
  const f = fixture(t);
  const saved = f.ok(['add', '--type', 'custom', '--service', 'Example DB', '--purpose', 'staging'],
    'host = db.example.test\r\nuser=app\r\n\r\ndb_password=test=pass=with=equals\r\n');
  assert.match(saved.stderr, /Saved Example DB custom entry \(host db\.\*\*\*test, user \*\*\*, db_password \*{8}\) as EXAMPLE_DB_CREDENTIALS/);
  const row = JSON.parse(f.ok(['list', '--json']).stdout)[0];
  assert.equal(row.type, 'custom');
  assert.equal(row.preview, 'custom: host=db.***test, user=***, db_password=********');
  assert.deepEqual(row.fields.map((x) => x.name), ['host', 'user', 'db_password']);
  assert.equal(f.ok(['get', 'example db:HOST', '--raw']).stdout, 'db.example.test');
  assert.equal(f.ok(['get', 'example db:db_password', '--raw']).stdout, 'test=pass=with=equals');
  f.ok(['pull', 'example db:user', '--into', 'project.env']);
  assert.equal(f.read('project.env'), 'EXAMPLE_DB_CREDENTIALS_USER=app\n');
});

test('an entry with fields is refused without one; errors name fields, never values', (t) => {
  const f = fixture(t);
  f.ok(['add', '--service', 'Example', '--purpose', 'api'], 'test-plain-key-0001');
  f.ok(['add', '--type', 'login', '--service', 'Example VPN'], LOGIN);
  const outputs = [];
  for (const args of [['get', 'example vpn', '--raw'], ['pull', 'example vpn', '--as', 'X', '--into', 'never.env'],
    ['run', 'X=example vpn', '--', process.execPath, '-e', 'process.exit(0)']]) {
    const r = f.fail(args);
    assert.match(r.stderr, /EXAMPLE_VPN_LOGIN is a login with fields: username, password\. Pick one, e\.g\. EXAMPLE_VPN_LOGIN:username/);
    outputs.push(r.stdout + r.stderr);
  }
  assert.equal(fs.existsSync(path.join(f.dir, 'never.env')), false);
  assert.match(f.fail(['get', 'EXAMPLE_VPN_LOGIN', '--raw']).stderr, /Pick one, e\.g\. EXAMPLE_VPN_LOGIN:username/);
  const single = f.fail(['get', 'example:password', '--raw']);
  assert.match(single.stderr, /EXAMPLE_API_KEY is a single key without fields/);
  const missing = f.fail(['pull', 'example vpn:token']);
  assert.match(missing.stderr, /EXAMPLE_VPN_LOGIN has no field "token"\. Its fields: username, password/);
  const unknown = f.fail(['get', 'nothing:here', '--raw']);
  assert.match(unknown.stderr, /no key matches "nothing:here"[\s\S]*EXAMPLE_VPN_LOGIN  Example VPN  \(login: username, password\)/);
  noSecrets([...outputs, single.stderr, missing.stderr, unknown.stderr].join(''), 'alice@example.test', 'test-login-pass', 'test-plain-key');
});

test('non-interactive input for logins and custom entries is validated without echoing it', (t) => {
  const f = fixture(t);
  for (const [type, input, message] of [
    ['login', 'test-leak-bare-value\n', /stdin line 1 is not name=value/],
    ['login', 'test-leak-x=test-leak-y\n', /stdin line 1 is not name=value/],
    ['login', 'username=test-leak-user\n', /a login needs exactly two lines/],
    ['login', 'username=test-leak-user\npassword=test-leak-pass\nextra=test-leak-x\n', /a login needs exactly two lines/],
    ['login', 'username=test-leak-user\npassword=  \n', /stdin line 2 has an empty value/],
    ['login', 'username=test-leak-a\nUSERNAME=test-leak-b\npassword=test-leak-c\n', /stdin line 2 repeats a field/],
    ['custom', '\n\n', /no fields on stdin/],
    ['custom', '1st=test-leak-value\n', /stdin line 1 is not name=value/],
  ]) {
    const r = f.fail(['add', '--type', type, '--service', 'Example'], input);
    assert.match(r.stderr, message);
    noSecrets(r.stdout + r.stderr, 'test-leak');
  }
  assert.match(f.fail(['add', '--type', 'card', '--service', 'Example'], 'x').stderr, /unknown type "card"\. Use key, login or custom/);
  assert.match(f.fail(['add'], LOGIN).stderr, /pbpaste \| keyboxx add --service OpenAI --purpose work\n[\s\S]*--type login/);
  assert.equal(fs.existsSync(f.file), false);
  // Explicit --type key is the default path.
  f.ok(['add', '--type', 'key', '--service', 'Example'], 'test-typed-key-0001');
  assert.equal(f.ok(['get', 'example', '--raw']).stdout, 'test-typed-key-0001');
});

test('replacing needs the same service, purpose and type', (t) => {
  const f = fixture(t);
  f.ok(['add', '--type', 'login', '--service', 'Example', '--purpose', 'work'], LOGIN);
  assert.match(f.fail(['add', '--type', 'login', '--service', 'example', '--purpose', 'WORK'], LOGIN).stderr,
    /a login for example \(WORK\) already exists\. Use --yes to replace it\./);
  f.ok(['add', '--type', 'login', '--service', 'example', '--purpose', 'WORK', '--yes'], 'username=bob\npassword=test-login-pass-0002\n');
  f.ok(['add', '--service', 'Example', '--purpose', 'work'], 'test-plain-key-0001');
  f.ok(['add', '--type', 'custom', '--service', 'Example', '--purpose', 'work'], 'token=test-custom-token-0001\n');
  const rows = JSON.parse(f.ok(['list', '--json']).stdout);
  assert.deepEqual(rows.map((r) => [r.name, r.type]), [['EXAMPLE_LOGIN', 'login'], ['EXAMPLE_API_KEY', 'key'], ['EXAMPLE_CREDENTIALS', 'custom']]);
  assert.equal(f.ok(['get', 'EXAMPLE_LOGIN:password', '--raw']).stdout, 'test-login-pass-0002');
  assert.equal(f.ok(['get', 'example:token', '--raw']).stdout, 'test-custom-token-0001');
});

test('a stray type line or a malformed value never hides a plain key', (t) => {
  const f = fixture(t);
  // e.g. what keyboxx 0.1.0 leaves when it replaces a login's value with a key.
  fs.writeFileSync(f.file, "# type: login\n# service: Example\nEXAMPLE_LOGIN=test-plain-value\n\n# type: custom\n# service: Broken\nBROKEN='{\"a\":1}'\n\n# type: card\n# service: Future\nFUTURE='{\"a\":\"b\"}'\n");
  const rows = JSON.parse(f.ok(['list', '--json']).stdout);
  assert.deepEqual(rows.map((r) => r.type), ['key', 'key', 'key']);
  assert.equal(f.ok(['get', 'example', '--raw']).stdout, 'test-plain-value');
  assert.equal(f.ok(['get', 'broken', '--raw']).stdout, '{"a":1}');
  assert.equal(f.ok(['get', 'future', '--raw']).stdout, '{"a":"b"}');
});

test('quotes, backslashes, dollars, # and Unicode in fields survive the dotenv file', (t) => {
  const f = fixture(t);
  for (const password of [`it's "quoted" \\ $HOME #not-a-comment ünï 🔑`, `no single quote "x" \\n $y #z`]) {
    f.ok(['add', '--type', 'login', '--service', 'Example', '--yes'], `username=test-user\npassword=${password}\n`);
    assert.equal(f.ok(['get', 'example:password', '--raw']).stdout, password);
    const text = fs.readFileSync(f.file, 'utf8');
    assert.equal(parse(text, { strict: true }).entries.length, 1);
    assert.equal(text, `# type: login\n# service: Example\n${text.split('\n')[2]}\n`); // the value stays on one line
  }
});

test('--version prints the package version', (t) => {
  const f = fixture(t);
  const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(f.ok(['--version']).stdout, `${version}\n`);
  assert.equal(f.ok(['version']).stdout, `${version}\n`);
});

// Drives `keyboxx add` in a pseudo-terminal: waits for each prompt, then types.
const PTY_DRIVER = String.raw`
import json, os, pty, select, sys, time
argv, env, steps = json.loads(sys.argv[1]), json.loads(sys.argv[2]), json.loads(sys.argv[3])
pid, fd = pty.fork()
if pid == 0:
    os.execve(argv[0], argv, env)
out, seen = b'', 0
def more(timeout):
    global out
    if not select.select([fd], [], [], timeout)[0]:
        return True
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        return False
    out += chunk
    return bool(chunk)
for expect, send in steps:
    deadline = time.time() + 10
    while out.find(expect.encode(), seen) < 0:
        if time.time() > deadline or not more(0.2):
            os.kill(pid, 9)
            sys.exit('no prompt %r after %r' % (expect, out[-300:]))
    seen = out.find(expect.encode(), seen) + len(expect)
    time.sleep(0.15)
    os.write(fd, send.encode())
deadline = time.time() + 10
while more(0.2):
    if time.time() > deadline:
        os.kill(pid, 9)
        break
_, status = os.waitpid(pid, 0)
print(json.dumps({'code': os.waitstatus_to_exitcode(status), 'out': out.decode('utf8', 'replace')}))
`;
const hasPty = process.platform !== 'win32' && spawnSync('python3', ['-I', '-c', 'import pty'], { stdio: 'ignore' }).status === 0;

test('interactive add asks for the type in a terminal, Enter keeps a key', { skip: !hasPty && 'needs python3 for a pseudo-terminal' }, (t) => {
  const f = fixture(t);
  const add = (steps) => {
    const r = spawnSync('python3', ['-I', '-c', PTY_DRIVER, JSON.stringify([process.execPath, cli, 'add']), JSON.stringify(f.env), JSON.stringify(steps)],
      { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.code, 0, result.out);
    return result.out;
  };
  const type = 'Type: key, login or custom (named fields) [key]: ';
  const service = 'Service (e.g. OpenAI): ', purpose = 'Purpose (optional): ';

  const keyRun = add([[type, '\r'], [service, 'Example\r'], [purpose, 'pty test\r'], ['Key (paste it): ', 'test-pty-key-value-0001\r']]);
  assert.match(keyRun, /test\*\*\*0001 \(23 chars\)/);
  assert.match(keyRun, /Saved Example key \(tes\*\*\*0001\) as EXAMPLE_API_KEY/);

  const loginRun = add([[type, 'zzz\r'], ['Answer key, login or custom.', ''], [type, 'l\r'], [service, 'Example VPN\r'], [purpose, '\r'],
    ['Username: ', 'alice@example.test\r'], ['Password: ', 'test-pty-pass-0001\r']]);
  assert.match(loginRun, /Password: \*{8} \(18 chars\)/);
  assert.match(loginRun, /Saved Example VPN login \(username ali\*\*\*test, password \*{8}\) as EXAMPLE_VPN_LOGIN/);

  const next = 'Next field name (Enter to finish): ';
  const customRun = add([[type, 'custom\r'], [service, 'Example DB\r'], [purpose, '\r'], ['Field name (e.g. host): ', 'host\r'],
    ['host: ', 'db.example.test\r'], [next, 'bad-name\r'], ['Use letters, digits and _', ''], [next, 'password\r'],
    ['password: ', 'test-pty-db-pass\r'], [next, '\r']]);
  assert.match(customRun, /Saved Example DB custom entry \(host db\.\*\*\*test, password \*{8}\) as EXAMPLE_DB_CREDENTIALS/);

  noSecrets(keyRun + loginRun + customRun, 'test-pty-key-value-0001', 'alice@example.test', 'test-pty-pass-0001', 'db.example.test', 'test-pty-db-pass');
  assert.equal(f.ok(['get', 'example', '--raw']).stdout, 'test-pty-key-value-0001');
  assert.equal(f.ok(['get', 'example vpn:username', '--raw']).stdout, 'alice@example.test');
  assert.equal(f.ok(['get', 'example vpn:password', '--raw']).stdout, 'test-pty-pass-0001');
  assert.equal(f.ok(['get', 'example db:host', '--raw']).stdout, 'db.example.test');
  assert.equal(f.ok(['get', 'example db:password', '--raw']).stdout, 'test-pty-db-pass');
});
