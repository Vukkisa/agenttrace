/**
 * Decide whether the tool call that just failed is worth interrupting the agent for.
 * Deterministic and stateless: the same log always gives the same answer.
 *
 * Two patterns are reported:
 *  - the same command (or identical tool input) failed N times since it last succeeded
 *  - the same error came back N times within a few minutes from different calls
 *
 * To avoid flooding the agent, a note is sent only when the count is a multiple of the threshold
 * (3rd, 6th, 9th failure...).
 */
import type { ToolCall } from '../types.js';
import { isModifyingTool } from '../parsers/toolinput.js';
import { isTestCommand } from '../parsers/normalize.js';

export interface Alert {
  kind: 'same-call' | 'same-error';
  failures: number;
  /** First failure to latest failure. */
  spanMs?: number;
  /** same-call only: did every attempt give the same normalized error? */
  sameError: boolean;
  /** same-call only: successful Edit/Write calls between the first and latest failure. */
  editsBetween: number;
}

const time = (c: ToolCall) => c.timestamp?.getTime() ?? 0;

/** Failed attempts of this call since it last succeeded, oldest first, ending at `upTo`. */
export function failureStreak(calls: ToolCall[], upTo: ToolCall): ToolCall[] {
  const same = calls.filter(c => (upTo.command ? c.command === upTo.command : c.inputKey === upTo.inputKey) && c.subagent === upTo.subagent);
  const end = same.indexOf(upTo);
  const streak: ToolCall[] = [];
  for (let i = end; i >= 0; i--) {
    if (same[i].status === 'success') break;
    if (same[i].status === 'error') streak.unshift(same[i]);
  }
  return streak;
}

/**
 * Can this error be compared with errors from other calls? A bare exit code says nothing (three
 * greps with no match are not one problem), and test runners start every failure with the same banner.
 */
function comparableError(c: ToolCall): boolean {
  const text = (c.errorSignature ?? '').replace(/^(error: )?exit code <n>[\s|]*/, '');
  return text !== '' && !(c.command && isTestCommand(c.command));
}

export function findAlert(calls: ToolCall[], failed: ToolCall, cfg: { threshold: number; windowMs: number }): Alert | undefined {
  const due = (n: number) => n >= cfg.threshold && n % cfg.threshold === 0;
  const span = (g: ToolCall[]) => (g[0].timestamp && failed.timestamp ? time(failed) - time(g[0]) : undefined);

  const streak = failureStreak(calls, failed);
  if (streak.length >= cfg.threshold) {
    if (!due(streak.length)) return undefined;
    return {
      kind: 'same-call', failures: streak.length, spanMs: span(streak),
      sameError: new Set(streak.map(c => c.errorSignature)).size === 1,
      editsBetween: calls.filter(c => isModifyingTool(c.name) && c.status === 'success' && time(c) > time(streak[0]) && time(c) < time(failed)).length,
    };
  }

  if (!comparableError(failed)) return undefined;
  const similar = calls.filter(c => c.status === 'error' && comparableError(c) && c.errorSignature === failed.errorSignature
    && time(c) <= time(failed) && time(failed) - time(c) <= cfg.windowMs);
  if (!due(similar.length)) return undefined;
  return { kind: 'same-error', failures: similar.length, spanMs: span(similar), sameError: true, editsBetween: 0 };
}
