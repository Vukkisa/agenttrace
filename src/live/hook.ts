/**
 * Claude Code hook (`agenttrace hook`), run by Claude Code after a tool call fails.
 *
 * Input: the PostToolUseFailure event as JSON on stdin.
 * Output: nothing, or one JSON object with
 *   - hookSpecificOutput.additionalContext: a note Claude reads next to the failed result
 *   - systemMessage: a short line shown to the user
 *
 * It never blocks a tool call, and the note has counts and times only: no commands, paths or
 * error text (Claude already has the error itself).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ToolCall } from '../types.js';
import type { PricingTable } from '../pricing/index.js';
import { parseClaudeSession } from '../parsers/claude/index.js';
import { isObj, str } from '../parsers/jsonl.js';
import { classifyError, errorSignature, exitCodeFromText } from '../parsers/normalize.js';
import { describeInput } from '../parsers/toolinput.js';
import { summarizeTokens } from '../analytics/tokens/index.js';
import { formatUsd, summarizeCost } from '../analytics/costs/index.js';
import { formatDuration } from '../analytics/timing/index.js';
import { DEFAULT_DETECTION } from '../analytics/findings.js';
import { findAlert, type Alert } from './alert.js';

export const HOOK_EVENT = 'PostToolUseFailure';

export interface HookOutput {
  systemMessage: string;
  hookSpecificOutput: { hookEventName: typeof HOOK_EVENT; additionalContext: string };
}

function subagentFiles(transcript: string): string[] {
  const dir = path.join(transcript.replace(/\.jsonl$/, ''), 'subagents');
  try { return fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).sort().map(f => path.join(dir, f)); } catch { return []; }
}

/**
 * The transcript is written asynchronously, so the failure that triggered this hook is usually not
 * in it yet. Fill it in from the event.
 */
function withCurrentFailure(calls: ToolCall[], ev: Record<string, unknown>, now: Date): { calls: ToolCall[]; failed: ToolCall } {
  const id = str(ev.tool_use_id) ?? 'current';
  const name = str(ev.tool_name) ?? 'unknown';
  const error = str(ev.error) ?? '';
  const logged = calls.find(c => c.id === id);
  const exitCode = exitCodeFromText(error);
  const failed: ToolCall = {
    ...describeInput(name, ev.tool_input), id, name, timestamp: logged?.timestamp ?? now, resultTimestamp: now,
    subagent: logged?.subagent ?? calls[0]?.subagent, status: 'error', exitCode,
    errorClass: classifyError(error, exitCode), errorSignature: errorSignature(error),
  };
  return { calls: [...calls.filter(c => c !== logged), failed], failed };
}

export function noteFor(a: Alert, costUsd: number | undefined): { forClaude: string; forUser: string } {
  const span = a.spanMs !== undefined ? ` over ${formatDuration(a.spanMs)}` : '';
  const cost = costUsd !== undefined ? ` Estimated session cost so far: ${formatUsd(costUsd)} at API list prices.` : '';
  if (a.kind === 'same-error') {
    return {
      forClaude: `AgentTrace: ${a.failures} different tool calls have failed with the same error${span}. They may share one root cause.${cost}`,
      forUser: `AgentTrace: the same error came back ${a.failures} times${span}. Claude has been told.`,
    };
  }
  const edits = a.editsBetween
    ? `${a.editsBetween} file edit(s) were made between the first and latest attempt.`
    : 'No file edits were recorded between the attempts.';
  const same = a.sameError
    ? 'The error output started the same way each time (ignoring numbers and paths).'
    : 'The error output changed between attempts.';
  return {
    forClaude: `AgentTrace: this exact call has failed ${a.failures} times${span} without a success. ${edits} ${same} Another run is only useful after the cause in the error output has been addressed.${cost}`,
    forUser: `AgentTrace: the same step has failed ${a.failures} times${span}. Claude has been told.`,
  };
}

export async function runHook(raw: string, opts: { threshold: number; pricing: () => PricingTable; now?: Date }): Promise<HookOutput | undefined> {
  const ev: unknown = JSON.parse(raw);
  if (!isObj(ev) || ev.hook_event_name !== HOOK_EVENT || ev.is_interrupt === true) return undefined;
  const transcript = str(ev.transcript_path);
  const sessionId = str(ev.session_id);
  if (!transcript || !sessionId) return undefined;

  const subs = subagentFiles(transcript);
  const session = await parseClaudeSession(sessionId, fs.existsSync(transcript) ? transcript : undefined, subs);
  // Compare a subagent's failure with that subagent's own calls only, and the same for the main agent.
  const agentId = str(ev.agent_id);
  const own = agentId
    ? (await parseClaudeSession(sessionId, undefined, subs.filter(f => path.basename(f) === `agent-${agentId}.jsonl`))).toolCalls
    : session.toolCalls.filter(c => !c.subagent);

  const { calls, failed } = withCurrentFailure(own, ev, opts.now ?? new Date());
  const alert = findAlert(calls, failed, { threshold: opts.threshold, windowMs: DEFAULT_DETECTION.similarErrorWindowMs });
  if (!alert) return undefined;
  const note = noteFor(alert, summarizeCost(summarizeTokens(session.usage), opts.pricing()).totalUsd);
  return { systemMessage: note.forUser, hookSpecificOutput: { hookEventName: HOOK_EVENT, additionalContext: note.forClaude } };
}

/** The settings block a user can paste into .claude/settings.json. AgentTrace never writes it. */
export function hookSettings(command = 'agenttrace hook'): unknown {
  return { hooks: { [HOOK_EVENT]: [{ hooks: [{ type: 'command', command, timeout: 10 }] }] } };
}
