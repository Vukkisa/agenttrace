/**
 * What is this session doing right now? Pure function over a parsed session, so it can be tested
 * without a terminal or a running agent.
 *
 * The log only gains a line when a step starts or finishes. Between lines we can say which step is
 * open and for how long, but not what happens inside it.
 */
import type { NormalizedSession, ToolCall } from '../types.js';
import { failureStreak } from './alert.js';

export type LiveState =
  /** A tool call has started and has no result yet. The log does not say if it waits for approval. */
  | 'tool-open'
  /** The agent has the last result or prompt and is working on its next step. */
  | 'thinking'
  /** The agent ended its turn or was interrupted. */
  | 'your-turn'
  | 'empty';

export interface LiveStatus {
  state: LiveState;
  /** Start of the current step (or when the turn ended). */
  since?: Date;
  /** Open tool calls, oldest first. */
  open: ToolCall[];
  /** Last user prompt; elapsed time is counted from here. */
  promptAt?: Date;
  /** Last conversation record of any kind. */
  lastEventAt?: Date;
  /** Tool calls and failures since the last prompt. */
  calls: number;
  failed: number;
  /** Distinct files changed by edit tools since the last prompt. */
  filesChanged: number;
  /** Most recent finished calls, newest last. */
  recent: ToolCall[];
  /** Calls whose latest attempts all failed, at or over the threshold. */
  stuck: { call: ToolCall; failures: number; since?: Date }[];
}

const ms = (d?: Date) => d?.getTime() ?? 0;

export function liveStatus(s: NormalizedSession, opts: { threshold: number; recent?: number }): LiveStatus {
  const lastPrompt = s.boundaries.filter(b => b.kind === 'user-prompt').at(-1)?.timestamp;
  const lastStop = s.boundaries.filter(b => b.kind === 'assistant-end' || b.kind === 'interrupt').at(-1)?.timestamp;
  const lastEventAt = s.eventTimes.at(-1);
  const current = s.toolCalls.filter(c => !lastPrompt || ms(c.timestamp) >= ms(lastPrompt));

  // A call without a result only counts as open if the turn did not end after it started.
  const open = current.filter(c => c.status === 'unknown' && !c.resultTimestamp && ms(c.timestamp) > ms(lastStop));
  const lastMain = Math.max(ms(lastPrompt), ...current.filter(c => !c.subagent).map(c => ms(c.resultTimestamp ?? c.timestamp)));

  let state: LiveState; let since: Date | undefined;
  if (!lastEventAt) state = 'empty';
  else if (open.length) { state = 'tool-open'; since = open[0].timestamp; }
  else if (lastStop && ms(lastStop) >= lastMain) { state = 'your-turn'; since = lastStop; }
  else { state = 'thinking'; since = lastMain ? new Date(lastMain) : lastEventAt; }

  const stuck: LiveStatus['stuck'] = [];
  const seen = new Set<string>();
  for (const c of [...current].reverse()) {
    const key = c.command ?? c.inputKey;
    if (c.status === 'unknown' || seen.has(key)) continue;
    seen.add(key);
    const streak = failureStreak(s.toolCalls, c);
    if (streak.length >= opts.threshold) stuck.push({ call: c, failures: streak.length, since: streak[0].timestamp });
  }

  return {
    state, since, open, promptAt: lastPrompt, lastEventAt,
    calls: current.length,
    failed: current.filter(c => c.status === 'error').length,
    filesChanged: new Set(current.filter(c => c.status === 'success').flatMap(c => c.modifiedPaths ?? [])).size,
    recent: current.filter(c => c.status !== 'unknown').sort((a, b) => ms(a.resultTimestamp) - ms(b.resultTimestamp)).slice(-(opts.recent ?? 6)),
    stuck,
  };
}
