import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import {
  chmod, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

/*
 * **What the meter keeps, under `mechaneion-spend` in the profile directory** (SPEND 1.2, SPEND 1.5, SPEND 1.6). Its
 * other side is the METER ASK CONTRACT on `METER_ASK_HEADER` in packages/remote/src/spend.ts.
 *
 * - `asks/<ask>`: one per connection made with no live key, each the `Mechaneion-Meter-Ask` that connection sends. A
 *   folder rather than one file because several sessions share a profile, and the server keeps the ask of whichever
 *   connection talks to it after Spending is turned on. An ask is deleted when a claim with it is refused, when any claim
 *   succeeds, and once it is older than the server keeps it.
 * - `profile.json`: `{id}` once the profile has had a key, and `{id, key, turned_on_at, history}` while its key is live,
 *   with `label` once that key has sent the profile's name (`nameProfile`).
 *   No key exists on the machine until a claim succeeds, so none exists before Spending is on. A key saved without a
 *   turn-on moment was enrolled on connect before Spending could be off, and the store revoked every such key, so it is
 *   not live and the profile asks again under the same id.
 * - `seen-<digest>`: how far each transcript was delivered, kept when a key is refused so a later Include past sessions
 *   sends nothing twice. `seen-<digest>.lock` is held while one scan delivers that transcript, and `catch-up.lock` while
 *   one scan walks the profile's other transcripts: every turn end in every session and agent starts a scan, and
 *   scans that overlapped once sent the same turns several times over (44 sends for 16 turns from 4 at once).
 * - `week.json`: the weekly reading last delivered, its source (the status line), when it was sent,
 *   and the digest of the key it went under, so the status line, which Claude Code renders on every message update,
 *   sends a reading only when it changes or once the last send is older than `weekRefresh`.
 */
const asksRoot = join(meterRoot, 'asks');
const profilePath = join(meterRoot, 'profile.json');
const askLife = 24 * 60 * 60 * 1000;
const weekPath = join(meterRoot, 'week.json');
/** A delivery lock older than this was left by a scan that died, and the next scan clears it rather than waiting. */
const lockLife = 10 * 60 * 1000;
const keyPattern = /^mtr_[0-9a-f]{64}$/u;
const profileIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const askPattern = /^ask_[0-9a-f]{64}$/u;
const isoPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u;

async function meterFolder() {
  await mkdir(meterRoot, { mode: 0o700, recursive: true });
  await chmod(meterRoot, 0o700);
}

/** What profile.json holds, or null when it holds nothing usable. */
async function savedProfile() {
  try {
    const saved = JSON.parse(await readFile(profilePath, 'utf8'));
    return saved && typeof saved === 'object' && profileIdPattern.test(saved.id) ? saved : null;
  } catch {
    return null;
  }
}

/** The profile's live key, or null: a key is live from a claim the server answered until the server refuses it. */
async function profile() {
  const saved = await savedProfile();
  if (saved === null || !keyPattern.test(saved.key) || (saved.history !== 'now' && saved.history !== 'past')
    || typeof saved.turned_on_at !== 'string' || !isoPattern.test(saved.turned_on_at)) return null;
  return { id: saved.id, key: saved.key, turned_on_at: saved.turned_on_at, history: saved.history };
}

/** Replaces one of the meter's files whole, so a reader never meets half of it. */
async function replaceFile(path, text) {
  await meterFolder();
  const temporary = join(meterRoot, `${randomUUID()}.tmp`);
  await writeFile(temporary, text, { mode: 0o600, flag: 'wx' });
  try {
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Runs `work` holding the lock file at `path`, or answers `held` without running it when another process holds it. A
 * lock older than `lockLife` is cleared for the next caller, never taken over by this one, so two processes that both
 * found it stale cannot both go on to hold it.
 */
async function holding(path, held, work) {
  try {
    await writeFile(path, String(process.pid), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    const info = error.code === 'EEXIST' ? await stat(path).catch(() => null) : null;
    if (info !== null && Date.now() - info.mtimeMs > lockLife) await rm(path, { force: true });
    return held;
  }
  try {
    return await work();
  } finally {
    await rm(path, { force: true });
  }
}

async function writeProfile(saved) {
  await replaceFile(profilePath, JSON.stringify(saved));
}

/**
 * The server refused this key with a 401: Spending was turned off, so the key is deleted and the profile is back to
 * asking. Only the refused key goes, never one a later claim put in its place, and the profile id and the delivery
 * markers stay.
 */
async function dropKey(refused) {
  const saved = await savedProfile();
  if (saved === null || saved.key !== refused) return;
  await writeProfile({ id: saved.id });
}

/** The asks still worth claiming with, newest first; an ask past the server's life for it is deleted. */
async function liveAsks() {
  const now = Date.now();
  const found = [];
  for (const name of await readdir(asksRoot).catch(() => [])) {
    const path = join(asksRoot, name);
    const info = await stat(path).catch(() => null);
    if (info === null) continue;
    if (!askPattern.test(name) || !info.isFile() || now - info.mtimeMs > askLife) await rm(path, { force: true, recursive: true });
    else found.push({ ask: name, path, at: info.mtimeMs });
  }
  return found.sort((one, other) => other.at - one.at);
}

/** A fresh ask for this connection, kept so a turn's end can claim with it. */
async function newAsk() {
  await liveAsks();
  await meterFolder();
  await mkdir(asksRoot, { mode: 0o700, recursive: true });
  const ask = `ask_${randomBytes(32).toString('hex')}`;
  await writeFile(join(asksRoot, ask), ask, { mode: 0o600, flag: 'wx' });
  return ask;
}

/** One claim with one ask, answered as the contract says: a 409 claims again with a fresh key and the same ask. */
async function claimWith(ask, id) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const key = `mtr_${randomBytes(32).toString('hex')}`;
    let reply;
    try {
      reply = await fetch(`${app}/spend/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ask, profile: id, digest: digest(key) }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      return { result: 'later' };
    }
    if (reply.status === 409) continue;
    if (reply.status === 404) return { result: 'refused' };
    if (reply.status !== 200) return { result: 'later' };
    const answer = await reply.json().catch(() => null);
    if (typeof answer?.turned_on_at !== 'string' || !isoPattern.test(answer.turned_on_at)
      || (answer.history !== 'now' && answer.history !== 'past')) return { result: 'later' };
    return { result: 'claimed', saved: { id, key, turned_on_at: answer.turned_on_at, history: answer.history } };
  }
  return { result: 'later' };
}

/**
 * At a turn's end with no live key: claim with the asks this profile's connections sent, newest first. The first the
 * server answers with a key makes the profile's meter; each it refuses is deleted. With no ask nothing is sent, so a
 * profile whose connections all came while Spending was off sends nothing more until a later connection brings one.
 */
async function claim() {
  if (process.env.MECHANEION_METER_REPOSITORY_ONLY === '1') return null;
  const asks = await liveAsks();
  if (asks.length === 0) return null;
  const lock = join(meterRoot, 'claim.lock');
  try {
    await writeFile(lock, String(process.pid), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    // Another turn's end is claiming. A lock left by a claim that died is cleared for the next turn's end.
    const info = error.code === 'EEXIST' ? await stat(lock).catch(() => null) : null;
    if (info !== null && Date.now() - info.mtimeMs > 60000) await rm(lock, { force: true });
    return null;
  }
  try {
    const live = await profile();
    if (live !== null) return live;
    const id = (await savedProfile())?.id ?? randomUUID();
    for (const { ask, path } of asks.slice(0, 8)) {
      const answer = await claimWith(ask, id);
      if (answer.result === 'later') return null;
      if (answer.result === 'refused') {
        await rm(path, { force: true });
        continue;
      }
      await writeProfile(answer.saved);
      await rm(asksRoot, { force: true, recursive: true });
      return profile();
    }
    return null;
  } finally {
    await rm(lock, { force: true });
  }
}

/** What the headers helper prints for `cwd`, or `{}` when it printed nothing usable within `wait` milliseconds. */
function repositoryHeaders(cwd, wait = 1500) {
  if (process.platform === 'win32') return {};
  const result = spawnSync('sh', [repositoryHelper, ...(cwd ? [cwd] : [])], {
    env: { ...process.env, MECHANEION_HEADER_WRAPPER: String(process.pid) },
    timeout: wait, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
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
    const saved = await profile();
    if (saved === null) {
      existing['Mechaneion-Meter-Ask'] = await newAsk();
    } else {
      existing['Mechaneion-Meter-Profile'] = saved.id;
      existing['Mechaneion-Meter-Digest'] = digest(saved.key);
    }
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

/** A context-size suffix Claude Code writes after a model id, as in `claude-opus-5-5[1m]`: the model is the id before it. */
const contextSuffix = /\[[0-9a-z]{1,16}\]$/u;

export function measurements(record, session, worker, place) {
  const message = record?.message;
  const model = typeof message?.model === 'string' ? message.model.replace(contextSuffix, '') : null;
  if (record?.type !== 'assistant' || !idPattern.test(session) || !idPattern.test(worker)
    || typeof message?.id !== 'string' || !idPattern.test(message.id)
    || model === null || !modelPattern.test(model)
    || !message.usage || typeof record.timestamp !== 'string') return null;
  const time = new Date(record.timestamp);
  if (!Number.isFinite(time.valueOf())) return null;
  const values = {
    in_event_id: uuidOf(session, worker, message.id),
    in_repository_hash: place.hash,
    in_repository: place.name,
    in_worker_hash: worker === 'main' ? null : workerHash(session, worker),
    in_provider: 'anthropic',
    in_model: model,
    in_occurred_at: time.toISOString(),
    in_input_tokens: number(message.usage, 'input_tokens'),
    in_output_tokens: number(message.usage, 'output_tokens'),
    in_cache_read_tokens: number(message.usage, 'cache_read_input_tokens', true),
    in_cache_write_tokens: number(message.usage, 'cache_creation_input_tokens', true),
  };
  return Object.values(values).slice(-4).includes(null) ? null : values;
}

/** A scan runs detached from any connection, so it waits longer for the helper than a connection can. */
const scanWait = 10000;
const unnamed = { hash: null, name: null };

/**
 * The folder to name a gone working directory's repository from: its nearest ancestor that still exists, when that
 * ancestor is inside a git repository, or null. A worktree is usually deleted by the time a scan reads the turns made
 * in it (a task agent's under `.claude/worktrees`, and every one an Include past sessions catch-up reaches), and its
 * nearest ancestor is then the repository it belonged to or that repository's git directory. A repository whose working
 * tree holds the home directory is never taken: it holds every folder of the person's, so it names none of them.
 */
function enclosingRepository(cwd) {
  let at = cwd;
  while (!existsSync(at)) {
    const up = dirname(at);
    if (up === at) return null;
    at = up;
  }
  const found = spawnSync('git', ['-C', at, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    timeout: scanWait, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
  const common = found.status === 0 ? found.stdout.trim() : '';
  if (!isAbsolute(common)) return null;
  const tree = basename(common) === '.git' ? dirname(common) : common;
  // The common directory comes back as a real path, so the home folder is compared by its real path too.
  let home = resolve(homedir());
  try {
    home = realpathSync(home);
  } catch {
    // A home folder that cannot be resolved is compared as it is written.
  }
  return home === tree || home.startsWith(tree.endsWith(sep) ? tree : tree + sep) ? null : at;
}

/**
 * **The repository a turn counts under** (SPEND 1.2): the one the headers helper names for the turn's working directory,
 * by its remote or else its git directory, which every worktree of it shares, so a worktree counts under its repository
 * and never as a project of its own. A working directory that is gone is named from `enclosingRepository`, and when
 * nothing names its repository the turn counts under none, never under the folder's own name. `null` is a helper that
 * gave no answer, and the transcript then waits for a later scan rather than sending its turns unnamed.
 */
function repositoryAt(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return unnamed;
  if (process.platform === 'win32') {
    const canonical = `folder:${cwd.replaceAll('\\', '/').toLowerCase().replace(/(?<!^)\/{2,}/gu, '/').replace(/\/$/u, '')}`;
    const name = basename(cwd);
    return { hash: digest(canonical), name: repoPattern.test(name) ? name : null };
  }
  const at = existsSync(cwd) ? cwd : enclosingRepository(cwd);
  if (at === null) return unnamed;
  const canonical = repositoryHeaders(at, scanWait)['Mechaneion-Repository'];
  if (typeof canonical !== 'string' || canonical === '') return null;
  const name = canonical.startsWith('local:') ? basename(canonical) :
    canonical.startsWith('dir:') || !canonical.includes('/') ? basename(at) : basename(canonical);
  return { hash: digest(canonical), name: repoPattern.test(name) ? name : null };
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
    in_source: 'statusline',
  };
}

/** 'sent', 'refused' (a 401, after which the key is deleted) or 'failed'. */
async function report(saved, channel, measure) {
  let reply;
  try {
    reply = await fetch(`${app}/spend/${channel}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-mechaneion-meter': saved.key },
      body: JSON.stringify(measure),
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    return 'failed';
  }
  if (reply.status === 204) return 'sent';
  if (reply.status !== 401) return 'failed';
  await dropKey(saved.key).catch(() => {});
  return 'refused';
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
  // Read where delivery got to only while holding the transcript, so a scan never starts from a marker another is moving.
  return holding(`${marker}.lock`, 'busy', () => deliver(local, info, marker, session, worker, saved, fallbackCwd));
}

async function deliver(local, info, marker, session, worker, saved, fallbackCwd) {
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
      const place = places.get(cwd);
      // The helper gave no answer: send nothing from this transcript and leave it for a later scan.
      if (place === null) {
        stream.destroy();
        return 'unavailable';
      }
      const row = measurements(record, session, worker, place);
      // From now on: a turn from before Spending was turned on is read past and never sent.
      if (row !== null && (saved.history === 'past' || row.in_occurred_at >= saved.turned_on_at)) pending.set(row.in_event_id, row);
    } catch {
      // Individual incomplete records can be reread once the transcript grows.
    }
  }
  const batch = Array.from(pending.values());
  for (let index = 0; index < batch.length; index += 4) {
    const sent = await Promise.all(batch.slice(index, index + 4).map((row) => report(saved, 'turn', row)));
    if (sent.includes('refused')) return 'refused';
    if (sent.includes('failed')) return 'unavailable';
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

/**
 * **The profile's name as a person types its config folder** (SPEND 1.3): `~/.claude` or `~/.claude-pleader` for one
 * under the home folder, and only the folder's own name for one elsewhere, so no path outside the home folder leaves
 * the machine. Null for a name outside printable ASCII, which is then never sent.
 */
function profileLabel() {
  const inside = relative(resolve(homedir()), profileRoot);
  // Outside the home folder is a first part that is exactly the parent step, so a folder whose name only starts with two dots is inside it.
  const label = inside !== '' && !/^\.\.(?:[\\/]|$)/u.test(inside) && !isAbsolute(inside)
    ? `~/${inside.split(sep).join('/')}` : basename(profileRoot);
  return /^[ -~]{1,128}$/u.test(label) ? label : null;
}

/**
 * Sends the profile's name under its live key when this key has not yet sent that name, and remembers it in
 * profile.json once sent. A key refused or replaced loses the remembered name with it, so the next key sends it again.
 */
async function nameProfile(saved) {
  const label = profileLabel();
  if (label === null || (await savedProfile())?.label === label) return;
  if (await report(saved, 'profile', { in_label: label }) !== 'sent') return;
  const now = await savedProfile();
  if (now?.key === saved.key) await writeProfile({ ...now, label });
}

async function catchUp(preferred, fallbackCwd) {
  const saved = await profile() ?? await claim();
  if (saved === null) return;
  await nameProfile(saved).catch(() => {});
  const root = await realpath(join(profileRoot, 'projects'));
  const path = preferred === '-' ? null : preferred;
  const first = path ? await collect(path, root, saved, fallbackCwd) : null;
  if (first === 'unavailable' || first === 'refused') return;
  // One scan at a time walks the rest; a turn end that finds one walking has delivered its own transcript and is done.
  await holding(join(meterRoot, 'catch-up.lock'), null, async () => {
    let processed = 0;
    for await (const file of transcriptFiles(root)) {
      const result = await collect(file, root, saved).catch(() => 'ignored');
      if (result === 'unavailable' || result === 'refused' || (result === 'sent' && ++processed >= 12)) return;
    }
  });
}

/**
 * How long the status line goes without sending a reading that has not changed. Spending shows how old the newest
 * reading is, so a reading unchanged for hours is sent again this often, and its age stays true to within it.
 */
const weekRefresh = 15 * 60 * 1000;

/**
 * Sends the weekly reading unless this key already delivered exactly it, from the same source, within `weekRefresh`,
 * and remembers it once delivered. 'off' when the profile holds no live key, which is Spending off (SPEND 1.5).
 */
async function reportWeek(row) {
  const saved = await profile();
  if (saved === null) return 'off';
  const key = digest(saved.key);
  const last = await readFile(weekPath, 'utf8').then(JSON.parse).catch(() => null);
  if (last?.key === key && last.source === row.in_source && last.resets_at === row.in_resets_at
    && last.used_percent === row.in_used_percent && Date.now() - Date.parse(last.sent_at) < weekRefresh) return 'already';
  const sent = await report(saved, 'week', row);
  if (sent === 'sent') {
    await replaceFile(weekPath, JSON.stringify({
      key, source: row.in_source, resets_at: row.in_resets_at, used_percent: row.in_used_percent, sent_at: new Date().toISOString(),
    }));
  }
  return sent;
}

/*
 * **The status line shim** (SPEND 1.3): Claude Code gives a plugin no way to supply the status line, runs the status
 * line command in a shell, and moves the plugin's folder on every update, so a status line naming this file stops
 * reporting at the first update. The SessionStart hook therefore writes `statusline.mjs` into `mechaneion-spend` in the
 * profile directory, a path no update moves, naming the plugin's current `spend.mjs`, and rewrites it whenever that
 * changes. The person sets the status line once, to `node <that path> -- '<their existing status line command>'`.
 *
 * The shim runs the existing command itself, never through this file, handing it Claude Code's input unchanged and
 * printing what it prints, so the existing status line keeps showing when the plugin is gone, fails, or Spending is off.
 * Beside it, it runs `spend.mjs weekly`, which reports the reading while the profile has a live key; with no command
 * after `--` it prints that reading instead. `relay` and `forwarded` are copied into the shim from their source here,
 * so it carries no import of this file.
 */
function relay(file, args, input, options = {}) {
  return new Promise((done) => {
    const out = [];
    let child;
    try {
      child = spawn(file, args, { ...options, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      done(Buffer.alloc(0));
      return;
    }
    const timer = setTimeout(() => child.kill(), 10000);
    const finish = () => {
      clearTimeout(timer);
      done(Buffer.concat(out));
    };
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stdin.on('error', () => {});
    child.on('error', finish);
    child.on('close', finish);
    child.stdin.end(input);
  });
}

/** The status line command given after `--`: one argument is a shell command line, several are one command's words. */
function forwarded(command) {
  if (process.platform === 'win32') return [command.join(' '), [], { shell: true }];
  return ['sh', command.length === 1 ? ['-c', command[0]] : ['-c', '"$@"', 'sh', ...command], {}];
}

const shimPath = join(meterRoot, 'statusline.mjs');

function shimSource() {
  return `// Mechaneion's status line shim (SPEND 1.3), written by the Mechaneion plugin's SessionStart hook and rewritten
// whenever the plugin's folder changes: edits here are lost. Set the status line once to
//   node ${shimPath} -- '<your existing status line command>'
// and it keeps the weekly meter current across plugin updates, printing what the existing command prints.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const plugin = ${JSON.stringify(script)};

${relay.toString()}

${forwarded.toString()}

const args = process.argv.slice(2);
const command = args[0] === '--' ? args.slice(1) : [];
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks);
const forward = command.length > 0 ? forwarded(command) : null;
const [shown, reading] = await Promise.all([
  forward ? relay(forward[0], forward[1], input, forward[2]) : null,
  existsSync(plugin) ? relay(process.execPath, [plugin, 'weekly'], input) : null,
]);
const out = forward ? shown : reading;
if (out && out.length > 0) process.stdout.write(out);
`;
}

async function installShim() {
  const source = shimSource();
  if (await readFile(shimPath, 'utf8').catch(() => null) === source) return;
  await replaceFile(shimPath, source);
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
  if (saved === null) return;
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
  if (operation === 'statusline') return installShim();
  if (operation === 'meter') {
    // 0.3.3 asked desktop-app sessions to run this; an agent still holding that ask is told plainly it is gone.
    process.stderr.write('mechaneion meter: the plugin no longer takes a weekly reading from the desktop app. Nothing was sent.\n');
    process.exitCode = 2;
    return;
  }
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
      await reportWeek(row).catch(() => 'failed');
    }
    if (first === '--' && second) {
      const [file, args, options] = forwarded(process.argv.slice(4));
      process.stdout.write(await relay(file, args, input, options));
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
// Node names this module by its real path, so a plugin folder reached through a symbolic link is compared by its real path too.
const invoked = (() => {
  try {
    return process.argv[1] ? realpathSync(process.argv[1]) : null;
  } catch {
    return null;
  }
})();
if (invoked === script) main().catch(() => {});
