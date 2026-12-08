/**
 * Which session a CLI call sends: precedence of --tab-id, --session,
 * ABX_SESSION and the agent-harness walk, and the request body built from it.
 */
import { describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildCommandBody, extractGlobalFlags } from './cli';
import { autoSessionName, chooseSession, extractSession, harnessOf, systemProcLookup, type ProcLookup } from './session-name';

const table = (rows: Record<number, [number, string]>): ProcLookup => (pid) => {
  const row = rows[pid];
  return row ? { ppid: row[0], comm: row[1] } : null;
};
// 400 bash -> 300 sh -> 200 <harness> -> 1
const under = (harness: string) => table({ 400: [300, 'bash'], 300: [200, 'sh'], 200: [1, harness] });

describe('extractSession', () => {
  test('strips --session and its value anywhere in args', () => {
    expect(extractSession(['https://x', '--session', 'a1', '--json'])).toEqual({ session: 'a1', args: ['https://x', '--json'] });
    expect(extractSession(['--session', 'a1', 'goto', 'https://x'])).toEqual({ session: 'a1', args: ['goto', 'https://x'] });
    expect(extractSession(['text'])).toEqual({ session: undefined, args: ['text'] });
  });
});

describe('harness walk', () => {
  test('skips shells to the nearest agent ancestor', () => {
    expect(harnessOf(400, under('claude'))).toEqual({ pid: 200, comm: 'claude' });
  });
  test('a wrapper between the shell and the agent does not name the session', () => {
    // 600 sh -> 500 <wrapper> -> 400 zsh -> 200 claude -> 1
    for (const wrapper of ['timeout', 'xargs', 'make', 'python3.12', 'node']) {
      const lookup = table({ 600: [500, 'sh'], 500: [400, wrapper], 400: [200, 'zsh'], 200: [1, 'claude'] });
      expect(autoSessionName({}, 600, lookup)).toBe('agent-200');
      expect(autoSessionName({ CLAUDECODE: '1' }, 600, lookup)).toBe('agent-200');
    }
  });
  test('wrapped and unwrapped calls of one agent share a session, with or without CLAUDECODE', () => {
    const lookup = table({ 600: [500, 'sh'], 500: [400, 'timeout'], 400: [200, 'zsh'], 700: [200, 'zsh'], 200: [1, 'codex'] });
    expect(autoSessionName({}, 600, lookup)).toBe(autoSessionName({}, 700, lookup));
  });
  test('the nearest agent wins when agents are nested', () => {
    const lookup = table({ 600: [500, 'zsh'], 500: [400, 'codex'], 400: [200, 'zsh'], 200: [1, 'claude'] });
    expect(autoSessionName({ CLAUDECODE: '1' }, 600, lookup)).toBe('agent-500');
  });
  test('Claude Code under a version name: a wrapper is still skipped', () => {
    const lookup = table({ 600: [500, 'sh'], 500: [400, 'timeout'], 400: [200, 'zsh'], 200: [1, '2.1.38'] });
    expect(autoSessionName({ CLAUDECODE: '1' }, 600, lookup)).toBe('agent-200');
    expect(autoSessionName({}, 600, lookup)).toBeUndefined();
  });
  test('a known agent harness names the session by its pid', () => {
    for (const h of ['claude', 'codex', 'cursor-agent']) expect(autoSessionName({}, 400, under(h))).toBe('agent-200');
  });
  test('two calls from fresh shells under one harness get the same session', () => {
    const lookup = table({ 400: [200, 'zsh'], 500: [450, 'bash'], 450: [200, 'sh'], 200: [1, 'codex'] });
    expect(autoSessionName({}, 400, lookup)).toBe(autoSessionName({}, 500, lookup));
  });
  test('two harness processes get different sessions', () => {
    const lookup = table({ 400: [200, 'zsh'], 500: [201, 'zsh'], 200: [1, 'claude'], 201: [1, 'claude'] });
    expect(autoSessionName({}, 400, lookup)).toBe('agent-200');
    expect(autoSessionName({}, 500, lookup)).toBe('agent-201');
  });
  test('node counts only with CLAUDECODE=1', () => {
    expect(autoSessionName({}, 400, under('node'))).toBeUndefined();
    expect(autoSessionName({ CLAUDECODE: '1' }, 400, under('node'))).toBe('agent-200');
  });
  test('a human terminal and a shared harness get no session', () => {
    expect(autoSessionName({}, 400, under('tmux: server'))).toBeUndefined();
    expect(autoSessionName({ CLAUDECODE: '1' }, 400, under('capy-server'))).toBeUndefined();
    expect(autoSessionName({}, 400, () => null)).toBeUndefined();
  });
  test.if(process.platform === 'darwin' || process.platform === 'linux')('the system lookup finds this process', () => {
    const info = systemProcLookup()(process.pid);
    expect(info?.ppid).toBe(process.ppid);
    expect(info?.comm.length).toBeGreaterThan(0);
  });
});

describe('chooseSession precedence', () => {
  const base = { hasTab: false, flag: undefined, env: {}, parentPid: 400, lookup: under('claude') };
  test('an explicit tab wins and sends no session', () => {
    expect(chooseSession({ ...base, hasTab: true, flag: 'a', env: { ABX_SESSION: 'e' } })).toEqual({});
  });
  test('--session beats ABX_SESSION, which beats the harness', () => {
    expect(chooseSession({ ...base, flag: 'f', env: { ABX_SESSION: 'e' } })).toEqual({ session: 'f' });
    expect(chooseSession({ ...base, env: { ABX_SESSION: 'e' } })).toEqual({ session: 'e' });
    expect(chooseSession(base)).toEqual({ session: 'agent-200', auto: true });
  });
  test('empty or off turns sessions off at that level', () => {
    expect(chooseSession({ ...base, env: { ABX_SESSION: '' } })).toEqual({});
    expect(chooseSession({ ...base, env: { ABX_SESSION: 'off' } })).toEqual({});
    expect(chooseSession({ ...base, flag: 'off' })).toEqual({});
    expect(chooseSession({ ...base, flag: 'off', env: { ABX_SESSION: 'e' } })).toEqual({});
  });
  test('no flag, no variable and no agent harness is no session', () => {
    expect(chooseSession({ ...base, lookup: under('login') })).toEqual({});
    expect(chooseSession({ ...base, lookup: () => null })).toEqual({});
  });
});

describe('the request body', () => {
  const human = { env: {}, parentPid: 400, lookup: under('login') };
  const agent = { env: {}, parentPid: 400, lookup: under('claude') };

  test('a call with no session name sends exactly what it sent before', () => {
    expect(buildCommandBody('goto', ['https://x'], human)).toEqual({ command: 'goto', args: ['https://x'] });
    expect(buildCommandBody('text', ['--tab-id', '3'], human)).toEqual({ command: 'text', args: [], tabId: 3 });
    expect(buildCommandBody('text', [], { ...human, env: { BROWSE_TAB: '7' } })).toEqual({ command: 'text', args: [], tabId: 7 });
  });
  test('flag, then variable, then detection', () => {
    const env = { ABX_SESSION: 'e' };
    expect(buildCommandBody('url', [], { ...agent, env, sessionFlag: 'f' })).toEqual({ command: 'url', args: [], session: 'f' });
    expect(buildCommandBody('url', [], { ...agent, env })).toEqual({ command: 'url', args: [], session: 'e' });
    expect(buildCommandBody('url', [], agent)).toEqual({ command: 'url', args: [], session: 'agent-200', sessionAuto: true });
  });
  test('a tab id sends no session, whatever else is set', () => {
    const opts = { ...agent, env: { ABX_SESSION: 'e' }, sessionFlag: 'f' };
    expect(buildCommandBody('url', ['--tab-id', '2'], opts)).toEqual({ command: 'url', args: [], tabId: 2 });
    expect(buildCommandBody('url', [], { ...opts, env: { ABX_SESSION: 'e', BROWSE_TAB: '5' } })).toEqual({ command: 'url', args: [], tabId: 5 });
  });
  test('--session is a global flag: before or after the command, and gone from its args', () => {
    const after = extractGlobalFlags(['goto', 'https://x', '--session', 'a'], {});
    const before = extractGlobalFlags(['--session', 'a', 'goto', 'https://x'], {});
    expect(after.session).toBe('a');
    expect(before.session).toBe('a');
    expect(after.args).toEqual(['goto', 'https://x']);
    expect(before.args).toEqual(['goto', 'https://x']);
    expect(extractGlobalFlags(['goto', 'https://x'], {}).session).toBeUndefined();
  });
});

describe('sidebar terminal agent', () => {
  test('its claude keeps the tab the person is looking at: the spawn env turns sessions off', () => {
    const source = fs.readFileSync(path.resolve(import.meta.dir, 'terminal-agent.ts'), 'utf8');
    const start = source.indexOf('BROWSE_NO_AUTOSTART: \'1\'');
    expect(start).toBeGreaterThan(0);
    expect(source.slice(start, source.indexOf('--append-system-prompt', start))).toContain("ABX_SESSION: '',");
    const lookup: ProcLookup = () => ({ ppid: 0, comm: 'claude' });
    expect(chooseSession({ hasTab: false, flag: undefined, env: { ABX_SESSION: '' }, parentPid: 7, lookup })).toEqual({});
  });
});
