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
 *   scans that overlapped once sent the same turns several times over (44 sends for 16 turns from 4 at once). The
 *   marker moves after every batch that landed, to where the first turn not yet sent begins, so a send refused part-way
 *   through a transcript never sends the turns before it again.
 * - `catch-up-window.json`: `{at, sent}`, when the current minute of catching up began and how many turns its walks
 *   have sent, so the walk of the other transcripts sends at most `walkPerMinute` turns a minute however many turn ends
 *   start one (`catchUp`).
 *
 * It keeps no weekly reading: Mechaneion takes none (SPEND 1.3), and the `week.json` a plugin before 0.3.5 kept is
 * deleted when the SessionStart hook next runs.
 */
const asksRoot = join(meterRoot, 'asks');
const profilePath = join(meterRoot, 'profile.json');
const askLife = 24 * 60 * 60 * 1000;
/** What a plugin before 0.3.5 kept of the weekly reading it sent, deleted on sight. */
const oldWeekPath = join(meterRoot, 'week.json');
/** A delivery lock older than this was left by a scan that died, and the next scan clears it rather than waiting. */
const lockLife = 10 * 60 * 1000;
/**
 * **How many turns the walk of the profile's other transcripts sends in one minute, and one scan sends of its own.**
 * A catch-up of past sessions once sent 318 turns in one minute while the store's database restarted (bug BUG-FGQMVE);
 * 120 a minute is a little over a third of that minute and still catches a profile of thousands of past turns up
 * within the hour. A turn held back is not lost: its transcript's marker says where sending stopped, and a later scan
 * starts there.
 */
const walkPerMinute = 120;
const windowLife = 60 * 1000;
/**
 * **How many turns one request to `/spend/turn` carries**: the most the app takes in one batch (`SPEND_BATCH_LIMIT` in
 * packages/remote/src/spend.ts). A catch-up once made one request a turn, the store's heaviest caller; a batch is one
 * request, kept whole or not at all, so the marker moves only past a batch the app said it kept. `batching` turns false
 * for the rest of a scan the first time the app cannot read a batch, as a Worker from before batching cannot, and the
 * scan then sends one turn a request, four at a time, as plugins before 0.3.7 did.
 */
const batchSize = 50;
let batching = true;
const windowPath = join(meterRoot, 'catch-up-window.json');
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

/**
 * 'sent', 'refused' (a 401, after which the key is deleted), 'unread' (a 400: the app could not take what was sent, which
 * for a batch is a Worker from before batching) or 'failed'. A batch is given longer, since the store keeps each turn in it.
 */
async function report(saved, channel, measure) {
  let reply;
  try {
    reply = await fetch(`${app}/spend/${channel}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-mechaneion-meter': saved.key },
      body: JSON.stringify(measure),
      redirect: 'error',
      signal: AbortSignal.timeout(Array.isArray(measure) ? 10000 : 3000),
    });
  } catch {
    return 'failed';
  }
  if (reply.status === 204) return 'sent';
  if (reply.status === 400) return 'unread';
  if (reply.status !== 401) return 'failed';
  await dropKey(saved.key).catch(() => {});
  return 'refused';
}

async function collect(file, root, saved, fallbackCwd, budget) {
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
  return holding(`${marker}.lock`, 'busy', () => deliver(local, info, marker, session, worker, saved, fallbackCwd, budget));
}

/**
 * Sends the transcript's turns from where its marker says delivery got to, at most `budget.left` of them, taking each
 * one sent off `budget.left`. 'sent' once every turn in it is sent, 'spent' when the budget ran out first, and the
 * marker then says where the first turn not sent begins.
 */
async function deliver(local, info, marker, session, worker, saved, fallbackCwd, budget) {
  const identity = `${info.dev}:${info.ino}`;
  const receipt = await readFile(marker, 'utf8').then(JSON.parse).catch(() => null);
  const offset = receipt?.identity === identity && Number.isSafeInteger(receipt?.offset)
    && receipt.offset >= 0 && receipt.offset <= info.size ? receipt.offset : 0;
  if (offset === info.size) return 'already';
  const pending = new Map();
  /** Where each pending turn's first line begins, in bytes, for the marker to move to once the turns before it landed. */
  const begins = new Map();
  const places = new Map();
  const stream = createReadStream(local, { encoding: 'utf8', start: offset, end: info.size - 1 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let position = offset;
  for await (const line of lines) {
    // A line ending in a carriage return as well counts one byte short, which moves the marker earlier, never past a turn.
    const begin = position;
    position += Buffer.byteLength(line, 'utf8') + 1;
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
      if (row !== null && (saved.history === 'past' || row.in_occurred_at >= saved.turned_on_at)) {
        pending.set(row.in_event_id, row);
        if (!begins.has(row.in_event_id)) begins.set(row.in_event_id, begin);
      }
    } catch {
      // Individual incomplete records can be reread once the transcript grows.
    }
  }
  const all = Array.from(pending.values());
  const batch = all.slice(0, Math.max(0, budget.left));
  for (let index = 0; index < batch.length;) {
    const some = batch.slice(index, index + (batching ? batchSize : 4));
    budget.left -= some.length;
    let sent = batching ? [await report(saved, 'turn', some)] : [];
    // A Worker from before batching cannot read an array: this scan sends one turn a request from here on.
    if (sent[0] === 'unread') {
      batching = false;
      budget.left += some.length;
      continue;
    }
    if (!batching) sent = await Promise.all(some.map((row) => report(saved, 'turn', row)));
    if (sent.includes('refused')) return 'refused';
    if (sent.some((one) => one !== 'sent')) return 'unavailable';
    index += some.length;
    // Every turn before the next one landed: a later scan starts at that turn, whatever happens to the rest of this one.
    const next = all[index];
    if (next !== undefined) await writeFile(marker, JSON.stringify({ identity, offset: begins.get(next.in_event_id) }), { mode: 0o600 });
  }
  if (batch.length < all.length) return 'spent';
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
  const first = path ? await collect(path, root, saved, fallbackCwd, { left: walkPerMinute }) : null;
  if (first === 'unavailable' || first === 'refused') return;
  // One scan at a time walks the rest; a turn end that finds one walking has delivered its own transcript and is done.
  await holding(join(meterRoot, 'catch-up.lock'), null, async () => {
    // The walks of one minute share `walkPerMinute` turns between them (bug BUG-FGQMVE).
    const now = Date.now();
    const kept = await readFile(windowPath, 'utf8').then(JSON.parse).catch(() => null);
    const open = Number.isFinite(kept?.at) && Number.isSafeInteger(kept?.sent) && kept.at <= now && now - kept.at < windowLife;
    const window = open ? { at: kept.at, sent: kept.sent } : { at: now, sent: 0 };
    const budget = { left: walkPerMinute - window.sent };
    if (budget.left <= 0) return;
    try {
      let processed = 0;
      for await (const file of transcriptFiles(root)) {
        const result = await collect(file, root, saved, undefined, budget).catch(() => 'ignored');
        if (result === 'unavailable' || result === 'refused' || result === 'spent' || budget.left <= 0
          || (result === 'sent' && ++processed >= 12)) return;
      }
    } finally {
      await replaceFile(windowPath, JSON.stringify({ at: window.at, sent: walkPerMinute - budget.left })).catch(() => {});
    }
  });
}

/*
 * **The status line shim, which reads nothing now** (SPEND 1.3: *"Mechaneion takes no weekly reading at all, from the
 * status line or the app"*). Plugins 0.3.2 to 0.3.4 wrote `statusline.mjs` into `mechaneion-spend` in the profile
 * directory and asked the person to set their status line to `node <that path> -- '<their existing status line
 * command>'`, so it could report the weekly reading. A status line set that way stays set when the plugin stops taking
 * the reading, so the SessionStart hook rewrites a shim it finds, and never writes one where there is none: the shim
 * runs the existing command, handing it Claude Code's input unchanged and printing what it prints, and with no command
 * after `--` it prints one line saying the status line can be set back. `relay` and `forwarded` are copied into the
 * shim from their source here, so it carries no import of this file.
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

/** What the shim prints when the status line names no command of the person's own after `--`. */
export const SHIM_NOTICE = 'Mechaneion no longer uses the status line. Remove it from your Claude Code settings.';

function shimSource() {
  return `// Mechaneion's old status line shim, rewritten by the Mechaneion plugin's SessionStart hook: edits here are lost.
// Mechaneion takes no weekly reading any more (SPEND 1.3), so this only runs the status line command given after --,
// printing what it prints. Set your status line back to that command, and delete this file.
import { spawn } from 'node:child_process';

${relay.toString()}

${forwarded.toString()}

const args = process.argv.slice(2);
const command = args[0] === '--' ? args.slice(1) : [];
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks);
if (command.length === 0) {
  process.stdout.write(${JSON.stringify(`${SHIM_NOTICE}
`)});
} else {
  const forward = forwarded(command);
  const out = await relay(forward[0], forward[1], input, forward[2]);
  if (out.length > 0) process.stdout.write(out);
}
`;
}

/** Rewrites a shim an older plugin wrote, so a status line still naming it reads nothing; writes none where there is none. */
async function rewriteShim() {
  await rm(oldWeekPath, { force: true });
  const was = await readFile(shimPath, 'utf8').catch(() => null);
  if (was === null) return;
  const source = shimSource();
  if (was !== source) await replaceFile(shimPath, source);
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
  if (operation === 'statusline') return rewriteShim();
  if (operation === 'meter' || operation === 'weekly') {
    // 0.3.3 asked desktop-app sessions to run `meter`, and shims from 0.3.2 to 0.3.4 run `weekly`: both are told it is gone.
    process.stderr.write('mechaneion meter: Mechaneion takes no weekly reading (SPEND 1.3). Nothing was sent.\n');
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
