/**
 * `agenttrace watch`: a terminal view of a session while it runs. Reads the log again whenever it
 * changes; never writes to it and never talks to the agent.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { NormalizedSession, SessionRef, ToolCall } from '../types.js';
import type { PricingTable } from '../pricing/index.js';
import { discover, findSession, loadSession, type DiscoveryOptions } from '../discovery/index.js';
import { signature } from '../cache/index.js';
import { summarizeTokens } from '../analytics/tokens/index.js';
import { formatUsd, summarizeCost } from '../analytics/costs/index.js';
import { formatDuration } from '../analytics/timing/index.js';
import { liveStatus } from './status.js';

const step = (c: ToolCall) => (c.inputSummary === c.name ? c.name : `${c.name}: ${c.inputSummary}`) + (c.subagent ? ' (subagent)' : '');
const clock = (d?: Date) => (d ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '?');
const MARK: Record<ToolCall['status'], string> = { success: '✓', error: '✗', interrupted: '■', unknown: '?' };

export function renderLive(s: NormalizedSession, pricing: PricingTable, opts: { threshold: number; now: Date }): string {
  const st = liveStatus(s, opts);
  const ago = (d?: Date) => (d ? formatDuration(Math.max(0, opts.now.getTime() - d.getTime())) : '?');
  const cost = summarizeCost(summarizeTokens(s.usage), pricing);
  const L: string[] = [];
  L.push(`AgentTrace live · ${s.agent} ${s.sessionId.slice(0, 8)} · ${s.projectDir ? path.basename(s.projectDir) : 'unknown project'}`);
  L.push('');
  if (st.state === 'empty') L.push('NOW      Waiting for the first message');
  if (st.state === 'thinking') L.push(`NOW      Agent is thinking or writing (${ago(st.since)})`);
  if (st.state === 'your-turn') L.push(`NOW      Stopped ${ago(st.since)} ago. Your turn.`);
  if (st.state === 'tool-open') {
    L.push(`NOW      ${step(st.open[0])}`);
    L.push(`         started ${ago(st.since)} ago, no result yet (still running, or waiting for your approval)`);
    if (st.open.length > 1) L.push(`         + ${st.open.length - 1} more step(s) open`);
  }
  L.push('');
  const end = st.state === 'your-turn' ? st.since : opts.now;
  if (st.promptAt && end) L.push(`TIME     ${formatDuration(Math.max(0, end.getTime() - st.promptAt.getTime()))} since your last prompt`);
  L.push(`STEPS    ${st.calls} tool calls, ${st.failed} failed, ${st.filesChanged} file(s) changed since your last prompt`);
  if (cost.totalUsd === undefined) L.push('COST     Not available');
  else L.push(`COST     ${formatUsd(cost.totalUsd)} ${cost.status === 'partial' ? 'so far, incomplete: no price for ' + cost.unknownModels.join(', ') : 'whole session, estimated at API prices'}`);
  if (st.stuck.length) {
    L.push('');
    for (const x of st.stuck.slice(0, 3)) L.push(`WARNING  Failed ${x.failures} times in a row since ${clock(x.since)}: ${step(x.call)}`);
  }
  if (st.recent.length) {
    L.push('');
    L.push('LAST STEPS');
    for (const c of st.recent) {
      const why = c.status === 'error' ? `  [${c.errorClass}${c.exitCode !== undefined ? `, exit ${c.exitCode}` : ''}]` : '';
      L.push(`  ${clock(c.resultTimestamp ?? c.timestamp)} ${MARK[c.status]} ${step(c)}${c.durationMs !== undefined ? ` (${formatDuration(c.durationMs)})` : ''}${why}`);
    }
  }
  return L.join('\n');
}

export interface WatchOptions {
  discovery: DiscoveryOptions;
  pricing: PricingTable;
  threshold: number;
  intervalMs: number;
  once?: boolean;
  /** Stay on this session (ID or unique prefix). Otherwise follow the active one. */
  session?: string;
  /** Only consider sessions whose project folder name contains this text. */
  project?: string;
}

const KEEP_PARSED = 30;

/** Chooses which session to show, and re-parses a log only when it changed. */
export class SessionPicker {
  private parsed = new Map<string, { sig: string; session: NormalizedSession }>();
  private currentId?: string;

  constructor(private o: Pick<WatchOptions, 'discovery' | 'session' | 'project' | 'threshold'>) {}

  private async load(ref: SessionRef): Promise<NormalizedSession> {
    const key = `${ref.agent}:${ref.sessionId}`;
    const sig = JSON.stringify(signature(ref));
    const hit = this.parsed.get(key);
    if (hit?.sig === sig) return hit.session;
    const session = await loadSession(ref);
    this.parsed.set(key, { sig, session });
    return session;
  }

  private async matches(ref: SessionRef): Promise<boolean> {
    if (!this.o.project) return true;
    const dir = (await this.load(ref)).projectDir;
    return !!dir && path.basename(dir).toLowerCase().includes(this.o.project.toLowerCase());
  }

  /** Discovery runs every time so that new sessions and new subagent logs are noticed. */
  async pick(): Promise<NormalizedSession | undefined> {
    const all = discover(this.o.discovery).sessions; // most recently written first
    if (this.o.session) return this.load(findSession(all, this.o.session));
    const current = all.find(s => s.sessionId === this.currentId);
    if (current) {
      // Do not jump between two busy sessions: move on only once the current one has stopped.
      const session = await this.load(current);
      if (!['your-turn', 'empty'].includes(liveStatus(session, this.o).state)) return session;
    }
    for (const ref of all.slice(0, KEEP_PARSED)) {
      if (await this.matches(ref)) { this.currentId = ref.sessionId; return this.load(ref); }
    }
    return undefined;
  }
}

/** Show a session until Ctrl+C. */
export async function watch(o: WatchOptions): Promise<void> {
  const tty = !!process.stdout.isTTY && !o.once;
  const picker = new SessionPicker(o);
  if (tty) {
    // Draw on the terminal's alternate screen, so refreshes do not pile up in the scrollback.
    fs.writeSync(1, '\x1b[?1049h');
    process.on('exit', () => fs.writeSync(1, '\x1b[?1049l'));
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => process.exit(0));
  }
  let last = '';
  for (;;) {
    const session = await picker.pick();
    const text = session
      ? renderLive(session, o.pricing, { threshold: o.threshold, now: new Date() })
      : `No session found${o.project ? ` for project "${o.project}"` : ''} yet.`;
    if (tty) {
      const width = process.stdout.columns || 100;
      const fit = text.split('\n').map(l => (l.length > width ? l.slice(0, width - 1) + '…' : l)).join('\n');
      fs.writeSync(1, `\x1b[H\x1b[2J${fit}\n\nRefreshes every ${o.intervalMs / 1000}s. Ctrl+C to stop.\n`);
    } else {
      // Piped output: print again only when the log changed, not because a timer moved on.
      const state = session ? `${session.sessionId}:${session.eventTimes.length}` : text;
      if (state !== last) console.log(text + (o.once ? '' : '\n' + '-'.repeat(60)));
      last = state;
    }
    if (o.once) return;
    await new Promise(r => setTimeout(r, o.intervalMs));
  }
}
