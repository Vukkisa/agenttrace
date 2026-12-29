import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findAlert, failureStreak } from '../../src/live/alert.js';
import { hookSettings, noteFor, runHook } from '../../src/live/hook.js';
import { liveStatus } from '../../src/live/status.js';
import { renderLive, SessionPicker } from '../../src/live/watch.js';
import { parseClaudeSession } from '../../src/parsers/claude/index.js';
import { loadPricing } from '../../src/pricing/index.js';
import type { ToolCall } from '../../src/types.js';

const ROOT = path.join(__dirname, '..', '..');
const SID = '99999999-9999-4999-8999-999999999999';
const T0 = Date.parse('2026-12-01T10:00:00.000Z');
const at = (sec: number) => new Date(T0 + sec * 1000);
const pricing = loadPricing({ useUserFile: false });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'at-live-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

// --- synthetic transcript records -----------------------------------------------------------
const base = { sessionId: SID, cwd: '/home/dev/app', version: '2.1.0' };
const prompt = (sec: number) => ({ ...base, type: 'user', timestamp: at(sec), message: { role: 'user', content: 'SECRET PROMPT' } });
const call = (sec: number, id: string, name: string, input: unknown) => ({
  ...base, type: 'assistant', timestamp: at(sec),
  message: { id: `m_${id}`, model: 'claude-sonnet-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }], usage: { input_tokens: 1000, output_tokens: 1000 } },
});
const result = (sec: number, id: string, error?: string) => ({
  ...base, type: 'user', timestamp: at(sec),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: error ?? 'ok', is_error: !!error }] },
});
const done = (sec: number) => ({ ...base, type: 'assistant', timestamp: at(sec), message: { id: 'm_end', model: 'claude-sonnet-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } });

let n = 0;
function transcript(records: unknown[], subagents: Record<string, unknown[]> = {}): string {
  const dir = path.join(tmp, `case-${n++}`, 'projects', '-home-dev-app');
  const write = (f: string, r: unknown[]) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, r.map(x => JSON.stringify(x)).join('\n') + '\n'); };
  const file = path.join(dir, `${SID}.jsonl`);
  write(file, records);
  for (const [id, r] of Object.entries(subagents)) write(path.join(dir, SID, 'subagents', `agent-${id}.jsonl`), r);
  return file;
}
const ERR = 'Exit code 1\nValueError: boom at /home/dev/app/check.py:12';
const event = (file: string, extra: object = {}) => JSON.stringify({
  session_id: SID, transcript_path: file, cwd: '/home/dev/app', hook_event_name: 'PostToolUseFailure',
  tool_name: 'Bash', tool_input: { command: 'python3 check.py' }, tool_use_id: 'c3', error: ERR, is_interrupt: false, ...extra,
});
const opts = { threshold: 3, pricing: () => pricing, now: at(120) };
const failing = (id: string, sec: number, cmd = 'python3 check.py') => [call(sec, id, 'Bash', { command: cmd }), result(sec + 5, id, ERR)];

// --- alert rule -----------------------------------------------------------------------------
const tc = (id: number, status: ToolCall['status'], over: Partial<ToolCall> = {}): ToolCall =>
  ({ id: String(id), name: 'Bash', timestamp: at(id * 10), status, inputKey: 'k', inputSummary: 'x', command: 'npm test', errorSignature: status === 'error' ? 'exit code <n> | boom' : undefined, ...over });
const cfg = { threshold: 3, windowMs: 600_000 };

describe('findAlert', () => {
  it('speaks on the 3rd and 6th failure only', () => {
    const calls = [1, 2, 3, 4, 5, 6].map(i => tc(i, 'error'));
    expect(calls.map((c, i) => findAlert(calls.slice(0, i + 1), c, cfg)?.failures)).toEqual([undefined, undefined, 3, undefined, undefined, 6]);
  });
  it('starts counting again after a success', () => {
    const calls = [tc(1, 'error'), tc(2, 'error'), tc(3, 'success'), tc(4, 'error')];
    expect(failureStreak(calls, calls[3])).toHaveLength(1);
    expect(findAlert(calls, calls[3], cfg)).toBeUndefined();
  });
  it('counts successful edits between attempts', () => {
    const edit = tc(2, 'success', { name: 'Edit', command: undefined, inputKey: 'e' });
    const calls = [tc(1, 'error'), edit, tc(3, 'error'), tc(4, 'error')];
    expect(findAlert(calls, calls[3], cfg)).toMatchObject({ kind: 'same-call', failures: 3, editsBetween: 1 });
  });
  it('reports one error shared by different calls, but not a bare exit code or test banners', () => {
    const diff = (sig: string, cmds: string[]) => cmds.map((command, i) => tc(i + 1, 'error', { command, inputKey: command, errorSignature: sig }));
    const shared = diff('exit code <n> | connection refused', ['a', 'b', 'c']);
    expect(findAlert(shared, shared[2], cfg)).toMatchObject({ kind: 'same-error', failures: 3 });
    const bare = diff('exit code <n>', ['grep a', 'grep b', 'grep c']);
    expect(findAlert(bare, bare[2], cfg)).toBeUndefined();
    const tests = diff('exit code <n> | test session starts', ['pytest a', 'pytest b', 'pytest c']);
    expect(findAlert(tests, tests[2], cfg)).toBeUndefined();
  });
});

describe('hook', () => {
  it('adds the current failure when the transcript has not caught up, and tells Claude', async () => {
    const f = transcript([prompt(0), ...failing('c1', 10), ...failing('c2', 60)]);
    const out = await runHook(event(f), opts);
    expect(out?.hookSpecificOutput.hookEventName).toBe('PostToolUseFailure');
    expect(out?.hookSpecificOutput.additionalContext).toMatch(/failed 3 times over 1m 50s.*No file edits.*\$0\.02/);
    expect(out?.systemMessage).toMatch(/Claude has been told/);
  });
  it('does not count the failure twice when the transcript already has it', async () => {
    const f = transcript([prompt(0), ...failing('c1', 10), ...failing('c3', 60)]);
    expect(await runHook(event(f), opts)).toBeUndefined();
  });
  it('never includes the command, paths, error text or prompt', async () => {
    const f = transcript([prompt(0), ...failing('c1', 10), ...failing('c2', 60)]);
    expect(JSON.stringify(await runHook(event(f), opts))).not.toMatch(/check\.py|\/home|boom|SECRET/);
  });
  it('ignores interrupts, other events and a missing transcript', async () => {
    const f = transcript([prompt(0), ...failing('c1', 10), ...failing('c2', 60)]);
    expect(await runHook(event(f, { is_interrupt: true }), opts)).toBeUndefined();
    expect(await runHook(event(f, { hook_event_name: 'PostToolUse' }), opts)).toBeUndefined();
    expect(await runHook(event(path.join(tmp, 'missing.jsonl')), opts)).toBeUndefined();
  });
  it('keeps subagent failures separate from the main agent', async () => {
    const f = transcript([prompt(0), ...failing('c1', 10), ...failing('c2', 60)], { abc: failing('s1', 20) });
    expect(await runHook(event(f, { agent_id: 'abc' }), opts)).toBeUndefined();
    const g = transcript([prompt(0)], { abc: [...failing('s1', 20), ...failing('s2', 40)] });
    expect(await runHook(event(g, { agent_id: 'abc' }), opts)).toBeDefined();
    expect(await runHook(event(g), opts)).toBeUndefined();
  });
  it('leaves cost out when it is unknown', () => {
    expect(noteFor({ kind: 'same-call', failures: 3, sameError: true, editsBetween: 0 }, undefined).forClaude).not.toMatch(/cost/i);
  });
});

describe('watch view', () => {
  const load = (r: unknown[]) => parseClaudeSession(SID, transcript(r));
  it('shows the open step and how long it has run', async () => {
    const s = await load([prompt(0), call(30, 'c1', 'Bash', { command: 'npm run build' })]);
    const out = renderLive(s, pricing, { threshold: 3, now: at(90) });
    expect(out).toMatch(/NOW +Bash: npm run build/);
    expect(out).toContain('started 1m 0s ago');
    expect(out).toContain('1m 30s since your last prompt');
    expect(out).not.toContain('SECRET');
  });
  it('tells thinking, finished and interrupted apart', async () => {
    const mid = [prompt(0), call(10, 'c1', 'Bash', { command: 'ls' }), result(12, 'c1')];
    expect(liveStatus(await load(mid), { threshold: 3 }).state).toBe('thinking');
    expect(liveStatus(await load([...mid, done(20)]), { threshold: 3 }).state).toBe('your-turn');
    expect(liveStatus(await load([...mid, done(20), prompt(30)]), { threshold: 3 }).state).toBe('thinking');
    const stop = { ...prompt(20), message: { role: 'user', content: '[Request interrupted by user for tool use]' } };
    expect(liveStatus(await load([prompt(0), call(10, 'c1', 'Bash', { command: 'ls' }), stop]), { threshold: 3 }).state).toBe('your-turn');
  });
  it('warns about a call that keeps failing, and stops once it passes', async () => {
    const bad = [prompt(0), ...failing('c1', 10), ...failing('c2', 20), ...failing('c3', 30)];
    expect(renderLive(await load(bad), pricing, { threshold: 3, now: at(60) })).toMatch(/WARNING +Failed 3 times in a row/);
    const fixed = [...bad, call(40, 'c4', 'Bash', { command: 'python3 check.py' }), result(41, 'c4')];
    expect(renderLive(await load(fixed), pricing, { threshold: 3, now: at(60) })).not.toContain('WARNING');
  });
  it('handles an empty log', async () => {
    expect(renderLive(await load([]), pricing, { threshold: 3, now: at(0) })).toContain('Waiting for the first message');
  });
});

describe('choosing a session', () => {
  const root = path.join(tmp, 'pick');
  const put = (id: string, cwd: string, mtime: number, records: object[]) => {
    const f = path.join(root, 'projects', path.basename(cwd), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, records.map(r => JSON.stringify({ ...r, sessionId: id, cwd })).join('\n') + '\n');
    fs.utimesSync(f, mtime, mtime);
  };
  const A = 'aaaaaaaa-0000-4000-8000-000000000000'; const B = 'bbbbbbbb-0000-4000-8000-000000000000';
  const picker = (o = {}) => new SessionPicker({ discovery: { claudeDir: root, agents: ['claude-code'] }, threshold: 3, ...o });

  it('stays on a busy session, then follows the newest one after it stops', async () => {
    put(A, '/home/dev/shop', 1000, [prompt(0)]);
    const p = picker();
    expect((await p.pick())?.sessionId).toBe(A);
    put(B, '/home/dev/blog', 2000, [prompt(5)]);
    expect((await p.pick())?.sessionId).toBe(A);
    put(A, '/home/dev/shop', 1500, [prompt(0), done(20)]);
    expect((await p.pick())?.sessionId).toBe(B);
  });
  it('can be limited to one project', async () => {
    expect((await picker({ project: 'SHOP' }).pick())?.sessionId).toBe(A);
    expect(await picker({ project: 'nope' }).pick()).toBeUndefined();
  });
});

describe('CLI', () => {
  // Compile the current sources, so the test never runs a stale or missing dist/.
  const dist = path.join(ROOT, 'node_modules', '.cache', 'agenttrace-live-test-dist');
  beforeAll(() => {
    fs.rmSync(dist, { recursive: true, force: true });
    const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', path.join(ROOT, 'tsconfig.json'), '--outDir', dist], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stdout + r.stderr);
  }, 60_000);
  const cli = (args: string[], input = '', env = {}) => spawnSync(process.execPath, [path.join(dist, 'cli/index.js'), ...args], { input, encoding: 'utf8', env: { ...process.env, ...env } });
  it('hook speaks on the third failure and can be turned off', () => {
    const f = transcript([prompt(0), ...failing('c1', 10), ...failing('c2', 60)]);
    expect(JSON.parse(cli(['hook'], event(f)).stdout).hookSpecificOutput.additionalContext).toContain('failed 3 times');
    expect(cli(['hook'], event(f), { AGENTTRACE_HOOK: 'off' }).stdout).toBe('');
  });
  it('hook exits 0 with no output on bad input, so it cannot disturb a session', () => {
    const r = cli(['hook'], 'not json');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('agenttrace hook:');
  });
  it('prints the settings block', () => {
    expect(JSON.parse(cli(['hook', '--print-settings']).stdout)).toEqual(hookSettings());
  });
  it('watch --once prints one snapshot', () => {
    const r = cli(['--claude-dir', path.join(ROOT, 'tests/fixtures/claude'), 'watch', '--once', '--session', '11111111']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('AgentTrace live · claude-code 11111111');
  });
});
