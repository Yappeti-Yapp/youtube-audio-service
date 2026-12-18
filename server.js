import express from 'express';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import os from 'os';

const execFileAsync = promisify(execFile);
const app = express();
const PORT = process.env.PORT || 3000;
const SHARED_SECRET = process.env.SHARED_SECRET || '';

// ---------------------------------------------------------------------------
// Routes to YouTube
//
// YouTube refuses some server addresses with "Sign in to confirm you're not a bot".
// Every request therefore has more than one way out:
//   direct    the server's own address (what this service always did)
//   warp      through Cloudflare WARP, a free tunnel started inside this container
//   warp-alt  the same tunnel, asking YouTube as other player apps
// The route that worked last is tried first. A proof-of-origin helper (bgutil) runs
// beside yt-dlp and is used by it automatically on every route.
// ---------------------------------------------------------------------------

const WARP_DIR = process.env.WARP_DIR || path.join(os.tmpdir(), 'warp');
const WARP_PORT = Number(process.env.WARP_PORT || 40000);
const WARP_PROXY = `socks5h://127.0.0.1:${WARP_PORT}`;
const WARP_ENABLED = process.env.WARP_DISABLED !== '1';
const POT_HOME = process.env.POT_HOME || '/opt/bgutil/server';
const POT_PORT = Number(process.env.POT_PORT || 4416);
const POT_ENABLED = process.env.POT_DISABLED !== '1';
const SELFTEST_URL = process.env.SELFTEST_URL || 'https://www.youtube.com/watch?v=_X0mgOOSpLU';
const SELFTEST_EVERY_MS = 30 * 60 * 1000;

const BASE_ARGS = ['--js-runtimes', 'node', '--no-playlist', '--no-warnings'];

const ROUTES = [
  { name: 'direct', args: [], warp: false },
  { name: 'warp', args: ['--proxy', WARP_PROXY], warp: true },
  {
    name: 'warp-alt',
    args: ['--proxy', WARP_PROXY, '--extractor-args', 'youtube:player_client=mweb,tv,web_safari'],
    warp: true,
  },
];

// Failures that no other route can fix: stop at once and tell the caller.
const PERMANENT = /Private video|Video unavailable|has been removed|account associated with this video has been terminated|not available in your country|members-only|Join this channel|confirm your age|live event will begin|Premieres in|Unsupported URL|Incomplete YouTube ID|is not a valid URL/i;
const BOT_CHECK = /confirm you.{1,3}re not a bot/i;

const state = {
  preferred: 'direct',
  warp: { status: WARP_ENABLED ? 'starting' : 'disabled', detail: '', colo: '', since: null },
  pot: { status: POT_ENABLED ? 'starting' : 'disabled', detail: '' },
  ytdlp: '',
  selftest: { at: null, results: {}, details: {} },
  counts: {},
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// What went wrong, in yt-dlp's own words. A run that was stopped for taking too long says so
// (it leaves no error text of its own), and the long "Command failed: ..." line is dropped.
const short = (e) => {
  const err = (e?.stderr || '').toString().trim();
  const lines = err.split('\n').filter((l) => /ERROR|WARNING/.test(l));
  const text = (lines.length ? lines.join('\n') : err).slice(-800);
  if (e?.killed || e?.signal) return `timed out (stopped after waiting too long)${text ? ': ' + text : ''}`;
  return (text || (e?.message || String(e || '')).toString().split('\n')[0]).trim().slice(0, 800);
};
// The last lines of a verbose run, for the status page (no addresses or keys in there).
const tail = (e) => (e?.stderr || '').toString().trim().split('\n').slice(-12).join(' | ').slice(-900);
const count = (route, ok) => {
  const c = (state.counts[route] ||= { ok: 0, failed: 0, lastError: '' });
  if (ok) c.ok += 1;
  else c.failed += 1;
  return c;
};

// --- proof-of-origin helper -------------------------------------------------

function startPot() {
  if (!POT_ENABLED) return;
  const main = path.join(POT_HOME, 'build', 'main.js');
  if (!fs.existsSync(main)) {
    state.pot = { status: 'missing', detail: `${main} not found` };
    console.error('[POT] ❌ helper not installed:', main);
    return;
  }
  const child = spawn('node', ['build/main.js', '--port', String(POT_PORT)], {
    cwd: POT_HOME,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => { err = (err + d).slice(-400); });
  child.on('error', (e) => { state.pot = { status: 'down', detail: short(e) }; });
  child.on('exit', (code) => {
    state.pot = { status: 'down', detail: `exited (${code}) ${err}`.trim() };
    console.error('[POT] ❌ helper stopped, restarting in 10s:', state.pot.detail);
    setTimeout(startPot, 10000);
  });
  setTimeout(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${POT_PORT}/ping`, { signal: AbortSignal.timeout(5000) });
      if (r.ok && child.exitCode === null) {
        state.pot = { status: 'up', detail: '' };
        console.log('[POT] ✅ helper running');
      }
    } catch (e) {
      if (child.exitCode === null) state.pot = { status: 'unreachable', detail: short(e) };
    }
  }, 6000);
}

// --- Cloudflare WARP tunnel ---------------------------------------------------

async function warpTrace() {
  const { stdout } = await execFileAsync(
    'curl',
    ['-s', '--max-time', '12', '--proxy', WARP_PROXY, 'https://www.cloudflare.com/cdn-cgi/trace'],
    { timeout: 15000 }
  );
  const get = (k) => (stdout.match(new RegExp(`^${k}=(.*)$`, 'm')) || [])[1] || '';
  return { warp: get('warp'), colo: get('colo'), loc: get('loc') };
}

async function startWarp(attempt = 1) {
  if (!WARP_ENABLED) return;
  const account = path.join(WARP_DIR, 'wgcf-account.toml');
  const profile = path.join(WARP_DIR, 'wgcf-profile.conf');
  const conf = path.join(WARP_DIR, 'wireproxy.conf');
  const retry = (why) => {
    state.warp = { status: 'down', detail: why, colo: '', since: null };
    const wait = Math.min(15000 * 2 ** (attempt - 1), 10 * 60 * 1000);
    console.error(`[WARP] ❌ ${why} — retrying in ${Math.round(wait / 1000)}s`);
    setTimeout(() => startWarp(attempt + 1), wait);
  };

  try {
    fs.mkdirSync(WARP_DIR, { recursive: true });
    if (!fs.existsSync(account)) {
      await execFileAsync('wgcf', ['register', '--accept-tos', '--config', account], { cwd: WARP_DIR, timeout: 45000 });
    }
    await execFileAsync('wgcf', ['generate', '--config', account, '--profile', profile], { cwd: WARP_DIR, timeout: 45000 });
    fs.writeFileSync(
      conf,
      `WGConfig = ${profile}\n\n[Socks5]\nBindAddress = 127.0.0.1:${WARP_PORT}\n\n[Resolve]\nResolveStrategy = ipv4\n`
    );
  } catch (e) {
    // a half-made registration cannot be reused
    try { fs.rmSync(account, { force: true }); } catch {}
    return retry(`could not register with Cloudflare: ${short(e)}`);
  }

  const child = spawn('wireproxy', ['-c', conf], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err = (err + d).slice(-400); });
  child.on('error', (e) => retry(`tunnel could not start: ${short(e)}`));
  child.on('exit', (code) => retry(`tunnel stopped (${code}) ${err}`.trim()));

  // the tunnel needs a moment before the first request can pass
  for (let i = 0; i < 6; i++) {
    await sleep(3000);
    if (child.exitCode !== null) return;
    try {
      const t = await warpTrace();
      if (t.warp === 'on' || t.warp === 'plus') {
        state.warp = { status: 'up', detail: '', colo: `${t.colo} ${t.loc}`.trim(), since: new Date().toISOString() };
        console.log(`[WARP] ✅ tunnel up (${state.warp.colo})`);
        // came up after the first check already ran: check the routes again now
        if (state.selftest.at) selfTest().catch(() => {});
        return;
      }
      state.warp = { status: 'no-warp', detail: `trace says warp=${t.warp || 'unknown'}`, colo: '', since: null };
    } catch (e) {
      state.warp = { status: 'unreachable', detail: short(e), colo: '', since: null };
    }
  }
  console.error('[WARP] ⚠️ tunnel started but no traffic passes:', state.warp.detail);
}

// --- running yt-dlp over the routes ---------------------------------------------

// A tunnel route serves real requests only after the self-check has seen it work.
// An unproven route could hang and turn a quick "try again" into a long wait.
function routeOrder() {
  const usable = ROUTES.filter((r) => !r.warp || (state.warp.status === 'up' && state.selftest.results[r.name] === 'ok'));
  return [...usable.filter((r) => r.name === state.preferred), ...usable.filter((r) => r.name !== state.preferred)];
}

// run(routeArgs) does one yt-dlp call and returns its result or throws.
// budgetMs: the whole request, all routes together, never runs longer than this.
async function overRoutes(label, run, beforeRetry = () => {}, budgetMs = 110000) {
  const tried = [];
  let botMessage = '';
  let last = '';
  const deadline = Date.now() + budgetMs;
  for (const route of routeOrder()) {
    const left = deadline - Date.now();
    if (left < 15000) break;
    try {
      const result = await run(route.args, left);
      count(route.name, true);
      if (state.preferred !== route.name) console.log(`[${label}] route "${route.name}" worked, using it first from now on`);
      state.preferred = route.name;
      return { result, route: route.name, tried };
    } catch (e) {
      last = short(e);
      const c = count(route.name, false);
      c.lastError = last.slice(0, 200);
      tried.push({ route: route.name, error: last.slice(0, 200) });
      console.error(`[${label}] ❌ route "${route.name}" failed:`, last);
      if (BOT_CHECK.test(last) && !botMessage) botMessage = last;
      beforeRetry();
      if (PERMANENT.test(last)) break;
    }
  }
  const error = new Error(botMessage || last || 'No route to YouTube is available');
  error.tried = tried;
  throw error;
}

async function selfTest() {
  const results = {};
  const details = {};
  for (const route of ROUTES) {
    if (route.warp && state.warp.status !== 'up') { results[route.name] = 'skipped (tunnel not up)'; continue; }
    try {
      await execFileAsync(
        'yt-dlp',
        [...BASE_ARGS, ...route.args, '-v', '-f', 'bestaudio/best', '--simulate', '--print', 'id', SELFTEST_URL],
        { timeout: 75000, maxBuffer: 10 * 1024 * 1024 }
      );
      results[route.name] = 'ok';
    } catch (e) {
      const why = short(e);
      results[route.name] = BOT_CHECK.test(why) || BOT_CHECK.test(e?.stderr || '') ? 'refused: bot check' : `failed: ${why.slice(0, 300)}`;
      if (!/bot check/.test(results[route.name])) details[route.name] = tail(e);
    }
  }
  state.selftest = { at: new Date().toISOString(), results, details };
  const firstOk = ROUTES.find((r) => results[r.name] === 'ok');
  if (firstOk) state.preferred = firstOk.name;
  console.log('[SelfTest]', JSON.stringify(results), '→ first route:', state.preferred);
}

// ---------------------------------------------------------------------------

app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-service-secret');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

app.use(express.json());

// Nothing secret here: no addresses, no keys, no video links.
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'YouTube Audio Extractor',
    ytdlp: state.ytdlp,
    firstRoute: state.preferred,
    warp: { status: state.warp.status, exit: state.warp.colo, detail: state.warp.detail.slice(0, 200) },
    pot: { status: state.pot.status, detail: state.pot.detail.slice(0, 200) },
    selftest: state.selftest,
    counts: state.counts,
  });
});

// Auth: enforced only when SHARED_SECRET is set in Railway
function requireSecret(req, res, next) {
  if (!SHARED_SECRET) return next();
  if (req.get('x-service-secret') !== SHARED_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

function validUrl(raw) {
  try {
    const u = new URL(raw);
    return ['http:', 'https:'].includes(u.protocol);
  } catch {
    return false;
  }
}

app.post('/extract', requireSecret, async (req, res) => {
  try {
    const { url } = req.body || {};
    if (!url || !validUrl(url)) {
      return res.status(400).json({ error: 'A valid URL is required' });
    }
    console.log(`[Extract] Processing: ${url}`);

    const { result, route } = await overRoutes('Extract', (routeArgs, left) =>
      execFileAsync(
        'yt-dlp',
        [...BASE_ARGS, ...routeArgs, '-f', 'bestaudio/best', '--get-url', url],
        { timeout: Math.min(60000, left), maxBuffer: 10 * 1024 * 1024 }
      )
    );

    const audioUrl = result.stdout.trim().split('\n')[0];
    if (!audioUrl) {
      return res.status(500).json({ error: 'Failed to extract audio URL' });
    }
    console.log(`[Extract] ✅ Success via "${route}"`);
    res.json({ audioUrl });
  } catch (error) {
    const details = short(error);
    console.error('[Extract] ❌ Error:', details);
    res.status(500).json({ error: 'Failed to extract audio', details, tried: error.tried || [] });
  }
});

app.post('/download', requireSecret, async (req, res) => {
  let base = null;
  // removes the finished file and anything a failed attempt left behind
  const cleanup = () => {
    if (!base) return;
    const dir = path.dirname(base);
    const prefix = path.basename(base);
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith(prefix)) fs.unlink(path.join(dir, f), () => {});
      }
    } catch {}
  };

  try {
    const { url } = req.body || {};
    if (!url || !validUrl(url)) {
      return res.status(400).json({ error: 'A valid URL is required' });
    }
    console.log(`[Download] Processing: ${url}`);

    base = path.join(
      os.tmpdir(),
      `youtube_${Date.now()}_${Math.random().toString(36).substring(7)}`
    );

    const { route } = await overRoutes(
      'Download',
      (routeArgs, left) =>
        execFileAsync(
          'yt-dlp',
          [
            ...BASE_ARGS,
            ...routeArgs,
            '-f', 'bestaudio/best',
            '-x', '--audio-format', 'mp3',
            '-o', `${base}.%(ext)s`,
            url,
          ],
          { timeout: Math.min(180000, left), maxBuffer: 10 * 1024 * 1024 }
        ),
      cleanup,
      180000
    );

    const mp3File = `${base}.mp3`;
    if (!fs.existsSync(mp3File)) throw new Error('Downloaded file not found');

    const fileSize = fs.statSync(mp3File).size;
    console.log(`[Download] ✅ Success via "${route}" (${(fileSize / 1024 / 1024).toFixed(2)} MB)`);

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Disposition', 'attachment; filename="audio.mp3"');
    res.setHeader('Content-Length', fileSize);

    const stream = fs.createReadStream(mp3File);
    stream.pipe(res);
    res.on('close', cleanup);
    stream.on('error', (err) => {
      console.error('[Download] Stream error:', err);
      cleanup();
    });
  } catch (error) {
    const details = short(error);
    console.error('[Download] ❌ Error:', details);
    cleanup();
    res.status(500).json({ error: 'Failed to download audio', details, tried: error.tried || [] });
  }
});

app.listen(PORT, '0.0.0.0', async () => {
  console.log(`✅ YouTube audio extraction service running on port ${PORT}`);
  try {
    state.ytdlp = (await execFileAsync('yt-dlp', ['--version'], { timeout: 20000 })).stdout.trim();
  } catch (e) {
    state.ytdlp = `unknown (${short(e).slice(0, 80)})`;
  }
  startPot();
  await startWarp();
  await sleep(4000);
  await selfTest();
  setInterval(() => selfTest().catch(() => {}), SELFTEST_EVERY_MS).unref();
});
