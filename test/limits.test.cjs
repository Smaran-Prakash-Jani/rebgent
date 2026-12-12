'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { claudeSavedLimits, codexSavedLimits } = require('../engine/agents.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rebgent-lim-'));
const iso = (ms) => new Date(Date.now() + ms).toISOString();

test("Claude: reads Claude Code's saved usage; a window past its reset counts as unused", () => {
  const f = path.join(tmp(), '.claude.json');
  fs.writeFileSync(f, JSON.stringify({ cachedUsageUtilization: { fetchedAtMs: 123, utilization: { five_hour: { utilization: 75, utilization_precise: 74.6, resets_at: iso(-60000) }, seven_day: { utilization: 40, resets_at: iso(3600000) } } } }));
  const [five, week] = claudeSavedLimits(f);
  assert.deepEqual([five.window, five.used, five.reset], ['five_hour', 0, true]);
  assert.deepEqual([week.window, week.used, week.asOf], ['seven_day', 0.4, 123]);
  assert.ok(week.resetsAt > Date.now());
  assert.deepEqual(claudeSavedLimits(path.join(tmp(), 'missing.json')), []);
});

test('Codex: newest session log, last rate_limits line', () => {
  const home = tmp();
  const day = path.join(home, 'sessions', '2026', '12', '11');
  fs.mkdirSync(day, { recursive: true });
  const line = (p, s) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'token_count', rate_limits: { primary: { used_percent: p, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 600 }, secondary: { used_percent: s, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86400 } } } });
  fs.writeFileSync(path.join(day, 'rollout-a.jsonl'), [line(10, 20), line(30, 54), '{"type":"other"}'].join('\n'));
  const r = codexSavedLimits(home);
  assert.deepEqual(r.map((l) => [l.window, l.used]), [['five_hour', 0.3], ['seven_day', 0.54]]);
  assert.deepEqual(codexSavedLimits(tmp()), []);
});
