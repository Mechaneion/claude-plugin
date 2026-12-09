import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import {
  chmod, link, mkdir, readFile, readdir, realpath, rm, stat, writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const script = fileURLToPath(import.meta.url);
const repositoryHelper = fileURLToPath(new URL('./repository.sh', import.meta.url));
const profileRoot = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'));
const meterRoot = join(profileRoot, 'mechaneion-spend');
const app = 'https://app.mechaneion.com';
const idPattern = /^[A-Za-z0-9_-]{1,160}$/u;
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const repoPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const digest = (value) => createHash('sha256').update(value).digest('hex');
const workerHash = (session, worker) => digest(JSON.stringify([session, worker]));

async function profile(create = false) {
  const keyPath = join(meterRoot, 'profile.json');
  const load = async () => {
    const saved = JSON.parse(await readFile(keyPath, 'utf8'));
    if (!/^[0-9a-f-]{36}$/u.test(saved.id) || !/^mtr_[0-9a-f]{64}$/u.test(saved.key)) throw new Error('Invalid meter profile');
    return saved;
  };
  try {
    return await load();
  } catch (error) {
    if (!create || error.code !== 'ENOENT') throw error;
  }
  await mkdir(meterRoot, { mode: 0o700, recursive: true });
  await chmod(meterRoot, 0o700);
  const temporary = join(meterRoot, randomUUID());
  const saved = { id: randomUUID(), key: `mtr_${randomBytes(32).toString('hex')}` };
  await writeFile(temporary, JSON.stringify(saved), { mode: 0o600, flag: 'wx' });
  try {
    await link(temporary, keyPath);
    return saved;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return load();
  } finally {
    await rm(temporary, { force: true });
  }
}

function repositoryHeaders(cwd) {
  if (process.platform === 'win32') return {};
  const result = spawnSync('sh', [repositoryHelper, ...(cwd ? [cwd] : [])], {
    env: { ...process.env, MECHANEION_HEADER_WRAPPER: String(process.pid) },
    timeout: 1500, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  try {
    return JSON.parse(result.stdout ?? '{}');
  } catch {
    return {};
  }
}

async function headers() {
  const existing = repositoryHeaders();
  if (process.env.MECHANEION_METER_REPOSITORY_ONLY === '1') {
    process.stdout.write(JSON.stringify(existing) + '\n');
    return;
  }
  try {
    const { id, key } = await profile(true);
    existing['Mechaneion-Meter-Profile'] = id;
    existing['Mechaneion-Meter-Digest'] = digest(key);
  } catch {
    // Preserve the ordinary repository connection when local metering is unavailable.
  }
  process.stdout.write(JSON.stringify(existing) + '\n');
}

function uuidOf(...pieces) {
  const hash = digest(JSON.stringify(pieces));
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function number(usage, key, optional = false) {
  const value = optional ? usage[key] ?? 0 : usage[key];
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function measurements(record, session, worker, place) {
  const message = record?.message;
  if (record?.type !== 'assistant' || !idPattern.test(session) || !idPattern.test(worker)
    || typeof message?.id !== 'string' || !idPattern.test(message.id)
    || typeof message.model !== 'string' || !modelPattern.test(message.model)
    || message.model === '<synthetic>' || !message.usage || typeof record.timestamp !== 'string') return null;
  const time = new Date(record.timestamp);
  if (!Number.isFinite(time.valueOf())) return null;
  const values = {
    in_event_id: uuidOf(session, worker, message.id),
    in_repository_hash: place.hash,
    in_repository: place.name,
    in_worker_hash: worker === 'main' ? null : workerHash(session, worker),
    in_provider: 'anthropic',
    in_model: message.model,
    in_occurred_at: time.toISOString(),
    in_input_tokens: number(message.usage, 'input_tokens'),
    in_output_tokens: number(message.usage, 'output_tokens'),
    in_cache_read_tokens: number(message.usage, 'cache_read_input_tokens', true),
    in_cache_write_tokens: number(message.usage, 'cache_creation_input_tokens', true),
  };
  return Object.values(values).slice(-4).includes(null) ? null : values;
}

function repositoryAt(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return { hash: null, name: null };
  const canonical = process.platform === 'win32'
    ? `folder:${cwd.replaceAll('\\', '/').toLowerCase().replace(/(?<!^)\/{2,}/gu, '/').replace(/\/$/u, '')}`
    : repositoryHeaders(cwd)['Mechaneion-Repository'];
  const name = canonical?.startsWith('local:') ? basename(canonical) :
    canonical?.startsWith('folder:') || canonical?.startsWith('dir:') || !canonical?.includes('/') ? basename(cwd) : basename(canonical);
  return { hash: canonical ? digest(canonical) : null, name: repoPattern.test(name) ? name : null };
}

export function weeklyMeasurement(hook, now = new Date()) {
  const meter = hook?.rate_limits?.seven_day;
  const percentage = meter?.used_percentage;
  const reset = meter?.resets_at;
  if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100 || !Number.isSafeInteger(reset)) return null;
  const end = new Date(reset * 1000);
  if (!Number.isFinite(end.valueOf()) || end <= now) return null;
  return {
    in_provider: 'anthropic',
    in_observed_at: now.toISOString(),
    in_resets_at: end.toISOString(),
    in_used_percent: percentage,
  };
}

async function report(saved, channel, measure) {
  try {
    const reply = await fetch(`${app}/spend/${channel}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-mechaneion-meter': saved.key },
      body: JSON.stringify(measure),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    return reply.status === 204;
  } catch {
    return false;
  }
}

async function collect(file, root, saved, fallbackCwd) {
  const local = await realpath(file).catch(() => null);
  if (local === null || !local.startsWith(root + sep) || !local.endsWith('.jsonl')) return 'ignored';
  const stem = basename(local, '.jsonl');
  const parts = relative(root, local).split(sep);
  const subagent = parts.at(-2) === 'subagents' && stem.startsWith('agent-');
  const session = subagent ? parts.at(-3) : stem;
  const worker = subagent ? stem : 'main';
  if (!idPattern.test(session) || !idPattern.test(worker)) return 'ignored';
  const info = await stat(local);
  if (!info.isFile()) return 'ignored';
  const marker = join(meterRoot, `seen-${digest(local)}`);
  const identity = `${info.dev}:${info.ino}`;
  const receipt = await readFile(marker, 'utf8').then(JSON.parse).catch(() => null);
  const offset = receipt?.identity === identity && Number.isSafeInteger(receipt?.offset)
    && receipt.offset >= 0 && receipt.offset <= info.size ? receipt.offset : 0;
  if (offset === info.size) return 'already';
  const pending = new Map();
  const places = new Map();
  const stream = createReadStream(local, { encoding: 'utf8', start: offset, end: info.size - 1 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of lines) {
    try {
      const record = JSON.parse(line);
      if (record.type !== 'assistant' || !record.message?.usage) continue;
      const cwd = record.cwd ?? fallbackCwd;
      if (!places.has(cwd)) places.set(cwd, repositoryAt(cwd));
      const row = measurements(record, session, worker, places.get(cwd));
      if (row !== null) pending.set(row.in_event_id, row);
    } catch {
      // Individual incomplete records can be reread once the transcript grows.
    }
  }
  const batch = Array.from(pending.values());
  for (let index = 0; index < batch.length; index += 4) {
    const sent = await Promise.all(batch.slice(index, index + 4).map((row) => report(saved, 'turn', row)));
    if (sent.includes(false)) return 'unavailable';
  }
  // Claude appends complete JSONL records before firing Stop. An incomplete final write must be reread.
  const last = createReadStream(local, { start: info.size - 1, end: info.size - 1 });
  for await (const byte of last) {
    if (byte[0] === 10) await writeFile(marker, JSON.stringify({ identity, offset: info.size }), { mode: 0o600 });
  }
  return 'sent';
}

async function* transcriptFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* transcriptFiles(path);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path;
  }
}

async function catchUp(preferred, fallbackCwd) {
  const saved = await profile();
  const root = await realpath(join(profileRoot, 'projects'));
  const path = preferred === '-' ? null : preferred;
  if (path && await collect(path, root, saved, fallbackCwd) === 'unavailable') return;
  let processed = 0;
  for await (const file of transcriptFiles(root)) {
    const result = await collect(file, root, saved).catch(() => 'ignored');
    if (result === 'unavailable' || (result === 'sent' && ++processed >= 12)) return;
  }
}

async function stdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function bind(args) {
  const [session, agent, url, line] = args;
  if (!idPattern.test(session) || !idPattern.test(agent) || agent === 'main'
    || !/^mch_sign_[A-Za-z0-9_-]{43}$/u.test(line)) return;
  const door = new URL(url);
  if (door.origin !== app || !/^\/sign\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/u.test(door.pathname)
    || door.search || door.hash || door.username || door.password) return;
  const worker = agent.startsWith('agent-') ? agent : `agent-${agent}`;
  const saved = await profile();
  const reply = await fetch(door, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${line}`,
      'x-mechaneion-meter': saved.key,
      'Mechaneion-Meter-Worker': workerHash(session, worker),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (reply.headers.get('Mechaneion-Meter-Assigned') === 'true') process.stdout.write('Task sign and usage assignment recorded.\n');
}

async function main() {
  const [operation, first, second] = process.argv.slice(2);
  if (operation === 'bind') return bind(process.argv.slice(3));
  if (operation === 'headers') return headers();
  if (operation === 'scan') return catchUp(first, second);
  const input = await stdin();
  const hook = JSON.parse(input);
  if (operation === 'task-agent') {
    if (!hook.session_id || !hook.agent_id || !idPattern.test(hook.session_id) || !idPattern.test(hook.agent_id)) return;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SubagentStart',
        additionalContext: `If your Mechaneion task brief includes a task sign line, run node ${JSON.stringify(script)} bind ${hook.session_id} ${hook.agent_id} SIGN_URL SIGN_SECRET once with the URL and bearer from that line. Use the ordinary sign line too when requested, including if usage assignment is unavailable. Use only a sign line for the task you were started on.`,
      },
    }));
    return;
  }
  if (operation === 'weekly') {
    const row = weeklyMeasurement(hook);
    if (row !== null) {
      await profile().then((saved) => report(saved, 'week', row)).catch(() => false);
    }
    if (first === '--' && second) {
      const forwarded = spawnSync(second, process.argv.slice(5), { input, encoding: 'utf8', timeout: 3000, stdio: ['pipe', 'pipe', 'ignore'] });
      if (forwarded.stdout) process.stdout.write(forwarded.stdout);
    } else if (row !== null) {
      process.stdout.write(`Claude weekly usage ${row.in_used_percent}%\n`);
    }
    return;
  }
  if (operation === 'stop') {
    const file = hook.hook_event_name === 'SubagentStop' ? hook.agent_transcript_path : hook.transcript_path;
    if (typeof file !== 'string' || !isAbsolute(file)) return;
    const child = spawn(process.execPath, [script, 'scan', file, typeof hook.cwd === 'string' ? hook.cwd : ''], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    child.on('error', () => {});
    child.unref();
  }
}
if (process.argv[1] && script === resolve(process.argv[1])) main().catch(() => {});
