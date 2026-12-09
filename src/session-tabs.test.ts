/**
 * Session bookkeeping (session-tabs.ts) against an in-memory stand-in for
 * BrowserManager, with a clock the test moves by hand. The real browser path
 * is covered by session-e2e.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { TabScope } from './browser-manager';
import { buildSpawnEnv } from './browser-skill-commands';
import {
  createSessionTabs, DEFAULT_IDLE_MINUTES, DEFAULT_MAX_SESSIONS, SESSION_NOTICE_HEADER,
  type SessionHost, type SessionRequest, type SessionResult,
} from './session-tabs';

const MINUTE = 60_000;

class FakeHost implements SessionHost {
  readonly scope = new AsyncLocalStorage<TabScope>();
  readonly tabs = new Map<number, { url: string; owner: string | null }>();
  mode: 'launched' | 'headed' = 'launched';
  sharedTab = 1;
  private nextId = 2;

  constructor() {
    this.tabs.set(1, { url: 'http://shared/', owner: null });
  }

  runInTab<T>(scope: TabScope, fn: () => Promise<T>): Promise<T> { return this.scope.run(scope, fn); }
  async newTab(_url?: string, clientId?: string): Promise<number> {
    await Promise.resolve();
    const id = this.nextId++;
    const scope = this.scope.getStore();
    this.tabs.set(id, { url: 'about:blank', owner: clientId ?? scope?.owner ?? null });
    if (scope) scope.tabId = id; else this.sharedTab = id;
    return id;
  }
  async closeTab(id?: number): Promise<void> { this.tabs.delete(id ?? this.activeTab()); }
  hasTab(tabId: number): boolean { return this.tabs.has(tabId); }
  resolveScopeTab(scope: TabScope): number {
    if (this.tabs.get(scope.tabId)?.owner !== scope.owner) {
      const owned = this.tabsOwnedBy(scope.owner);
      if (owned.length > 0) scope.tabId = owned[owned.length - 1]!;
    }
    return scope.tabId;
  }
  tabsOwnedBy(owner: string): number[] {
    return [...this.tabs].filter(([, t]) => t.owner === owner).map(([id]) => id).sort((a, b) => a - b);
  }
  releaseTabsOwnedBy(owner: string): number[] {
    const ids = this.tabsOwnedBy(owner);
    for (const id of ids) this.tabs.get(id)!.owner = null;
    return ids;
  }
  tabUrl(tabId: number): string | null { return this.tabs.get(tabId)?.url ?? null; }
  getConnectionMode(): 'launched' | 'headed' { return this.mode; }

  /** What a command handler sees as "the active tab". */
  activeTab(): number {
    const scope = this.scope.getStore();
    return scope ? this.resolveScopeTab(scope) : this.sharedTab;
  }
}

function setup(env: Record<string, string> = {}) {
  const host = new FakeHost();
  const clock = { now: 1_000_000 };
  const sessions = createSessionTabs({ now: () => clock.now, env });
  /** Run a command; `goto` sets the URL of whatever tab it lands on. */
  const run = (command: string, extra: Partial<SessionRequest> = {}, client: { clientId: string } | null = null, work?: () => Promise<void>) =>
    sessions.runInRequestTab(host, { command, ...extra }, client, async (): Promise<SessionResult> => {
      const tab = host.activeTab();
      if (command === 'goto') host.tabs.get(tab)!.url = extra.args?.[0] ?? 'about:blank';
      if (work) await work();
      return { status: 200, result: `${command}@${tab}` };
    });
  const error = (r: SessionResult) => JSON.parse(r.result) as { error: string; hint: string; code: string };
  return { host, clock, sessions, run, error };
}

describe('a request without a session', () => {
  test('runs as it always did: no scope, no new tab, no session', async () => {
    const { host, sessions, run } = setup();
    const r = await run('goto', { args: ['http://x/'] });
    expect(r).toEqual({ status: 200, result: 'goto@1' });
    expect(host.tabs.size).toBe(1);
    expect(host.tabs.get(1)!.url).toBe('http://x/');
    expect(sessions.sessionNames()).toEqual([]);
  });

  test('an empty or missing session name is no session', async () => {
    const { host, run } = setup();
    for (const session of ['', null, undefined]) expect((await run('url', { session })).result).toBe('url@1');
    expect(host.tabs.size).toBe(1);
  });

  test('an explicit tab id wins over a session name', async () => {
    const { host, sessions, run } = setup();
    expect((await run('url', { tabId: 1, session: 'a' })).result).toBe('url@1');
    expect(host.tabs.size).toBe(1);
    expect(sessions.sessionNames()).toEqual([]);
  });

  test('daemon commands never open a session tab', async () => {
    const { host, run } = setup();
    for (const command of ['status', 'stop', 'restart']) await run(command, { session: 'a' });
    expect(host.tabs.size).toBe(1);
  });
});

describe('two sessions', () => {
  test('keep separate active tabs and leave the shared tab alone', async () => {
    const { host, run } = setup();
    await run('goto', { session: 'a', args: ['http://a/'] });
    await run('goto', { session: 'b', args: ['http://b/'] });
    const [a] = host.tabsOwnedBy('session:a');
    const [b] = host.tabsOwnedBy('session:b');
    expect(a).not.toBe(b);
    expect(host.tabUrl(a!)).toBe('http://a/');
    expect(host.tabUrl(b!)).toBe('http://b/');
    expect((await run('url', { session: 'a' })).result).toBe(`url@${a}`);
    expect((await run('url', { session: 'b' })).result).toBe(`url@${b}`);
    expect((await run('url')).result).toBe('url@1');
    expect(host.sharedTab).toBe(1);
    expect(host.tabUrl(1)).toBe('http://shared/');
  });

  test('overlapping commands each stay on their own tab', async () => {
    const { host, run } = setup();
    const seen: string[] = [];
    const slow = (name: string, ms: number) => run('goto', { session: name, args: [`http://${name}/`] }, null, async () => {
      await new Promise((r) => setTimeout(r, ms));
      seen.push(`${name}:${host.tabUrl(host.activeTab())}`);
    });
    await Promise.all([slow('a', 30), slow('b', 10), slow('c', 20)]);
    expect(seen.sort()).toEqual(['a:http://a/', 'b:http://b/', 'c:http://c/']);
  });

  test('parallel first commands of one session open a single tab', async () => {
    const { host, run } = setup();
    await Promise.all([1, 2, 3, 4].map(() => run('url', { session: 'e' })));
    expect(host.tabsOwnedBy('session:e')).toHaveLength(1);
  });

  test('the first command reports the new tab in a header, not in the output', async () => {
    const { run } = setup();
    const first = await run('url', { session: 'a' });
    expect(first.result).toMatch(/^url@\d+$/);
    expect(first.headers?.[SESSION_NOTICE_HEADER]).toMatch(/^session a uses new blank tab \d+;/);
    expect((await run('url', { session: 'a' })).headers).toBeUndefined();
  });
});

describe('idle expiry', () => {
  test('the default is 120 minutes', () => {
    expect(DEFAULT_IDLE_MINUTES).toBe(120);
  });

  test('a session idle past the limit is closed on the next session command', async () => {
    const { host, clock, sessions, run, error } = setup();
    await run('goto', { session: 'old', args: ['http://old/'] });
    clock.now += 119 * MINUTE;
    await run('url', { session: 'other' });
    expect(host.tabsOwnedBy('session:old')).toHaveLength(1);

    clock.now += 121 * MINUTE;
    await run('url', { session: 'third' });
    expect(host.tabsOwnedBy('session:old')).toHaveLength(0);
    // `other` was used 121 minutes ago as well, so it went with it.
    expect(sessions.sessionNames()).toEqual(['third']);

    const read = await run('text', { session: 'old' });
    expect(read.status).toBe(409);
    expect(error(read).code).toBe('ABX_SESSION_TAB_RESET');
    expect(error(read).error).toContain('http://old/');

    const reopened = await run('goto', { session: 'old', args: ['http://again/'] });
    expect(reopened.status).toBe(200);
    expect(host.tabsOwnedBy('session:old')).toHaveLength(1);
    expect((await run('text', { session: 'old' })).status).toBe(200);
  });

  test('using a session keeps it alive', async () => {
    const { host, clock, run } = setup();
    await run('url', { session: 'busy' });
    for (let i = 0; i < 5; i++) {
      clock.now += 100 * MINUTE;
      await run('url', { session: 'busy' });
      await run('url', { session: 'other' });
    }
    expect(host.tabsOwnedBy('session:busy')).toHaveLength(1);
  });

  test('a command from a caller without a session does not sweep', async () => {
    const { host, clock, run } = setup();
    await run('url', { session: 'old' });
    clock.now += 500 * MINUTE;
    await run('url');
    expect(host.tabsOwnedBy('session:old')).toHaveLength(1);
  });

  test('ABX_SESSION_IDLE_MINUTES changes the limit and 0 turns it off', async () => {
    const short = setup({ ABX_SESSION_IDLE_MINUTES: '5' });
    await short.run('url', { session: 'old' });
    short.clock.now += 6 * MINUTE;
    await short.run('url', { session: 'other' });
    expect(short.host.tabsOwnedBy('session:old')).toHaveLength(0);

    const never = setup({ ABX_SESSION_IDLE_MINUTES: '0' });
    await never.run('url', { session: 'old' });
    never.clock.now += 100_000 * MINUTE;
    await never.run('url', { session: 'other' });
    expect(never.host.tabsOwnedBy('session:old')).toHaveLength(1);
  });

  test('in headed mode the tab is handed back, not closed', async () => {
    const { host, clock, run } = setup();
    host.mode = 'headed';
    await run('url', { session: 'old' });
    const [tab] = host.tabsOwnedBy('session:old');
    clock.now += 121 * MINUTE;
    await run('url', { session: 'other' });
    expect(host.hasTab(tab!)).toBe(true);
    expect(host.tabs.get(tab!)!.owner).toBeNull();
  });
});

describe('the session limit', () => {
  test('the default is 16', () => {
    expect(DEFAULT_MAX_SESSIONS).toBe(16);
  });

  test('a 17th session drops the least recently used one', async () => {
    const { host, clock, sessions, run, error } = setup();
    for (let i = 1; i <= 16; i++) {
      await run('goto', { session: `s${i}`, args: [`http://s${i}/`] });
      clock.now += 1000;
    }
    // s1 is the oldest by creation; using it now makes s2 the least recent.
    await run('url', { session: 's1' });
    clock.now += 1000;
    expect(sessions.sessionNames()).toHaveLength(16);

    expect((await run('url', { session: 's17' })).status).toBe(200);
    expect(sessions.sessionNames()).toHaveLength(16);
    expect(sessions.sessionNames()).not.toContain('s2');
    expect(sessions.sessionNames()).toContain('s1');
    expect(host.tabsOwnedBy('session:s2')).toHaveLength(0);
    expect(host.tabsOwnedBy('session:s17')).toHaveLength(1);

    const read = await run('url', { session: 's2' });
    expect(read.status).toBe(409);
    expect(error(read).error).toContain('http://s2/');
  });

  test('a new session is refused while every other session is running a command', async () => {
    const { host, run, error } = setup({ ABX_MAX_SESSIONS: '2' });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const busy = [run('url', { session: 'a' }, null, () => gate), run('url', { session: 'b' }, null, () => gate)];
    await new Promise((r) => setTimeout(r, 10));

    const refused = await run('url', { session: 'c' });
    expect(refused.status).toBe(429);
    expect(error(refused).code).toBe('ABX_SESSION_LIMIT');
    expect(host.tabsOwnedBy('session:c')).toHaveLength(0);

    release();
    await Promise.all(busy);
    expect((await run('url', { session: 'c' })).status).toBe(200);
    expect(host.tabsOwnedBy('session:c')).toHaveLength(1);
  });

  test('a limit below 1 falls back to the default instead of refusing every session', async () => {
    const { run } = setup({ ABX_MAX_SESSIONS: '0' });
    expect((await run('url', { session: 'a' })).status).toBe(200);
    expect((await run('url', { session: 'b' })).status).toBe(200);
  });

  test('existing sessions keep working at the limit', async () => {
    const { run } = setup({ ABX_MAX_SESSIONS: '2' });
    await run('url', { session: 'a' });
    await run('url', { session: 'b' });
    expect((await run('url', { session: 'a' })).status).toBe(200);
    expect((await run('url', { session: 'b' })).status).toBe(200);
  });
});

describe('a session whose tab was closed from outside', () => {
  test('refuses reads with the last URL, and goto or newtab reopens it', async () => {
    const { host, run, error } = setup();
    await run('goto', { session: 'a', args: ['http://a/'] });
    const [tab] = host.tabsOwnedBy('session:a');
    host.tabs.delete(tab!);

    const read = await run('text', { session: 'a' });
    expect(read.status).toBe(409);
    expect(error(read).code).toBe('ABX_SESSION_TAB_RESET');
    expect(error(read).error).toContain('http://a/');
    expect(host.tabsOwnedBy('session:a')).toHaveLength(0);

    const reopened = await run('newtab', { session: 'a' });
    expect(reopened.status).toBe(200);
    expect(reopened.headers?.[SESSION_NOTICE_HEADER]).toContain('new tab');
    expect(host.tabsOwnedBy('session:a')).toHaveLength(1);
  });

  test('moves to its other tab when it still has one', async () => {
    const { host, run } = setup();
    await run('url', { session: 'a' });
    const [first] = host.tabsOwnedBy('session:a');
    await run('newtab', { session: 'a' }, null, async () => { await host.newTab(); });
    const second = host.tabsOwnedBy('session:a')[1]!;
    expect((await run('url', { session: 'a' })).result).toBe(`url@${second}`);
    host.tabs.delete(second);
    expect((await run('url', { session: 'a' })).result).toBe(`url@${first}`);
  });
});

describe('who may name a session', () => {
  test('a scoped client is refused and opens no tab', async () => {
    const { host, run, error } = setup();
    const r = await run('url', { session: 'z' }, { clientId: 'remote-agent' });
    expect(r.status).toBe(403);
    expect(error(r).code).toBe('ABX_SESSION_ROOT_ONLY');
    expect(host.tabs.size).toBe(1);
  });

  test('a session the CLI detected on its own is ignored for a scoped client', async () => {
    const { host, run } = setup();
    const r = await run('url', { session: 'agent-42', sessionAuto: true }, { clientId: 'remote-agent' });
    expect(r).toEqual({ status: 200, result: 'url@1' });
    expect(host.tabs.size).toBe(1);
  });

  test('the root client may', async () => {
    const { host, run } = setup();
    expect((await run('url', { session: 'a' }, { clientId: 'root' })).status).toBe(200);
    expect(host.tabsOwnedBy('session:a')).toHaveLength(1);
  });

  test('invalid names are refused', async () => {
    const { host, run, error } = setup();
    for (const session of ['bad name!', 'a/b', 'x'.repeat(65)]) {
      const r = await run('url', { session });
      expect(r.status).toBe(400);
      expect(error(r).code).toBe('ABX_SESSION_INVALID');
    }
    expect(host.tabs.size).toBe(1);
  });
});

describe('a skill started from a session', () => {
  const base = { trusted: false, port: 4321, skillToken: 'tok' };

  test('is pinned to the session tab', () => {
    expect(buildSpawnEnv({ ...base, tabId: 7 }).BROWSE_TAB).toBe('7');
  });

  test('without a session the untrusted environment carries no tab', () => {
    expect(buildSpawnEnv(base).BROWSE_TAB).toBeUndefined();
  });
});
