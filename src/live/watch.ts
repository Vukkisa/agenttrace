/**
 * `agenttrace watch`: a terminal view of a session while it runs. Reads the log again whenever it
 * changes; never writes to it and never talks to the agent.
 */
import fs from 'node:fs';
import type { NormalizedSession, SessionRef, ToolCall } from '../types.js';
import type { PricingTable } from '../pricing/index.js';
import { discover, loadSession, type DiscoveryOptions } from '../discovery/index.js';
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
  L.push(`AgentTrace live · ${s.agent} ${s.sessionId.slice(0, 8)} · ${s.projectDir ?? 'unknown project'}`);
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
  else L.push(`COST     ${formatUsd(cost.totalUsd)} whole session, estimated at API prices${cost.status === 'partial' ? ' (partial: some models have no price)' : ''}`);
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

export interface WatchOptions { discovery: DiscoveryOptions; pricing: PricingTable; threshold: number; intervalMs: number; once?: boolean }

/** Watch one session until Ctrl+C. Stays on the session it started with. */
export async function watch(ref: SessionRef, o: WatchOptions): Promise<void> {
  const tty = !!process.stdout.isTTY && !o.once;
  let session: NormalizedSession | undefined;
  let lastSig = '';
  for (;;) {
    // Look the session up again so that new subagent logs are included.
    const cur = discover({ ...o.discovery, agents: [ref.agent] }).sessions.find(s => s.sessionId === ref.sessionId) ?? ref;
    const sig = JSON.stringify(signature(cur));
    const changed = sig !== lastSig;
    if (changed) { session = await loadSession(cur); lastSig = sig; }
    if (tty) {
      const width = process.stdout.columns || 100;
      const text = renderLive(session!, o.pricing, { threshold: o.threshold, now: new Date() })
        .split('\n').map(l => (l.length > width ? l.slice(0, width - 1) + '…' : l)).join('\n');
      fs.writeSync(1, `\x1b[H\x1b[2J${text}\n\nRefreshes every ${o.intervalMs / 1000}s. Ctrl+C to stop.\n`);
    } else if (changed) {
      console.log(renderLive(session!, o.pricing, { threshold: o.threshold, now: new Date() }) + (o.once ? '' : '\n' + '-'.repeat(60)));
    }
    if (o.once) return;
    await new Promise(r => setTimeout(r, o.intervalMs));
  }
}
