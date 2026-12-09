/**
 * Which session a CLI call belongs to, so agents that share one daemon each
 * get their own tabs. Ported from gstack's `browse/src/session-name.ts` (MIT,
 * see NOTICE.md).
 *
 * Precedence: an explicit tab (--tab-id, BROWSE_TAB) wins and sends no
 * session; then --session <name>; then ABX_SESSION; then the agent harness the
 * call runs under. An empty value or "off" turns sessions off at that level.
 *
 * The harness is the nearest ancestor process that is a known agent. Every
 * tool call an agent makes starts a fresh shell under the same agent process,
 * so that process id names the agent across calls without any exported
 * variable having to survive between them. Only known agent harnesses get an
 * automatic session; a human terminal keeps the shared active tab.
 *
 * Unlike upstream, the walk does not stop at the first ancestor that is not a
 * shell: a call wrapped in `timeout`, `xargs`, `make` or a script would
 * otherwise be named after the wrapper and get a new session on every call.
 */
import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';

export interface ProcInfo { ppid: number; comm: string }
export type ProcLookup = (pid: number) => ProcInfo | null;
export interface SessionChoice { session?: string; auto?: boolean }

const AGENT_HARNESSES = new Set(['claude', 'codex', 'cursor-agent', 'gemini', 'opencode', 'amp', 'droid']);
/** Harnesses that host every agent session on the machine in one process. */
const SHARED_HARNESSES = new Set(['capy-server']);
const MAX_HOPS = 16;
/** Claude Code installed natively runs as a binary named after its version. */
const VERSION_NAME = /^\d+\.\d+\.\d+/;

function isOff(value: string): boolean {
  return value === '' || value === 'off';
}

/** Strip `--session <name>` from args, the way extractTabId strips --tab-id. */
export function extractSession(args: string[]): { session: string | undefined; args: string[] } {
  const stripped: string[] = [];
  let session: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--session') session = args[++i] ?? session;
    else stripped.push(args[i]!);
  }
  return { session, args: stripped };
}

/**
 * The nearest ancestor of `pid` (itself included) that is an agent harness, or
 * null. A harness shared by every agent on the machine ends the walk with no
 * result. With `claudeCode` set (the caller's shell was started by Claude
 * Code), a process named like a version or `node` counts when no ancestor has
 * a known name, because Claude Code also runs under those names.
 */
export function harnessOf(pid: number, lookup: ProcLookup, claudeCode = false): { pid: number; comm: string } | null {
  let current = pid;
  let versionNamed: { pid: number; comm: string } | null = null;
  let node: { pid: number; comm: string } | null = null;
  for (let hops = 0; hops < MAX_HOPS && current > 1; hops++) {
    const info = lookup(current);
    if (!info) break;
    if (SHARED_HARNESSES.has(info.comm)) return null;
    if (AGENT_HARNESSES.has(info.comm)) return { pid: current, comm: info.comm };
    if (!versionNamed && VERSION_NAME.test(info.comm)) versionNamed = { pid: current, comm: info.comm };
    if (!node && info.comm === 'node') node = { pid: current, comm: info.comm };
    current = info.ppid;
  }
  return claudeCode ? versionNamed ?? node : null;
}

export function autoSessionName(env: NodeJS.ProcessEnv, parentPid: number, lookup: ProcLookup): string | undefined {
  const harness = harnessOf(parentPid, lookup, env.CLAUDECODE === '1');
  return harness ? `agent-${harness.pid}` : undefined;
}

export function chooseSession(opts: {
  hasTab: boolean;
  flag: string | undefined;
  env: NodeJS.ProcessEnv;
  parentPid: number;
  lookup: ProcLookup;
}): SessionChoice {
  if (opts.hasTab) return {};
  if (opts.flag !== undefined) return isOff(opts.flag) ? {} : { session: opts.flag };
  const fromEnv = opts.env.ABX_SESSION;
  if (fromEnv !== undefined) return isOff(fromEnv) ? {} : { session: fromEnv };
  const auto = autoSessionName(opts.env, opts.parentPid, opts.lookup);
  return auto ? { session: auto, auto: true } : {};
}

function basename(comm: string): string {
  const name = comm.trim().split('/').pop() ?? '';
  return name.startsWith('-') ? name.slice(1) : name;
}

/** Linux reads /proc; macOS asks `ps` about one process per step; anything else has no automatic session. */
export function systemProcLookup(): ProcLookup {
  if (process.platform === 'linux') {
    return (pid) => {
      try {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const open = stat.indexOf('(');
        const close = stat.lastIndexOf(')');
        const ppid = Number(stat.slice(close + 2).split(' ')[1]);
        return Number.isFinite(ppid) ? { ppid, comm: basename(stat.slice(open + 1, close)) } : null;
      } catch {
        return null;
      }
    };
  }
  if (process.platform !== 'darwin') return () => null;
  // One process per call costs about 4 ms; the whole table (`ps -A`) costs
  // about 40 ms on a busy Mac, and the walk is usually two or three steps.
  return (pid) => {
    const ps = spawnSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 });
    const m = (ps.stdout ?? '').match(/^\s*(\d+)\s+(.+)$/m);
    return m ? { ppid: Number(m[1]), comm: basename(m[2]!) } : null;
  };
}
