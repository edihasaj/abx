/**
 * End-to-end checks for per-session tabs against real abx daemons.
 *
 * Each describe block owns one daemon with its own scratch state dir under
 * /tmp, so none of them touches the user's real daemon. The CLI runs through
 * async Bun.spawn, not spawnSync: the fixture server lives in this process,
 * and a blocking spawnSync would stop it answering the daemon's page loads.
 *
 * The limit and idle checks run in their own daemons. A shared daemon would
 * let the idle sweep drop sessions that the LRU check expects to see dropped.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

setDefaultTimeout(120_000);

const REPO = resolve(import.meta.dir, '..');
const chromeReady = existsSync(process.env.ABX_CHROMIUM_PATH || chromium.executablePath());

type Env = Record<string, string>;
interface Daemon { dir: string; stateFile: string; env: Env }
interface Run { code: number; stdout: string; stderr: string }

// ─── Fixture server (in this process) ───────────────────────

let server: ReturnType<typeof Bun.serve> | undefined;
const origin = () => `http://127.0.0.1:${server!.port}`;
/** A page whose <title> and URL both name it, e.g. page('a') → .../page?s=a with title a. */
const page = (name: string) => `${origin()}/page?s=${name}`;

function html(title: string): Response {
  return new Response(`<!doctype html><title>${title}</title><h1>${title}</h1>`, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

// ─── Daemons and CLI calls ──────────────────────────────────

function makeDaemon(extra: Env = {}): Daemon {
  const dir = mkdtempSync('/tmp/abx-session-e2e-');
  mkdirSync(join(dir, '.state'), { recursive: true });
  const stateFile = join(dir, '.state', 'browse.json');
  const env: Env = { ...(process.env as Env) };
  for (const key of ['BROWSE_TAB', 'ABX_MAX_SESSIONS', 'ABX_SESSION_IDLE_MINUTES']) delete env[key];
  Object.assign(env, { BROWSE_STATE_FILE: stateFile, BROWSE_PARENT_PID: '0', ABX_SESSION: 'off' }, extra);
  return { dir, stateFile, env };
}

async function abx(
  d: Daemon,
  args: string[],
  opts: { env?: Env; input?: string; timeout?: number } = {},
): Promise<Run> {
  const proc = Bun.spawn([process.execPath, 'run', 'src/cli.ts', ...args], {
    cwd: REPO,
    env: { ...d.env, ...opts.env },
    stdin: opts.input === undefined ? 'ignore' : new Blob([opts.input]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill(), opts.timeout ?? 30_000);
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code: code ?? -1, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function pidOf(stateFile: string): number | undefined {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')).pid;
  } catch {
    return undefined;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Stop the daemon with its own `stop`; if that fails, signal the exact pid from its state file. */
async function stopDaemon(d: Daemon | undefined): Promise<void> {
  if (!d) return;
  const pid = pidOf(d.stateFile);
  await abx(d, ['stop'], { timeout: 20_000 });
  if (pid !== undefined && alive(pid)) process.kill(pid, 'SIGTERM');
  rmSync(d.dir, { recursive: true, force: true });
}

// ─── Output helpers ─────────────────────────────────────────

/** The `tabs` line whose URL ends in ?s=<name>. */
function lineFor(tabs: string, name: string): string | undefined {
  const pattern = new RegExp(`\\?s=${name}(\\s|$)`);
  return tabs.split('\n').find(l => pattern.test(l));
}

function idOf(tabs: string, name: string): number {
  const id = lineFor(tabs, name)?.match(/\[(\d+)\]/)?.[1];
  if (!id) throw new Error(`no tab for ${name} in:\n${tabs}`);
  return Number(id);
}

// ─── Main daemon: default limits ────────────────────────────

describe.skipIf(!chromeReady)('per-session tabs on one daemon', () => {
  let d: Daemon;
  let rootId = 0;
  let aId = 0;
  let bId = 0;

  beforeAll(() => { d = makeDaemon(); });
  afterAll(() => stopDaemon(d));

  test('1. no session: goto and url use the shared tab; tabs prints one plain line', async () => {
    // The first CLI call starts the daemon, so it gets the longer wait.
    const go = await abx(d, ['goto', `${origin()}/`], { timeout: 60_000 });
    expect(go.code).toBe(0);
    expect((await abx(d, ['url'])).stdout).toBe(`${origin()}/\n`);
    const tabs = (await abx(d, ['tabs'])).stdout;
    expect(tabs).toMatch(/^→ \[\d+\] root — http:\/\/127\.0\.0\.1:\d+\/\n$/);
    rootId = Number(tabs.match(/\[(\d+)\]/)![1]);
  });

  test('2. two sessions keep separate active tabs', async () => {
    expect((await abx(d, ['goto', page('a'), '--session', 'a'])).code).toBe(0);
    expect((await abx(d, ['goto', page('b'), '--session', 'b'])).code).toBe(0);
    expect((await abx(d, ['url', '--session', 'a'])).stdout).toBe(`${page('a')}\n`);
    expect((await abx(d, ['url', '--session', 'b'])).stdout).toBe(`${page('b')}\n`);
    expect((await abx(d, ['js', 'document.title', '--session', 'a'])).stdout.trim()).toBe('a');
    expect((await abx(d, ['js', 'document.title', '--session', 'b'])).stdout.trim()).toBe('b');
    expect((await abx(d, ['url'])).stdout).toBe(`${origin()}/\n`);
  });

  test('3. no session: tabs lists every tab, marks the shared tab, and suffixes session tabs', async () => {
    const tabs = (await abx(d, ['tabs'])).stdout;
    const lines = tabs.trimEnd().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines).toContainEqual(`→ [${rootId}] root — ${origin()}/`);
    expect(lineFor(tabs, 'a')).toMatch(/^ {2}\[\d+\] a — .*\?s=a \(session:a\)$/);
    expect(lineFor(tabs, 'b')).toMatch(/^ {2}\[\d+\] b — .*\?s=b \(session:b\)$/);
    aId = idOf(tabs, 'a');
    bId = idOf(tabs, 'b');
  });

  test('4. inside a session, tabs lists only that session tab', async () => {
    const tabs = (await abx(d, ['tabs', '--session', 'a'])).stdout;
    expect(tabs).toBe(`→ [${aId}] a — ${page('a')} (session:a)\n`);
  });

  test('5. a session cannot act on a tab it does not own', async () => {
    for (const args of [['tab', String(bId)], ['closetab', String(bId)]]) {
      const r = await abx(d, [...args, '--session', 'a']);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("is not one of this session's tabs");
    }
    expect((await abx(d, ['url', '--session', 'b'])).stdout).toBe(`${page('b')}\n`);
    expect((await abx(d, ['tabs'])).stdout).toContain(`[${bId}] b — ${page('b')} (session:b)`);
  });

  test('6. flag, env and tab-id precedence', async () => {
    const pageB = `${page('b')}\n`;
    const pageA = `${page('a')}\n`;
    const root = `${origin()}/\n`;
    expect((await abx(d, ['url'], { env: { ABX_SESSION: 'b' } })).stdout).toBe(pageB);
    expect((await abx(d, ['url', '--session', 'a'], { env: { ABX_SESSION: 'b' } })).stdout).toBe(pageA);
    expect((await abx(d, ['url', '--session', 'off'], { env: { ABX_SESSION: 'b' } })).stdout).toBe(root);
    expect((await abx(d, ['url'], { env: { ABX_SESSION: '' } })).stdout).toBe(root);
    expect((await abx(d, ['url', '--tab-id', String(rootId), '--session', 'a'])).stdout).toBe(root);
    expect((await abx(d, ['--session', 'a', 'url'])).stdout).toBe(pageA);
  });

  test('7. newtab and closetab move only the session active tab', async () => {
    expect((await abx(d, ['newtab', page('c'), '--session', 'a'])).code).toBe(0);
    expect((await abx(d, ['url', '--session', 'a'])).stdout).toBe(`${page('c')}\n`);
    expect((await abx(d, ['url'])).stdout).toBe(`${origin()}/\n`);
    expect((await abx(d, ['closetab', '--session', 'a'])).code).toBe(0);
    expect((await abx(d, ['url', '--session', 'a'])).stdout).toBe(`${page('a')}\n`);
    expect((await abx(d, ['url', '--session', 'b'])).stdout).toBe(`${page('b')}\n`);
    expect((await abx(d, ['url'])).stdout).toBe(`${origin()}/\n`);
  });

  test('8. chain on a session runs on that session tab and leaves the shared tab alone', async () => {
    const chain = JSON.stringify([['goto', page('d')], ['js', 'document.title']]);
    const r = await abx(d, ['chain', '--session', 'a'], { input: chain });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('[js] d');
    expect((await abx(d, ['url', '--session', 'a'])).stdout).toBe(`${page('d')}\n`);
    expect((await abx(d, ['url'])).stdout).toBe(`${origin()}/\n`);
  });

  test('9. first use prints a notice on stderr and keeps stdout clean', async () => {
    const r = await abx(d, ['url', '--session', 'fresh']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('about:blank\n');
    expect(r.stderr).toMatch(/\[abx\] session fresh uses new blank tab \d+/);
  });

  test('10. a session whose only tab was closed from outside refuses reads until goto reopens it', async () => {
    expect((await abx(d, ['goto', page('rs'), '--session', 'rs'])).code).toBe(0);
    const rsId = idOf((await abx(d, ['tabs', '--session', 'rs'])).stdout, 'rs');
    expect((await abx(d, ['closetab', String(rsId)])).code).toBe(0);

    const text = await abx(d, ['text', '--session', 'rs']);
    expect(text.code).toBe(1);
    expect(text.stderr).toContain('has no tab');

    const go = await abx(d, ['goto', page('rs2'), '--session', 'rs']);
    expect(go.code).toBe(0);
    expect(go.stderr).toMatch(/new tab \d+/);
    expect((await abx(d, ['url', '--session', 'rs'])).stdout).toBe(`${page('rs2')}\n`);
  });

  test('11. an invalid session name is refused', async () => {
    const r = await abx(d, ['url', '--session', 'bad name']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Invalid session name');
  });

  test('12. closing the last shared tab opens a blank shared tab instead of landing on a session tab', async () => {
    // Every tab but the root one belongs to a session by now.
    const before = (await abx(d, ['tabs'])).stdout.trimEnd().split('\n');
    expect(before.filter(l => !l.includes('(session:'))).toEqual([`→ [${rootId}] root — ${origin()}/`]);
    expect((await abx(d, ['closetab'])).code).toBe(0);

    const active = (await abx(d, ['tabs'])).stdout.split('\n').find(l => l.startsWith('→ '));
    expect(active).toMatch(/^→ \[\d+\] .* — about:blank$/);

    expect((await abx(d, ['goto', page('shared2')])).code).toBe(0);
    expect((await abx(d, ['url'])).stdout).toBe(`${page('shared2')}\n`);
    expect((await abx(d, ['url', '--session', 'a'])).stdout).toBe(`${page('d')}\n`);
    expect((await abx(d, ['url', '--session', 'b'])).stdout).toBe(`${page('b')}\n`);
  });
});

// ─── Second daemon: ABX_MAX_SESSIONS=2 ──────────────────────

describe.skipIf(!chromeReady)('least recently used session is dropped at ABX_MAX_SESSIONS', () => {
  let d: Daemon;

  beforeAll(() => { d = makeDaemon({ ABX_MAX_SESSIONS: '2' }); });
  afterAll(() => stopDaemon(d));

  test('opening s3 drops s1, and goto reopens s1 by dropping s2', async () => {
    expect((await abx(d, ['goto', page('s1'), '--session', 's1'], { timeout: 60_000 })).code).toBe(0);
    expect((await abx(d, ['goto', page('s2'), '--session', 's2'])).code).toBe(0);
    expect((await abx(d, ['goto', page('s3'), '--session', 's3'])).code).toBe(0);

    const tabs = (await abx(d, ['tabs'])).stdout;
    expect(tabs).not.toContain('?s=s1');
    expect(tabs).toContain('?s=s2');
    expect(tabs).toContain('?s=s3');

    const gone = await abx(d, ['url', '--session', 's1']);
    expect(gone.code).toBe(1);
    expect(gone.stderr).toContain('has no tab');

    expect((await abx(d, ['goto', page('s1'), '--session', 's1'])).code).toBe(0);
    expect((await abx(d, ['url', '--session', 's1'])).stdout).toBe(`${page('s1')}\n`);

    // s2 was now the least recently used idle session, so reopening s1 dropped it.
    const s2 = await abx(d, ['url', '--session', 's2']);
    expect(s2.code).toBe(1);
    expect(s2.stderr).toContain('has no tab');
  });
});

// ─── Third daemon: ABX_SESSION_IDLE_MINUTES=0.02 (1.2 seconds) ─

describe.skipIf(!chromeReady)('idle session is dropped on the next command from another session', () => {
  let d: Daemon;

  beforeAll(() => { d = makeDaemon({ ABX_SESSION_IDLE_MINUTES: '0.02' }); });
  afterAll(() => stopDaemon(d));

  test('old goes idle, then a command in another session drops its tab', async () => {
    expect((await abx(d, ['goto', page('old'), '--session', 'old'], { timeout: 60_000 })).code).toBe(0);
    await Bun.sleep(2000);
    expect((await abx(d, ['goto', page('other'), '--session', 'other'])).code).toBe(0);

    const tabs = (await abx(d, ['tabs'])).stdout;
    expect(tabs).not.toContain('?s=old');
    expect(tabs).toContain('?s=other');

    const r = await abx(d, ['url', '--session', 'old']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('has no tab');
  });
});

// ─── Fixture lifecycle ──────────────────────────────────────

beforeAll(() => {
  if (!chromeReady) return;
  server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/') return html('root');
      if (url.pathname === '/page') return html(url.searchParams.get('s') ?? 'none');
      return new Response('not found', { status: 404 });
    },
  });
});

afterAll(() => {
  server?.stop(true);
  server = undefined;
});
