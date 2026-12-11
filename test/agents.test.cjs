'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AGENTS, tailRollout } = require('../engine/agents.cjs');
const { brief } = require('../engine/brief.cjs');

function events(agent, fixture) {
  const parser = AGENTS[agent].parser({ opts: {} });
  const lines = fs.readFileSync(path.join(__dirname, 'fixtures', fixture), 'utf8').split('\n').filter(Boolean);
  return lines.flatMap((l) => parser.parse(JSON.parse(l)));
}

test('claude: real run parses to start, context, text, limits, usage, done', () => {
  const ev = events('claude', 'claude-ok.jsonl');
  assert.equal(ev[0].kind, 'start');
  assert.equal(ev[0].model, 'claude-opus-5-5');
  const ctx = ev.find((e) => e.kind === 'context' && e.used != null);
  assert.equal(ctx.used, 2 + 26592 + 9620 + 4); // input + cache write + cache read + output
  assert.equal(ctx.window, 1_000_000);
  assert.deepEqual(ev.find((e) => e.kind === 'text'), { kind: 'text', text: 'ok' });
  assert.ok(ev.some((e) => e.kind === 'limit' && e.window === 'five_hour' && e.used === 0.07));
  const done = ev.find((e) => e.kind === 'done');
  assert.deepEqual([done.ok, done.summary], [true, 'ok']);
});

test('claude: Edit tool reports the tool and the file; read-only mode limits tools', () => {
  const ev = AGENTS.claude.parser().parse({
    type: 'assistant',
    message: { id: 'm1', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/w/src/a.ts', old_string: 'x', new_string: 'y' } }] },
  });
  assert.deepEqual(ev, [
    { kind: 'tool', tool: 'Edit', detail: '/w/src/a.ts' },
    { kind: 'file', files: [{ path: '/w/src/a.ts', change: 'edit' }] },
  ]);
  const ro = AGENTS.claude.args({ prompt: 'p', readOnly: true });
  assert.equal(ro[ro.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.ok(AGENTS.claude.args({ prompt: 'p' }).includes('--strict-mcp-config'));
  // the prompt goes in on stdin, never on the command line
  assert.equal(AGENTS.claude.promptVia, 'stdin');
  assert.ok(!AGENTS.claude.args({ prompt: 'SECRET-PROMPT' }).includes('SECRET-PROMPT'));
});

test('codex: real run parses messages, the file change and usage', () => {
  const ev = events('codex', 'codex-write.jsonl');
  assert.equal(ev[0].kind, 'start');
  const file = ev.find((e) => e.kind === 'file');
  assert.equal(path.basename(file.files[0].path), 'hello.txt');
  assert.equal(ev.filter((e) => e.kind === 'text').at(-1).text, 'done');
  assert.deepEqual(ev.find((e) => e.kind === 'usage'), { kind: 'usage', input: 43811, output: 78 });
  const ca = AGENTS.codex.args({ prompt: 'p', readOnly: true });
  assert.deepEqual(ca.slice(0, 4), ['exec', '--json', '-s', 'read-only']);
  assert.equal(ca.at(-1), '-'); // read the prompt from stdin
  assert.equal(AGENTS.codex.promptVia, 'stdin');
});

test('codex: context and limits come from tailing its session log', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rebgent-codex-'));
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dir = path.join(home, 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
  fs.mkdirSync(dir, { recursive: true });
  const line = {
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 21954, output_tokens: 5 }, model_context_window: 258400 },
      rate_limits: { primary: { used_percent: 1.0, window_minutes: 300, resets_at: 1796950947 }, secondary: { used_percent: 20, window_minutes: 10080 } },
    },
  };
  fs.writeFileSync(path.join(dir, 'rollout-x-THREAD1.jsonl'), JSON.stringify(line) + '\n');
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  const got = [];
  const stop = tailRollout('THREAD1', (e) => got.push(e));
  stop(); // final read
  process.env.CODEX_HOME = old;
  assert.deepEqual(got[0], { kind: 'context', used: 21959, window: 258400, exact: true });
  assert.ok(got.some((e) => e.kind === 'limit' && e.window === 'five_hour' && e.used === 0.01));
  assert.ok(got.some((e) => e.kind === 'limit' && e.window === 'seven_day' && e.used === 0.2));
});

test('gemini (agy): real run parses start, tool, file, context, done', () => {
  const ev = events('gemini', 'agy-write.jsonl');
  assert.equal(ev[0].kind, 'start');
  const tool = ev.find((e) => e.kind === 'tool');
  assert.equal(tool.tool, 'write_file');
  const file = ev.find((e) => e.kind === 'file');
  assert.equal(path.basename(file.files[0].path), 'agy.txt');
  const ctx = ev.filter((e) => e.kind === 'context' && e.used != null);
  assert.equal(ctx[0].used, 24048 + 0 + 134);
  const done = ev.find((e) => e.kind === 'done');
  assert.deepEqual([done.ok, done.summary], [true, 'done']);
  const ro = AGENTS.gemini.args({ prompt: 'p', readOnly: true });
  assert.equal(ro[ro.indexOf('--mode') + 1], 'plan');
  assert.equal(AGENTS.gemini.bin, 'agy');
});

test('gemini (agy): empty final response falls back to its last spoken text, never the status word', () => {
  const parser = AGENTS.gemini.parser({ opts: {} });
  const ev = [
    { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'AGREE. ' } },
    { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Fair summary.' } },
    { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { parameters: { CommandLine: 'ls' } } } },
    { event: 'result', result: { status: 'SUCCESS', response: '' } },
  ].flatMap((e) => parser.parse(e));
  const done = ev.find((e) => e.kind === 'done');
  assert.equal(done.summary, 'AGREE. Fair summary.');
  const empty = AGENTS.gemini.parser({ opts: {} }).parse({ event: 'result', result: { status: 'SUCCESS', response: '' } });
  assert.equal(empty.find((e) => e.kind === 'done').summary, null);
});

test('local + API agents run the built-in Rebgent agent', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rebgent-args-'));
  const a = AGENTS.local.args({ prompt: 'hi', model: 'qwen3:8b', cwd: '/w', runDir: dir });
  assert.equal(AGENTS.local.bin, process.execPath);
  assert.match(a[0], /miniagent\.cjs$/);
  const cfg = JSON.parse(fs.readFileSync(a[1], 'utf8'));
  assert.deepEqual([cfg.provider, cfg.model, cfg.prompt, cfg.tools], ['local', 'qwen3:8b', 'hi', 'full']);
  const ro = JSON.parse(fs.readFileSync(AGENTS.deepseek.args({ prompt: 'q', readOnly: true, cwd: '/w', runDir: dir })[1], 'utf8'));
  assert.equal(ro.tools, 'read');
  const none = JSON.parse(fs.readFileSync(AGENTS.deepseek.args({ prompt: 'q', readOnly: true, noTools: true, cwd: '/w', runDir: dir })[1], 'utf8'));
  assert.equal(none.tools, 'none');
  assert.equal(AGENTS.local.env.ELECTRON_RUN_AS_NODE, '1');
  assert.deepEqual(AGENTS.local.parser().parse({ rebgent: 1, kind: 'text', text: 'x' }), [{ kind: 'text', text: 'x' }]);
});

test('brief: split mode lists teammates\' tasks; same mode does not', () => {
  const tasks = { claude: 'build the API', codex: 'build the UI' };
  const b = brief('claude', tasks, 'split');
  assert.match(b, /You are Claude, one of 2/);
  assert.match(b, /- Codex: build the UI/);
  assert.match(b, /Your task:\nbuild the API/);
  const s = brief('codex', { claude: 'x', codex: 'x' }, 'same');
  assert.match(s, /SAME task/);
  assert.doesNotMatch(s, /teammates are doing/);
});
