import { resolve } from 'path';
import type { BotConnection } from './api/index';
import { ConsoleCapture, formatLogArgument, installExecutionConsoleCapture } from './console-capture';
import { executionContext, abortable, throwIfExecutionAborted } from '../sdk/execution-context';
import { formatWorldState, summarizeWorldState, type WorldDetail, type WorldSummary } from '../sdk/formatter';
import { Spells } from '../sdk/spells';
import { redactCredentials } from '../sdk/redact';

export type ExecutionErrorKind = 'exception' | 'timeout' | 'cancelled' | 'not_connected' | 'invalid_input' | 'unserializable_result';
export const EXECUTION_ERROR_KINDS: ExecutionErrorKind[] = ['exception', 'timeout', 'cancelled', 'not_connected', 'invalid_input', 'unserializable_result'];

/** Why an execution stopped early; carried as the abort reason so the result can say so. */
export class ExecutionStopped extends Error {
  constructor(readonly kind: ExecutionErrorKind, message: string) { super(message); }
}

/** execute_code's structuredContent. Every key is always present so code can branch on it without probing. */
export interface ExecuteCodeResult {
  ok: boolean;
  /** The code's return value as JSON (credentials redacted), or null. */
  result: unknown;
  logs: string[];
  error: { kind: ExecutionErrorKind; message: string; activeActions: string[] } | null;
  elapsedMs: number;
  world: WorldSummary | null;
}

export type WorldOption = 'none' | WorldDetail;
export interface ExecuteOptions {
  /** JSON exposed to the code as `args` (or ctx.args for a script). */
  args?: unknown;
  world?: WorldOption;
}

const REPO_ROOT = resolve(import.meta.dir, '..');

/** A queued session's outcome: the response to send now, plus a hold keeping the bot locked until started work settles. */
export interface QueueResult<T> {
  value: T;
  /** Keep the per-bot lane after answering until this settles (SDK calls the session already started). */
  holdUntil?: Promise<unknown>;
}

interface LaneEntry {
  controller: AbortController;
  /** True once this session's task has started (as opposed to still queued). */
  ran: boolean;
  /** True for disconnect_bot's own task: one disconnect at a time, never interrupted by a newer one. */
  interrupt?: boolean;
  /** Fires when the entry stops needing the lane: task done + hold settled, or cancelled/interrupted. */
  settled: Promise<void>;
  isSettled: boolean;
  release: () => void;
  /** The nearest previous entry that still needed the lane when this one queued. */
  pred?: LaneEntry;
}

/** Wait for `won`, or reject as soon as any signal aborts (listeners cleaned up either way). */
function raceAbort(signals: Array<{ signal: AbortSignal; reason: () => unknown }>, won: Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanups: Array<() => void> = [];
    const settle = (complete: () => void) => { for (const cleanup of cleanups.splice(0)) cleanup(); complete(); };
    for (const { signal, reason } of signals) {
      if (signal.aborted) return settle(() => reject(reason()));
      const onAbort = () => settle(() => reject(reason()));
      signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => signal.removeEventListener('abort', onAbort));
    }
    won.then(() => settle(resolve));
  });
}

function clientAbortReason(signal: AbortSignal): ExecutionStopped {
  const message = signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Cancelled by client');
  return new ExecutionStopped('cancelled', message);
}

function ownAbortReason(signal: AbortSignal): unknown {
  return signal.reason instanceof Error ? signal.reason : new ExecutionStopped('cancelled', String(signal.reason ?? 'Execution cancelled'));
}

/**
 * One session per character at a time, in arrival order: same-bot calls queue and
 * run when the previous session — including SDK calls it already started — has
 * settled. Different bots proceed concurrently. A call whose client goes away
 * while queued is rejected as cancelled; the next session intentionally waits
 * for in-flight SDK calls (they cannot be force-aborted). disconnect_bot
 * interrupts instead of queueing (see interruptAndRun).
 */
export class BotExecutions {
  /** Newest entry per bot; older unsettled entries are reachable via pred. Settled links are pruned lazily on the next queue. */
  private lanes = new Map<string, LaneEntry>();

  async run<T>(name: string, signal: AbortSignal | undefined, task: (controller: AbortController) => Promise<QueueResult<T>>, options: { skipAbortedPredecessors?: boolean; interrupt?: boolean } = {}): Promise<T> {
    const key = name.toLowerCase();
    const controller = new AbortController();
    // A client cancellation must stop the session whether it is queued or already running.
    const onClientAbort = () => controller.abort(clientAbortReason(signal!));
    signal?.addEventListener('abort', onClientAbort, { once: true });
    if (signal?.aborted) onClientAbort();
    let resolveSettled!: () => void;
    const settled = new Promise<void>(resolve => { resolveSettled = resolve; });
    const entry: LaneEntry = {
      controller, ran: false, settled, isSettled: false,
      interrupt: options.interrupt === true,
      release: () => { entry.isSettled = true; resolveSettled(); },
    };
    try {
      // Link behind the nearest predecessor that still needs the lane; settled links are dead.
      let pred = this.lanes.get(key);
      while (pred && pred.isSettled) pred = pred.pred;
      entry.pred = pred;
      this.lanes.set(key, entry);

      try {
        await this.awaitTurn(entry, options.skipAbortedPredecessors === true);
      } catch (error) {
        entry.release();
        throw error;
      }
      if (entry.controller.signal.aborted) { entry.release(); throw ownAbortReason(entry.controller.signal); }

      entry.ran = true;
      let slot: QueueResult<T>;
      try {
        slot = await task(entry.controller);
      } catch (error) {
        entry.release();
        throw error;
      }
      if (slot.holdUntil) Promise.resolve(slot.holdUntil).then(entry.release, entry.release);
      else entry.release();
      return slot.value;
    } finally {
      signal?.removeEventListener('abort', onClientAbort);
    }
  }

  /**
   * Stop whatever is running and queued on this bot, then run `task` without
   * waiting for their holds: the socket is about to be torn down, so the
   * predecessor's in-flight calls cannot mutate anything after it anyway.
   * The interrupted holder reports `cancelled` ("Interrupted by disconnect_bot");
   * queued sessions report `cancelled` and never run. A disconnect whose client
   * already went away interrupts nothing, and a second disconnect queues behind
   * an in-flight one instead of racing it (the teardown itself is not abort-aware).
   */
  async interruptAndRun<T>(name: string, signal: AbortSignal | undefined, task: (controller: AbortController) => Promise<QueueResult<T>>): Promise<T> {
    if (signal?.aborted) throw clientAbortReason(signal);
    const reason = new ExecutionStopped('cancelled', 'Interrupted by disconnect_bot');
    for (let p = this.lanes.get(name.toLowerCase()); p; p = p.pred) {
      if (p.isSettled) continue;
      if (p.ran && p.interrupt) continue; // another disconnect is mid-flight; queue behind it below
      if (!p.controller.signal.aborted) p.controller.abort(reason);
      if (p.ran) p.release(); // already answered; its hold must not gate the disconnect
    }
    return this.run(name, signal, task, { skipAbortedPredecessors: true, interrupt: true });
  }

  private async awaitTurn(entry: LaneEntry, skipAborted: boolean): Promise<void> {
    let p = entry.pred;
    while (p) {
      // An aborted execute_code session is skippable (its in-flight calls cannot
      // mutate after a disconnect), but a started disconnect is NOT: the teardown
      // ignores aborts, so a successor must wait for it or it would run concurrently.
      if (skipAborted && p.controller.signal.aborted && !p.interrupt) { p = p.pred; continue; }
      // The client signal reaches the controller through run()'s bridge, so one race covers both.
      await raceAbort([{ signal: entry.controller.signal, reason: () => ownAbortReason(entry.controller.signal) }], p.settled);
      if (entry.controller.signal.aborted) throw ownAbortReason(entry.controller.signal);
      if (p.ran) break; // a real session finished holding the lane (task + hold)
      p = p.pred;      // cancelled before it ever ran: keep waiting on its predecessor
    }
  }
}

export const botExecutions = new BotExecutions();
type Manager = { get(name: string): BotConnection | undefined; connect(name: string): Promise<BotConnection> };

/** Records which bot/sdk calls are in flight for diagnostics and the quiescence hold; once the session stops accepting, calls park instead of throwing. */
function tracked<T extends object>(object: T, label: string, active: Map<symbol, string>, signal: AbortSignal, inFlight: Set<Promise<unknown>>, accepting: () => boolean): T {
  return new Proxy(object, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        // A throw here would let a catch-all loop in cancelled code spin and starve the server.
        // Parked promises never enter inFlight, so they can never wedge the quiescence hold.
        if (!accepting() || signal.aborted) return new Promise(() => {});
        const token = Symbol();
        active.set(token, `${label}.${String(prop)}`);
        try {
          const result = value.apply(target, args);
          if (result && typeof result.then === 'function') {
            const tracked = Promise.resolve(result).finally(() => active.delete(token));
            inFlight.add(tracked);
            tracked.finally(() => inFlight.delete(tracked)).catch(() => {});
            return tracked;
          }
          active.delete(token);
          return result;
        } catch (error) { active.delete(token); throw error; }
      };
    },
  });
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') return redactCredentials(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, /^(password|token|secret|api[_-]?key)$/i.test(key) ? '[REDACTED]' : redactValue(item)]));
  }
  return value;
}

/** Load a script module: `export default async ({ bot, sdk, args }) => ...`. Reloaded when the file changes. */
async function loadScript(path: string): Promise<(ctx: { bot: unknown; sdk: unknown; args: unknown }) => unknown> {
  const absolute = resolve(REPO_ROOT, path);
  const file = Bun.file(absolute);
  if (!(await file.exists())) throw new ExecutionStopped('invalid_input', `Script not found: ${absolute}`);
  const source = await file.text();
  // Importing a plain runScript() file would open a second controller connection for the bot.
  if (/\brunScript\s*\(/.test(source) && !/import\.meta\.main/.test(source)) {
    throw new ExecutionStopped('invalid_input', `${path} calls runScript() on import. Export the function instead: \`export default main; if (import.meta.main) runScript(main);\``);
  }
  const module = await import(`${absolute}?v=${file.lastModified}-${file.size}`);
  if (typeof module.default !== 'function') {
    throw new ExecutionStopped('invalid_input', `${path} has no default-exported function. Use \`export default async ({ bot, sdk, args }) => { ... }\`.`);
  }
  return module.default;
}

export async function executeCode(
  manager: Manager,
  botName: string,
  source: string | { script: string },
  timeoutMs: number,
  clientSignal?: AbortSignal,
  executions = botExecutions,
  options: ExecuteOptions = {},
) {
  installExecutionConsoleCapture();
  const started = Date.now();
  const world = options.world ?? 'brief';
  try {
    return await executions.run(botName, clientSignal, async controller => {
      const logs = new ConsoleCapture();
      const active = new Map<symbol, string>();
      const inFlight = new Set<Promise<unknown>>();
      // False while user code may start SDK calls; true once it returned or failed, so late
      // continuations park instead of feeding the drain or the quiescence hold.
      let draining = false;
      const record = (level: 'log' | 'warn' | 'error', args: unknown[]) => {
        logs.push((level === 'log' ? '' : `[${level}] `) + args.map(formatLogArgument).join(' '));
      };
      let connection: BotConnection | undefined;
      let connected = false;
      let connectHold: Promise<BotConnection> | undefined;
      let result: unknown;
      let failure: unknown;
      let failed = false;
      let interruptedActions: string[] = [];
      const rememberActions = () => { interruptedActions = [...active.values()]; };
      controller.signal.addEventListener('abort', rememberActions, { once: true });
      const timer = setTimeout(() => controller.abort(new ExecutionStopped('timeout', `Code execution timed out after ${timeoutMs / 60_000} minute(s)`)), timeoutMs);

      const work = async () => {
        const connecting = Symbol();
        active.set(connecting, 'Connecting / waiting for fresh state');
        try {
          connection = manager.get(botName);
          if (!connection?.connected) {
            connectHold = manager.connect(botName);
            connection = await connectHold;
          }
          connected = true;
          const sdk = connection.sdk;
          try {
            if (sdk.getStateAge() > 10_000) await sdk.waitForStateChange(15_000);
            if (!sdk.getState()?.inGame) await sdk.waitForReady(15_000);
          } catch (error) {
            throwIfExecutionAborted();
            // Still run: diagnosing a stale client is exactly when you need execute_code.
            record('warn', [`No fresh in-game state (${error instanceof Error ? error.message : error}); running anyway, actions may not take effect.`]);
          }
        } finally { active.delete(connecting); }
        throwIfExecutionAborted();

        const bot = tracked(connection.bot, 'bot', active, controller.signal, inFlight, () => !draining);
        const sdk = tracked(connection.sdk, 'sdk', active, controller.signal, inFlight, () => !draining);
        let userResult: unknown;
        if (typeof source !== 'string') {
          userResult = await (await loadScript(source.script))({ bot, sdk, args: options.args });
        } else {
          // The inner block lets code redeclare `args` (or bot/sdk) without a parameter clash.
          const compiled = new Bun.Transpiler({ loader: 'ts' }).transformSync(
            `const __rsExec = async (bot, sdk, Spells, args) => {{\n${source}\n}};`,
          );
          const fn = new Function(`${compiled}\nreturn __rsExec;`)();
          userResult = await fn(bot, sdk, Spells, options.args);
        }
        // Wait for calls the code started but did not await, so the answer and the world
        // snapshot reflect their effects. Calls that start now park (draining).
        draining = true;
        while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
        return userResult;
      };

      try {
        result = await executionContext.run({ signal: controller.signal, log: record }, () => abortable(work()));
      } catch (error) {
        draining = true;
        failure = error;
        failed = true;
        if (interruptedActions.length === 0) interruptedActions = [...active.values()];
      } finally {
        clearTimeout(timer);
        controller.signal.removeEventListener('abort', rememberActions);
      }
      const reason = controller.signal.aborted ? controller.signal.reason : undefined;
      // Detached continuations inherit this scope and must not dispatch after it ends.
      if (!controller.signal.aborted) controller.abort(new Error('Execution finished'));

      let error: ExecuteCodeResult['error'] = null;
      if (failed) {
        const kind = reason instanceof ExecutionStopped ? reason.kind
          : failure instanceof ExecutionStopped ? failure.kind
          : connected ? 'exception' : 'not_connected';
        error = { kind, message: redactCredentials(failure instanceof Error ? failure.message : formatLogArgument(failure)), activeActions: interruptedActions };
      }

      let value: unknown = null;
      if (!failed && result !== undefined) {
        try { value = redactValue(JSON.parse(JSON.stringify(result) ?? 'null')); }
        catch (serializeError) {
          failed = true;
          failure = serializeError;
          error = { kind: 'unserializable_result', message: formatLogArgument(serializeError), activeActions: [] };
        }
      }

      const parts: string[] = [];
      if (logs.length) parts.push('── Console ──', ...logs.lines());
      if (failed && error?.kind === 'unserializable_result') {
        parts.push('', '── Error ──', error.message);
      } else if (failed) {
        const errorText = failure instanceof Error
          ? formatLogArgument(failure).split('\n').slice(0, 7).join('\n')
          : formatLogArgument(failure);
        parts.push('', '── Error ──', errorText,
          `Elapsed: ${Date.now() - started}ms`,
          `Active action: ${interruptedActions.join(', ') || 'User code'}`);
      } else if (result !== undefined) {
        parts.push('', '── Result ──', JSON.stringify(value, null, 2));
      }

      let worldSummary: WorldSummary | null = null;
      const state = connection?.sdk.getState();
      if (state && world !== 'none') {
        const ticks = state.gameMessages?.map(message => message.tick) ?? [];
        if (ticks.length && ticks.every(tick => tick < connection!.lastShownMessageTick)) connection!.lastShownMessageTick = -1;
        const sinceTick = connection!.lastShownMessageTick;
        const stateAge = connection!.sdk.getStateAge();
        worldSummary = redactValue(summarizeWorldState(state, stateAge, { sinceTick, detail: world })) as WorldSummary;
        parts.push('', '── World State ──', redactCredentials(formatWorldState(state, stateAge, { sinceTick, brief: world === 'brief' })));
        // Advance only from messages present in this snapshot; tolerate client cycle resets.
        if (ticks.length) connection!.lastShownMessageTick = Math.max(connection!.lastShownMessageTick, ...ticks);
      }
      if (typeof source === 'string' && source.length > 2000) parts.push('', '── Tip ──', `For long or reused code, save it as a module under bots/${botName}/ (\`export default async ({ bot, sdk, args }) => ...\`) and pass it as \`script\`.`);

      const structured: ExecuteCodeResult = { ok: !failed, result: value, logs: logs.lines(), error, elapsedMs: Date.now() - started, world: worldSummary };
      // The lane stays locked until calls this session already started have settled, so the
      // next same-bot session cannot interleave with them. Started calls cannot be force-aborted,
      // and nearly all of them reject within milliseconds of the abort signal - but a call that
      // ignores it (a raw ws close wait, an unbounded fetch) must not wedge the lane forever,
      // so the hold is capped at one more session budget. The straggler keeps running detached.
      const pending = failed ? [...inFlight, ...(connectHold ? [connectHold] : [])] : [];
      let holdUntil: Promise<unknown> | undefined;
      if (pending.length > 0) {
        let cancelCap: () => void = () => {};
        const cap = new Promise<void>(resolve => { const timer = setTimeout(() => resolve(), timeoutMs); cancelCap = () => clearTimeout(timer); });
        holdUntil = Promise.race([Promise.allSettled(pending).then(() => {}), cap]).finally(cancelCap);
      }
      return { value: response(parts.join('\n').trim() || '(no output)', structured), holdUntil };
    });
  } catch (error) {
    // Cancelled while queued, or the request failed before any code ran.
    if (error instanceof ExecutionStopped) return executionError(error.kind, error.message, started);
    return executionError('exception', formatLogArgument(error), started);
  }
}

/** A failed execute_code result that never ran any code. */
export function executionError(kind: ExecutionErrorKind, message: string, started = Date.now()) {
  return response(`Error: ${message}`, { ok: false, result: null, logs: [], error: { kind, message, activeActions: [] }, elapsedMs: Date.now() - started, world: null });
}

function response(text: string, structured: ExecuteCodeResult) {
  return {
    content: [{ type: 'text' as const, text }],
    structuredContent: structured as unknown as Record<string, unknown>,
    ...(structured.ok ? {} : { isError: true }),
  };
}

const num = { type: 'number' } as const;
const str = { type: 'string' } as const;
const bool = { type: 'boolean' } as const;
const arr = (items: object) => ({ type: 'array', items });
const obj = (properties: Record<string, object>, description?: string) =>
  ({ type: 'object', properties, required: Object.keys(properties), ...(description ? { description } : {}) });
const nullable = (schema: object) => ({ anyOf: [schema, { type: 'null' }] });
const capped = (item: object) => obj({ total: num, items: arr(item) }, '`total` counts everything nearby; `items` is capped by the world option, never by crowding.');
const option = obj({ index: num, text: str });

/** JSON Schema for ExecuteCodeResult; keep in step with it and with summarizeWorldState (tested). */
export const EXECUTE_CODE_OUTPUT_SCHEMA = obj({
  ok: bool,
  result: { description: 'The JSON value the code returned, or null.' },
  logs: arr(str),
  error: nullable(obj({ kind: { type: 'string', enum: EXECUTION_ERROR_KINDS }, message: str, activeActions: arr(str) })),
  elapsedMs: num,
  world: nullable(obj({
    tick: num,
    inGame: bool,
    stateAgeMs: nullable(num),
    player: nullable(obj({
      name: str, combatLevel: num, x: num, z: num, level: num, hp: num, maxHp: num, runEnergy: num,
      isDead: bool, inCombat: bool, combatTargetIndex: nullable(num),
    })),
    skills: arr(obj({ name: str, level: num, baseLevel: num, xp: num })),
    inventory: obj({ freeSlots: num, items: arr(obj({ slot: num, id: num, name: str, count: num })) }),
    equipment: arr(obj({ slot: num, id: num, name: str })),
    dialog: nullable(obj({ text: nullable(str), isWaiting: bool, options: arr(option) }, 'Click options by `index` with sdk.sendClickDialog, or by text with sdk.clickDialogByText.')),
    modal: nullable(obj({
      kind: { type: 'string', enum: ['shop', 'bank', 'trade', 'ge', 'interface'] },
      interfaceId: num,
      options: arr(obj({ componentId: num, text: str })),
    }, 'An open modal blocks inventory actions; close it with bot.closeInterface().')),
    nearby: obj({
      npcs: capped(obj({
        index: num, id: num, name: str, combatLevel: num, x: num, z: num, distance: num,
        hp: nullable(num), maxHp: nullable(num), inCombat: bool, reachable: nullable(bool), options: arr(str),
      })),
      players: capped(obj({ index: num, name: str, combatLevel: num, x: num, z: num, distance: num })),
      locs: capped(obj({ id: num, name: str, x: num, z: num, distance: num, reachable: nullable(bool), options: arr(str) })),
      groundItems: capped(obj({ id: num, name: str, count: num, x: num, z: num, distance: num, reachable: nullable(bool) })),
    }),
    messages: obj({ chat: arr(obj({ from: str, text: str, private: bool })), system: arr(str) }, 'Messages not shown by a previous call.'),
  })),
});
