/**
 * MCP stdio handshake probe (validation for the per-bot FIFO PR).
 * Spawns `bun mcp/server.ts`, performs the JSON-RPC initialize + initialized
 * handshake + tools/list over stdio, and asserts the server answers with its
 * identity without ever writing non-protocol text to stdout.
 */
import { spawn } from 'child_process';
import { resolve } from 'path';

const child = spawn('bun', ['mcp/server.ts'], {
  cwd: resolve(import.meta.dir, '..'),
  stdio: ['pipe', 'pipe', 'pipe'],
});
let stdout = '';
let stderr = '';
child.stdout.on('data', d => { stdout += d; });
child.stderr.on('data', d => { stderr += d; });

const send = (obj: object) => child.stdin.write(JSON.stringify(obj) + '\n');
const fail = (msg: string) => {
  console.error(`PROBE FAIL: ${msg}\n--stderr tail--\n${stderr.split('\n').slice(-8).join('\n')}`);
  child.kill();
  process.exit(1);
};

const waitForStderr = async (pattern: RegExp, ms = 120_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pattern.test(stderr)) return;
    await new Promise(r => setTimeout(r, 100));
  }
  return fail('server never became ready (no "Server running on stdio" on stderr)');
};
await waitForStderr(/Server running on stdio/); // send only once the transport is attached

const waitFor = async (pattern: RegExp, what: string, ms = 180_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const line = stdout.split('\n').find(l => pattern.test(l));
    if (line) return line;
    await new Promise(r => setTimeout(r, 250));
    if (child.exitCode !== null) return fail(`server exited early (${child.exitCode}) before ${what}`);
  }
  return fail(`timed out waiting for ${what}; stdout so far: ${stdout.slice(0, 500)}`);
};

send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'handshake-probe', version: '0.0.0' } } });
const initLine = await waitFor(/"serverInfo"/, 'initialize response');
const init = JSON.parse(initLine!);
if (init.result?.serverInfo?.name !== 'rs-agent-bot') fail(`unexpected serverInfo: ${initLine}`);
if (init.result?.protocolVersion === undefined) fail('initialize response has no protocolVersion');
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
const toolsLine = await waitFor(/"id":2/, 'tools/list response');
const tools = JSON.parse(toolsLine!);
const names = tools.result.tools.map((t: { name: string }) => t.name).sort();
if (JSON.stringify(names) !== JSON.stringify(['disconnect_bot', 'execute_code', 'get_market', 'list_bots']))
  fail(`unexpected tool list: ${names}`);

// Protocol discipline: stdout must contain only JSON-RPC responses, no banner/log lines.
const nonJson = stdout.split('\n').filter(l => l.trim() && !l.startsWith('{'));
if (nonJson.length) fail(`non-JSON-RPC text on stdout: ${JSON.stringify(nonJson.slice(0, 3))}`);

console.log('PROBE PASS: initialize + initialized + tools/list over stdio');
console.log(`serverInfo: ${JSON.stringify(init.result.serverInfo)} protocolVersion: ${init.result.protocolVersion}`);
console.log(`tools: ${names.join(', ')}`);
console.log(`stdout lines: ${stdout.split('\n').filter(l => l.trim()).length}, all JSON-RPC`);
child.kill();
process.exit(0);
