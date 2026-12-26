#!/usr/bin/env node
// Does an MCP server tell you when you misspell an argument?
//
//   node mcp-argument-check.mjs <server-url> <tool> '<json arguments that work>'
//
// It makes your call once as written, then once per argument with that
// argument's name misspelled, and prints what the server answered.
//
// Node 18 or newer, no dependencies, Streamable HTTP servers only.
// It refuses tools that are not marked readOnlyHint: true, because a call with
// a missing argument could still write something. Add --allow-unmarked if you
// know the tool only reads.
//
// Exit code: 0 every misspelling was named, 1 at least one was not, 2 could not run.
// MIT license.

const flags = process.argv.slice(2).filter((a) => a.startsWith('--'));
const [url, toolName, json] = process.argv.slice(2).filter((a) => !a.startsWith('--'));

function stop(message) {
  console.error(message);
  process.exit(2);
}

if (!url || !toolName || !json) {
  stop("Usage: node mcp-argument-check.mjs <server-url> <tool> '<json arguments that work>'");
}

let good;
try {
  good = JSON.parse(json);
} catch {
  stop('The third argument is not valid JSON.');
}
if (!good || typeof good !== 'object' || Array.isArray(good) || !Object.keys(good).length) {
  stop('Give at least one argument, as a JSON object.');
}

let nextId = 0;
let session;
let version = '2025-06-18';

async function send(method, params, notification = false) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (method !== 'initialize') headers['MCP-Protocol-Version'] = version;
  if (session) headers['Mcp-Session-Id'] = session;
  const id = notification ? undefined : ++nextId;
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    signal: AbortSignal.timeout(60_000),
  });
  session = response.headers.get('mcp-session-id') ?? session;
  const text = await response.text();
  if (notification) return undefined;

  const messages = [];
  if ((response.headers.get('content-type') ?? '').includes('text/event-stream')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (data) try { messages.push(JSON.parse(data)); } catch { /* not a JSON event */ }
    }
  } else {
    try { messages.push(JSON.parse(text)); } catch { /* handled below */ }
  }
  const reply = messages.find((m) => m.id === id) ?? messages.find((m) => m.error);
  if (!reply) throw new Error(`HTTP ${response.status}, no JSON-RPC reply to ${method}`);
  return reply;
}

async function call(args) {
  const reply = await send('tools/call', { name: toolName, arguments: args });
  if (reply.error) {
    return { failed: true, text: `${reply.error.message ?? ''} ${reply.error.data ? JSON.stringify(reply.error.data) : ''}`.trim() };
  }
  const { content = [], structuredContent, isError } = reply.result ?? {};
  const text = content.map((c) => c.text ?? '').join('\n') || JSON.stringify(structuredContent ?? '');
  return { failed: isError === true, text };
}

// Swap the last two different neighbouring letters: category -> categoyr.
// Checked against the schema so the typo is never another real argument.
function misspell(name, taken) {
  for (let i = name.length - 2; i >= 0; i--) {
    if (name[i] === name[i + 1]) continue;
    const typo = name.slice(0, i) + name[i + 1] + name[i] + name.slice(i + 2);
    if (!taken.has(typo)) return typo;
  }
  return `${name}x`;
}

const mentions = (text, word) =>
  new RegExp(`(^|[^A-Za-z0-9_])${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_]|$)`).test(text);

const short = (text) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 160 ? `${line.slice(0, 160)}...` : line;
};

async function main() {
  const init = await send('initialize', {
    protocolVersion: version,
    capabilities: {},
    clientInfo: { name: 'mcp-argument-check', version: '1.0.0' },
  });
  if (init.error) throw new Error(`initialize failed: ${init.error.message}`);
  version = init.result.protocolVersion ?? version;
  await send('notifications/initialized', undefined, true);

  let tool;
  let cursor;
  do {
    const page = await send('tools/list', cursor ? { cursor } : {});
    if (page.error) throw new Error(`tools/list failed: ${page.error.message}`);
    tool = page.result.tools.find((t) => t.name === toolName);
    cursor = page.result.nextCursor;
  } while (!tool && cursor);
  if (!tool) throw new Error(`The server has no tool called "${toolName}".`);

  if (tool.annotations?.readOnlyHint !== true && !flags.includes('--allow-unmarked')) {
    throw new Error(`"${toolName}" is not marked readOnlyHint: true. Nothing was called. Add --allow-unmarked if you know it only reads.`);
  }

  const known = new Set(Object.keys(tool.inputSchema?.properties ?? {}));
  const required = new Set(tool.inputSchema?.required ?? []);

  const base = await call(good);
  if (base.failed) throw new Error(`Your own call failed, so there is nothing to compare: ${short(base.text)}`);
  const again = await call(good);
  const stable = !again.failed && again.text === base.text;

  console.log(`${toolName} at ${url}`);
  console.log(`additionalProperties: ${JSON.stringify(tool.inputSchema?.additionalProperties) ?? 'not set'}`);
  console.log(`as written: ${short(base.text)}`);
  if (!stable) console.log('The same call gave two different answers, so "changed" below proves little.');

  let unnamed = 0;
  for (const name of Object.keys(good)) {
    const typo = misspell(name, new Set([...known, ...Object.keys(good)]));
    const args = Object.fromEntries(Object.entries(good).map(([k, v]) => [k === name ? typo : k, v]));
    const answer = await call(args);

    const named = mentions(answer.text, name) || mentions(answer.text, typo);
    let verdict;
    if (answer.failed && named) verdict = 'NAMED     the error names the argument';
    else if (answer.failed) verdict = 'UNNAMED   it failed without naming the argument';
    else if (answer.text === base.text) verdict = 'NO ERROR  same answer as your own call';
    else verdict = 'NO ERROR  but a different answer';
    if (!(answer.failed && named)) unnamed++;

    console.log(`\n${name} -> ${typo} (${required.has(name) ? 'required' : 'optional'})`);
    console.log(`  ${verdict}`);
    console.log(`  ${short(answer.text)}`);
  }
  console.log(`\n${Object.keys(good).length - unnamed} of ${Object.keys(good).length} misspellings were named.`);
  process.exitCode = unnamed ? 1 : 0;
}

main().catch((error) => stop(error.message));
