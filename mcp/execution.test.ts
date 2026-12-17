/**
 * Focused tests for execute_code session semantics: per-bot FIFO ordering,
 * post-terminal SDK-call blocking, the quiescence hold, request-scoped
 * console capture, and preservation of TS bodies / logs on failure.
 *
 * The manager/sdk fakes here are structural: execute_code only needs
 * get/connect plus whatever methods the user code calls through the
 * tracked proxies. World snapshots are disabled (`world: 'none'`) so the
 * assertions stay on session semantics; the snapshot itself is covered by
 * sdk/test/execution-cancellation.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { executeCode, BotExecutions, type ExecuteCodeResult } from './execute-code';
import type { BotConnection } from './api/index';
import type { BotSDK } from '../sdk';
import type { BotActions } from '../sdk/actions';

/** Minimal in-game state: with world: 'none' only the readiness check reads it. */
const state = () => ({ inGame: true, tick: 1 });

/** A fake sdk: the base methods execute_code always touches, plus test hooks. */
function sdk(methods: Record<string, unknown> = {}) {
  return { getStateAge: () => 0, getState: () => state(), ...methods };
}

function connectionOf(sdk: object, name: string): BotConnection {
  return { sdk: sdk as unknown as BotSDK, bot: {} as unknown as BotActions, username: name, connected: true, lastShownMessageTick: -1 };
}

/** A manager that serves pre-connected bots by (case-insensitive) name. */
function managerOf(sdkByName: Record<string, object>) {
  const connections = new Map<string, BotConnection>();
  for (const [name, s] of Object.entries(sdkByName)) connections.set(name.toLowerCase(), connectionOf(s, name));
  return {
    get: (name: string) => connections.get(name.toLowerCase()),
    connect: async (name: string) => {
      const existing = connections.get(name.toLowerCase());
      if (existing) return existing;
      const fresh = connectionOf({}, name);
      connections.set(name.toLowerCase(), fresh);
      return fresh;
    },
  };
}

const structured = (result: { structuredContent?: unknown }): ExecuteCodeResult =>
  result.structuredContent as ExecuteCodeResult;

const worldNone = { world: 'none' as const };

describe('minimal execute_code session', () => {
  test('executes TypeScript and captures request-scoped logs', async () => {
    const outcome = await executeCode(managerOf({ alpha: sdk() }), 'alpha', `
      const count: number = 2;
      console.log('count', count);
      return count + 1;
    `, 1_000, undefined, new BotExecutions(), worldNone);

    expect(outcome.isError).toBeUndefined();
    expect(structured(outcome)).toMatchObject({ ok: true, result: 3, logs: ['count 2'] });
  });

  test('preserves logs when user code fails', async () => {
    const outcome = await executeCode(managerOf({ alpha: sdk() }), 'alpha',
      'console.warn("before"); throw new Error("boom");', 1_000, undefined, new BotExecutions(), worldNone);

    expect(outcome.isError).toBeTrue();
    expect(structured(outcome)).toMatchObject({
      ok: false,
      error: { kind: 'exception', message: 'boom' },
      logs: ['[warn] before'],
    });
  });

  test('drains unawaited SDK calls before reporting success', async () => {
    let settled = false;
    const outcome = await executeCode(
      managerOf({ alpha: sdk({ slow: async () => { await Bun.sleep(15); settled = true; } }) }),
      'alpha', 'sdk.slow(); return "done";', 1_000, undefined, new BotExecutions(), worldNone);

    expect(structured(outcome)).toMatchObject({ ok: true, result: 'done' });
    expect(settled).toBeTrue();
  });

  test('blocks follow-up SDK calls after timeout and holds the next session until the started call settles', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const manager = managerOf({
      alpha: sdk({
        first: async () => { events.push('first:start'); await gate; events.push('first:end'); },
        second: () => { events.push('second-call-started'); },
        probe: () => { events.push('probe'); },
      }),
    });
    const executions = new BotExecutions();

    const first = executeCode(manager, 'alpha', 'await sdk.first(); await sdk.second();', 10, undefined, executions, worldNone);
    await Bun.sleep(5); // first started, parked inside sdk.first()
    const second = executeCode(manager, 'alpha', 'return await sdk.probe();', 1_000, undefined, executions, worldNone);
    await Bun.sleep(30); // first timed out; second must not have started

    const firstResult = await first;
    expect(firstResult.isError).toBeTrue();
    expect(structured(firstResult).error).toMatchObject({ kind: 'timeout' });
    expect(structured(firstResult).error!.activeActions).toContain('sdk.first');
    expect(events).toEqual(['first:start']); // second still queued behind the quiescence hold

    releaseFirst();
    const secondResult = await second;
    expect(secondResult.isError).toBeUndefined();
    expect(structured(secondResult).ok).toBeTrue();
    expect(events).toEqual(['first:start', 'first:end', 'probe']); // sdk.second never ran: parked post-terminal
  });

  test('classifies client cancellation separately from timeout, including cancel-while-queued', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const manager = managerOf({
      alpha: sdk({
        first: async () => { events.push('first:start'); await gate; events.push('first:end'); },
      }),
    });
    const executions = new BotExecutions();

    const first = executeCode(manager, 'alpha', 'await sdk.first(); return "first-done";', 5_000, undefined, executions, worldNone);
    await Bun.sleep(5);
    const controller = new AbortController();
    const second = executeCode(manager, 'alpha', 'return "second";', 5_000, controller.signal, executions, worldNone);
    await Bun.sleep(5);
    controller.abort(new Error('client stopped waiting'));

    const secondResult = await second; // rejected promptly while still queued
    expect(secondResult.isError).toBeTrue();
    expect(structured(secondResult).error).toMatchObject({ kind: 'cancelled', message: 'client stopped waiting' });
    expect(events).toEqual(['first:start']); // the running session was NOT disturbed

    releaseFirst();
    const firstResult = await first;
    expect(firstResult.isError).toBeUndefined();
    expect(structured(firstResult)).toMatchObject({ ok: true, result: 'first-done' });
    expect(events).toEqual(['first:start', 'first:end']);
  });

  test('serializes same-bot sessions in arrival order while different bots proceed concurrently', async () => {
    const order: string[] = [];
    let releaseSlow!: () => void;
    const gate = new Promise<void>(resolve => { releaseSlow = resolve; });
    const manager = managerOf({
      alpha: sdk({
        slowA: async () => { order.push('slowA:start'); await gate; order.push('slowA:end'); },
        probeA: () => { order.push('probeA'); },
      }),
      beta: sdk({ probeB: () => { order.push('probeB'); } }),
    });
    const executions = new BotExecutions();

    const first = executeCode(manager, 'alpha', 'await sdk.slowA(); return 1;', 5_000, undefined, executions, worldNone);
    await Bun.sleep(5);
    const second = executeCode(manager, 'alpha', 'await sdk.probeA(); return 2;', 5_000, undefined, executions, worldNone);
    const other = executeCode(manager, 'beta', 'await sdk.probeB(); return 3;', 5_000, undefined, executions, worldNone);

    const otherResult = await other; // different bot: does not wait for alpha
    expect(otherResult.isError).toBeUndefined();
    expect(structured(otherResult).result).toBe(3);
    await Bun.sleep(10);
    expect(order).toEqual(['slowA:start', 'probeB']); // alpha's second session still queued

    releaseSlow();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.isError).toBeUndefined();
    expect(secondResult.isError).toBeUndefined();
    expect(order).toEqual(['slowA:start', 'probeB', 'slowA:end', 'probeA']);
  });

  test('disconnect_bot cancels sessions queued behind the running one and does not wait for either', async () => {
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const manager = managerOf({
      alpha: sdk({
        first: async () => { events.push('first:start'); await gate; events.push('first:end'); },
        probe: () => { events.push('b-ran'); },
      }),
    });
    const executions = new BotExecutions();

    const first = executeCode(manager, 'alpha', 'await sdk.first();', 5_000, undefined, executions, worldNone);
    await Bun.sleep(5);
    const second = executeCode(manager, 'alpha', 'await sdk.probe(); return "b";', 5_000, undefined, executions, worldNone);
    await Bun.sleep(5);

    // What disconnect_bot does: interrupt the holder, cancel the queue, run now —
    // not gated on the hung sdk.first behind the disconnect.
    await executions.interruptAndRun('alpha', undefined, async () => { events.push('disconnect'); return { value: undefined }; });
    expect(events).toEqual(['first:start', 'disconnect']); // B never ran; the disconnect did not wait

    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(structured(firstResult).error).toMatchObject({ kind: 'cancelled', message: 'Interrupted by disconnect_bot' });
    expect(structured(secondResult).error).toMatchObject({ kind: 'cancelled', message: 'Interrupted by disconnect_bot' });
    expect(events).toEqual(['first:start', 'disconnect']); // queued session's code never started

    releaseFirst(); // the abandoned call settles on its own; nobody is waiting on it anymore
    await Bun.sleep(5);
    expect(events).toEqual(['first:start', 'disconnect', 'first:end']);
  });

  test('keeps the next session queued until a timed-out session is quiescent, connect included', async () => {
    const connections = new Map<string, BotConnection>();
    let releaseConnect!: () => void;
    const connectGate = new Promise<void>(resolve => { releaseConnect = resolve; });
    let connectCalls = 0;
    const manager = {
      get: (name: string) => connections.get(name.toLowerCase()),
      connect: async (name: string) => {
        connectCalls++;
        await connectGate;
        const fresh = connectionOf(sdk(), name);
        connections.set(name.toLowerCase(), fresh);
        return fresh;
      },
    };
    const executions = new BotExecutions();

    // Connect hangs; the session times out waiting for fresh state.
    const first = await executeCode(manager, 'alpha', 'return 1;', 10, undefined, executions, worldNone);
    expect(first.isError).toBeTrue();
    expect(structured(first).error).toMatchObject({ kind: 'timeout' });
    expect(structured(first).error!.activeActions).toContain('Connecting / waiting for fresh state');

    // The next session must not start (or re-connect) while the first is quiescing.
    const second = executeCode(manager, 'alpha', 'return 2;', 5_000, undefined, executions, worldNone);
    await Bun.sleep(20);
    expect(connectCalls).toBe(1); // exactly the abandoned connect; the queued session has not started

    releaseConnect();
    const secondResult = await second;
    expect(secondResult.isError).toBeUndefined();
    expect(structured(secondResult)).toMatchObject({ ok: true, result: 2 });
    expect(connectCalls).toBe(1); // reused the connection the first session's connect produced
  });
});
