/**
 * Per-session tabs for agents that share one abx daemon. Ported from gstack's
 * `browse/src/session-tabs.ts` (MIT, see NOTICE.md).
 *
 * A request that names a session runs inside BrowserManager.runInTab with a
 * scope owned by `session:<name>`. The session's first command opens its own
 * tab, and every later command, chain subcommands included, resolves to that
 * session's tabs without moving the daemon's shared active tab. Sessions
 * isolate tab routing only: cookies and storage stay shared by every tab in
 * the browser.
 *
 * A request without a session name, or with an explicit tab id, skips all of
 * this and takes the code path it always took.
 *
 * Only the root token may name a session, so a paired or tunnel agent cannot
 * open tabs through it. A session the CLI derived on its own is ignored for
 * such a client instead of being refused.
 */
import type { TabScope } from './browser-manager';

export interface SessionResult {
  status: number;
  result: string;
  json?: boolean;
  headers?: Record<string, string>;
}

/** The part of BrowserManager that sessions need. */
export interface SessionHost {
  runInTab<T>(scope: TabScope, fn: () => Promise<T>): Promise<T>;
  newTab(url?: string, clientId?: string): Promise<number>;
  closeTab(id?: number): Promise<void>;
  hasTab(tabId: number): boolean;
  resolveScopeTab(scope: TabScope): number;
  tabsOwnedBy(owner: string): number[];
  releaseTabsOwnedBy(owner: string): number[];
  tabUrl(tabId: number): string | null;
  getConnectionMode(): 'launched' | 'headed';
}

export interface SessionRequest {
  command: string;
  args?: string[];
  tabId?: number | null;
  session?: string | null;
  sessionAuto?: boolean;
}

interface SessionRecord extends TabScope {
  lastUsed: number;
  inFlight: number;
  lastUrl: string;
  opening: Promise<void> | null;
}

export const SESSION_OWNER_PREFIX = 'session:';
export const SESSION_NOTICE_HEADER = 'X-Abx-Session-Notice';
export const DEFAULT_IDLE_MINUTES = 120;
export const DEFAULT_MAX_SESSIONS = 16;

const SESSION_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
/** Commands that give a session whose tab is gone a new tab. Any other command is refused, so a read never reports a blank page as the result. */
const REOPENING_COMMANDS = new Set(['goto', 'newtab']);
/** Commands about the daemon itself; they never open a session tab. */
const DAEMON_COMMANDS = new Set(['status', 'stop', 'restart']);
const MAX_DROPPED = 256;

class SessionLimitError extends Error {}

function refuse(status: number, code: string, error: string, hint: string): SessionResult {
  return { status, json: true, result: JSON.stringify({ error, hint, code }) };
}

export function createSessionTabs(opts: { now?: () => number; env?: NodeJS.ProcessEnv } = {}) {
  const now = opts.now ?? Date.now;
  const env = opts.env ?? process.env;
  const sessions = new Map<string, SessionRecord>();
  /** Sessions the idle sweep or the limit dropped, with their last URL, so a later read reports the reset instead of a blank tab. */
  const dropped = new Map<string, string>();

  function numberFromEnv(name: string, fallback: number): number {
    const raw = env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  }

  /** Close (headless) or hand back (headed) every tab of a session and forget it. */
  async function dropSession(host: SessionHost, name: string, record: SessionRecord): Promise<void> {
    sessions.delete(name);
    dropped.delete(name);
    dropped.set(name, record.lastUrl);
    if (dropped.size > MAX_DROPPED) dropped.delete(dropped.keys().next().value!);
    if (host.getConnectionMode() === 'headed') {
      // A person may be looking at the window: leave the tab open, unowned.
      host.releaseTabsOwnedBy(record.owner);
      return;
    }
    for (const id of host.tabsOwnedBy(record.owner)) await host.closeTab(id).catch(() => {});
  }

  /** Drop sessions idle past ABX_SESSION_IDLE_MINUTES (0 = never). */
  async function sweepIdle(host: SessionHost, keep: string): Promise<void> {
    const idleMinutes = numberFromEnv('ABX_SESSION_IDLE_MINUTES', DEFAULT_IDLE_MINUTES);
    if (idleMinutes === 0) return;
    const cutoff = now() - idleMinutes * 60_000;
    for (const [name, record] of [...sessions]) {
      if (name === keep || record.inFlight > 0 || record.opening || record.lastUsed > cutoff) continue;
      await dropSession(host, name, record);
    }
  }

  /** Make room for session `name` by dropping the least recently used idle session. */
  async function makeRoom(host: SessionHost, name: string): Promise<boolean> {
    const others = [...sessions].filter(([n]) => n !== name);
    const configured = numberFromEnv('ABX_MAX_SESSIONS', DEFAULT_MAX_SESSIONS);
    // A limit below 1 would refuse every session; treat it as unset.
    if (others.length < (configured >= 1 ? configured : DEFAULT_MAX_SESSIONS)) return true;
    const idle = others
      .filter(([, r]) => r.inFlight === 0 && !r.opening)
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
    if (!idle) return false;
    await dropSession(host, idle[0], idle[1]);
    return true;
  }

  /** Open the session's tab once; concurrent first commands share the same promise. */
  function openTab(host: SessionHost, name: string, record: SessionRecord): Promise<void> {
    record.opening ??= (async () => {
      if (!(await makeRoom(host, name))) throw new SessionLimitError();
      await host.runInTab(record, () => host.newTab(undefined, record.owner));
    })().finally(() => { record.opening = null; });
    return record.opening;
  }

  function resetRefusal(name: string, why: string, lastUrl: string): SessionResult {
    const last = lastUrl || 'about:blank';
    return refuse(409, 'ABX_SESSION_TAB_RESET',
      `Session ${name} has no tab: ${why}. It was on ${last}.`,
      `Run "goto ${last === 'about:blank' ? '<url>' : last}" or "newtab" to continue on a new tab.`);
  }

  async function runInSession<R extends SessionResult>(
    host: SessionHost, name: string, command: string, fn: () => Promise<R>,
  ): Promise<SessionResult> {
    await sweepIdle(host, name);
    let record = sessions.get(name);
    let notice = '';
    if (!record && dropped.has(name)) {
      if (!REOPENING_COMMANDS.has(command)) {
        return resetRefusal(name, 'it was closed after going idle or to make room for another session', dropped.get(name)!);
      }
      dropped.delete(name);
    }
    try {
      if (!record) {
        record = { tabId: 0, owner: SESSION_OWNER_PREFIX + name, lastUsed: now(), inFlight: 0, lastUrl: '', opening: null };
        sessions.set(name, record);
        await openTab(host, name, record);
        notice = `session ${name} uses new blank tab ${record.tabId}; the shared tab is untouched (--session off uses it)`;
      } else if (record.opening) {
        await record.opening;
      } else if (!host.hasTab(host.resolveScopeTab(record))) {
        if (!REOPENING_COMMANDS.has(command)) {
          return resetRefusal(name, `tab ${record.tabId} was closed`, record.lastUrl);
        }
        await openTab(host, name, record);
        notice = `session ${name}: its tab was closed, so this runs on new tab ${record.tabId}`;
      }
    } catch (err: any) {
      if (record && sessions.get(name) === record && !host.hasTab(host.resolveScopeTab(record))) sessions.delete(name);
      if (err instanceof SessionLimitError) {
        return refuse(429, 'ABX_SESSION_LIMIT',
          `Session limit reached: ${sessions.size} sessions are running a command.`,
          `Retry shortly, or raise ABX_MAX_SESSIONS (default ${DEFAULT_MAX_SESSIONS}).`);
      }
      return { status: 500, json: true, result: JSON.stringify({ error: `Could not open a tab for session ${name}: ${err?.message ?? err}` }) };
    }
    record.inFlight++;
    record.lastUsed = now();
    try {
      const cr = await host.runInTab(record, fn);
      return notice ? { ...cr, headers: { ...cr.headers, [SESSION_NOTICE_HEADER]: notice } } : cr;
    } finally {
      record.inFlight--;
      record.lastUsed = now();
      record.lastUrl = host.tabUrl(host.resolveScopeTab(record)) ?? record.lastUrl;
    }
  }

  /**
   * Run one command on the tabs its request names. An explicit tab id wins and
   * a request naming no session is left alone, so both keep the behaviour they
   * had before sessions existed. Chain subcommands name neither and inherit
   * the scope of the request that started them.
   */
  async function runInRequestTab<R extends SessionResult>(
    host: SessionHost,
    body: SessionRequest,
    client: { clientId: string } | null | undefined,
    fn: () => Promise<R>,
  ): Promise<SessionResult> {
    if (body.tabId !== undefined && body.tabId !== null) return fn();
    if (body.session === undefined || body.session === null || body.session === '') return fn();
    if (DAEMON_COMMANDS.has(body.command)) return fn();
    if (client && client.clientId !== 'root') {
      if (body.sessionAuto) return fn();
      return refuse(403, 'ABX_SESSION_ROOT_ONLY',
        `Client ${client.clientId} may not name a session.`,
        'Sessions are for callers of the local abx CLI. Use newtab and "tabId" instead.');
    }
    const name = String(body.session);
    if (!SESSION_NAME.test(name)) {
      return refuse(400, 'ABX_SESSION_INVALID',
        `Invalid session name ${JSON.stringify(name.slice(0, 80))}.`,
        'Use 1 to 64 of these characters: letters, digits, dot, underscore, colon, hyphen.');
    }
    return runInSession(host, name, body.command, fn);
  }

  return {
    runInRequestTab,
    /** Live session names, oldest first. */
    sessionNames: (): string[] => [...sessions.keys()],
  };
}

const daemonSessions = createSessionTabs();

/** The daemon's own session table. */
export const runInRequestTab = daemonSessions.runInRequestTab;
