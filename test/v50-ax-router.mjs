import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();

if (!globalThis.chrome) {
  globalThis.chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({ version: '50.0.0' }), onMessage: { addListener() {} } },
    tabs: { get: async () => ({ id: 1, url: 'https://example.com' }) },
  };
}
if (!globalThis.browser) globalThis.browser = globalThis.chrome;

function makeSnapshot(controlCount = 3, extras = {}) {
  const controls = [];
  for (let i = 1; i <= controlCount; i++) {
    controls.push({
      ref: `ref_${i}`,
      role: i <= 2 ? 'textbox' : 'button',
      name: i === 1 ? 'First Name' : i === 2 ? 'Last Name' : `Action ${i}`,
      kinds: i <= 2 ? ['fill'] : ['click'],
      disabled: false,
      form: 'form_1',
      value: '',
      checked: null,
      options: [],
      signature: `sig_${i}`,
    });
  }
  return {
    documentToken: 'doc-1',
    pageUrl: 'https://app.example/form',
    pageTitle: 'Example Form Page',
    hasOpenDialog: false,
    scrollState: { scrollY: 0, innerHeight: 800, scrollHeight: 2000, atTop: true, atBottom: false },
    links: [{ ref: 'ref_3', text: 'Action 3', href: 'https://app.example/next' }],
    textExcerpt: 'Fill in your details.',
    hasMore: false,
    totalControlsSeen: controlCount,
    structure: `struct_${controlCount}`,
    progress: `prog_${controlCount}`,
    hasSensitiveControls: false,
    controls,
    ...extras,
  };
}

const sure = (choice, confidence = 0.95) => ({
  type: 'choice',
  choice,
  confidence,
  probabilities: { [choice]: confidence },
});

test('Phase 3 shared modules (decision-router, systemone-fast, accessibility-tree) are byte-identical across Chrome and Firefox', async () => {
  for (const rel of [
    'src/agent/decision-router.js',
    'src/agent/systemone-fast.js',
    'src/content/accessibility-tree.js',
  ]) {
    const a = await fs.readFile(path.join(ROOT, 'src/chrome', rel));
    const b = await fs.readFile(path.join(ROOT, 'src/firefox', rel));
    assert.equal(a.equals(b), true, `${rel} must be byte-identical`);
  }
  const axSrc = await fs.readFile(path.join(ROOT, 'src/chrome/src/content/accessibility-tree.js'), 'utf8');
  assert.match(axSrc, /jevCollector\.size < 64/, 'AX collector must capture up to 64 controls');
  assert.match(axSrc, /totalControlsSeen:/);
  assert.match(axSrc, /hasOpenDialog,/);
  assert.match(axSrc, /scrollState:/);
});

for (const build of ['chrome', 'firefox']) {
  const router = await import(pathToFileURL(path.join(ROOT, `src/${build}/src/agent/decision-router.js`)).href);
  const fast = await import(pathToFileURL(path.join(ROOT, `src/${build}/src/agent/systemone-fast.js`)).href);
  const cfgMod = await import(pathToFileURL(path.join(ROOT, `src/${build}/src/agent/decision-config.js`)).href);
  const { Agent } = await import(pathToFileURL(path.join(ROOT, `src/${build}/src/agent/agent.js`)).href);

  test(`${build}: buildV50AxDecisionRequest honors 100 KB vs 12 KB capabilities and 64 controls`, () => {
    const bigSnap = makeSnapshot(64, { textExcerpt: 'A'.repeat(1400) });
    const req100k = router.buildV50AxDecisionRequest({
      task: 'Submit the form',
      snapshot: bigSnap,
      capabilities: { maxTextBytes: 100_000 },
      literalValues: [{ purpose: 'First Name', text: 'Ada' }, { purpose: 'Last Name', text: 'Lovelace' }],
    });
    assert.ok(req100k);
    assert.equal(req100k.controls.length, 64);
    assert.ok(req100k.questions.batch_targets, 'batch_targets offered for multi literal fill');

    const req12k = router.buildV50AxDecisionRequest({
      task: 'Submit the form',
      snapshot: bigSnap,
      capabilities: { maxTextBytes: 12_000 },
    });
    assert.ok(req12k);
    assert.equal(req12k.controls.length, 24);
    assert.ok(Buffer.byteLength(JSON.stringify(req12k.state), 'utf8') <= 12_000);
  });

  test(`${build}: decideV50AxStep handles all 8 typed Stage-2 escalations and sensitive controls`, () => {
    const snap = makeSnapshot(4);
    const req = router.buildV50AxDecisionRequest({ task: 'Do task', snapshot: snap, capabilities: { maxTextBytes: 100_000 } });
    for (const stage2 of Object.values(router.STAGE2_ESCALATIONS)) {
      const res = router.decideV50AxStep({
        request: req,
        answers: { action: sure('escalate_llm'), escalation: sure(stage2, 0.90) },
        snapshot: snap,
      });
      assert.deepEqual(res, { kind: 'escalate', stage2, reason: `escalate_${stage2}` });
    }
    const sensitive = router.decideV50AxStep({
      request: req,
      answers: { action: sure('click_ax'), target: sure('ref_3') },
      snapshot: makeSnapshot(4, { hasSensitiveControls: true }),
    });
    assert.equal(sensitive.kind, 'escalate');
    assert.equal(sensitive.stage2, router.STAGE2_ESCALATIONS.LLM_CLARIFY_OR_GUARD);
  });

  test(`${build}: CLOSED_SAFE_KEYS allows Enter and rejects non-safe keys; browser_batch enforces literal values`, () => {
    const literals = [
      { purpose: 'First Name', text: 'Ada' },
      { purpose: 'Last Name', text: 'Lovelace' },
    ];
    const snap = makeSnapshot(4);
    const req = router.buildV50AxDecisionRequest({
      task: 'Fill Ada Lovelace',
      snapshot: snap,
      capabilities: { maxTextBytes: 100_000 },
      literalValues: literals,
    });
    const safeKey = router.decideV50AxStep({
      request: req,
      answers: { action: sure('press_keys'), key_name: sure('Enter') },
      snapshot: snap,
    });
    assert.equal(safeKey.kind, 'tools');
    assert.deepEqual(safeKey.calls[0], { name: 'press_keys', args: { keys: 'Enter' } });

    const unsafeKey = router.decideV50AxStep({
      request: req,
      answers: { action: sure('press_keys'), key_name: sure('Delete') },
      snapshot: snap,
    });
    assert.equal(unsafeKey.kind, 'escalate');

    const batchOk = router.decideV50AxStep({
      request: req,
      answers: {
        action: sure('browser_batch'),
        value_0: sure('ref_1'),
        value_1: sure('ref_2'),
        batch_targets: { type: 'multi_select', selected: ['ref_1', 'ref_2'], confidence: 0.95 },
      },
      snapshot: snap,
      literalValues: literals,
    });
    assert.equal(batchOk.kind, 'tools');
    assert.equal(batchOk.calls[0].name, 'browser_batch');
    assert.equal(batchOk.calls[0].args.actions.length, 2);

    const composeEsc = router.decideV50AxStep({
      request: router.buildV50AxDecisionRequest({ task: 'Write a poem', snapshot: snap, capabilities: { maxTextBytes: 100_000 } }),
      answers: { action: sure('browser_batch') },
      snapshot: snap,
      literalValues: [],
    });
    assert.equal(composeEsc.kind, 'escalate');
    assert.equal(composeEsc.stage2, router.STAGE2_ESCALATIONS.LLM_COMPOSE_VALUES);
  });

  test(`${build}: JevFastSession tracks recentActions and _v50PrepareResearchPlan hints explicit multi-URL batches`, () => {
    const session = new fast.JevFastSession();
    for (let i = 0; i < 8; i++) session.recordAction({ name: 'click_ax', ref: `ref_${i}`, ok: true });
    assert.equal(session.recentActions.length, 6);
    assert.equal(session.recentActions[0].ref, 'ref_2');

    const agent = new Agent({ provider: { model: 'gpt-4o', chat: async () => ({ content: '' }) } });
    const hint = agent._v50PrepareResearchPlan(1, 'Compare https://a.example/x and https://b.example/y', { researchIntent: 'multi_source_research' });
    assert.match(hint, /V50 RESEARCH BATCH HINT/);
    assert.equal(agent._v50PrepareResearchPlan(1, 'Check https://a.example/x only', { researchIntent: 'multi_source_research' }), '');
  });

  test(`${build}: _maybeJevFastTurn routes rich V50 snapshot through decision-router and records stage2 escalation`, async () => {
    const agent = new Agent({ provider: { model: 'gpt-4o', chat: async () => ({ content: '' }) } });
    const tabId = 55;
    agent.currentRunId.set(tabId, 'run-v50-ax');
    agent.systemOneContext = () => ({ runId: 'run-v50-ax', costState: null, isCurrent: () => true });
    agent._jevSettings = async () => ({
      typesafeApiKey: 'test-key',
      decisionConfig: cfgMod.resolveDecisionConfig({
        systemOneEnabled: true,
        decisionProvider: 'typesafe',
        decisionModel: 'jev-1.14.0',
        typesafeApiKey: 'test-key',
        systemOneFastBrowser: true,
      }),
    });
    const verdicts = [];
    agent.recordSystemOneVerdict = (_tabId, meta) => verdicts.push(meta);

    agent._jevSessions = new Map();
    const session = new fast.JevFastSession();
    session.observe(makeSnapshot(4));
    agent._jevSessions.set(tabId, session);

    agent.evaluateSystemOne = async (_tabId, _judge, req) => {
      assert.ok(req.questions.escalation, 'V50 rich request must include typed escalation question');
      return { model: 'jev-1.14.0', answers: { action: sure('click_ax'), target: sure('ref_3') } };
    };

    const allowed = new Set(['get_accessibility_tree', 'click_ax', 'set_field', 'browser_batch']);
    const turn1 = await agent._maybeJevFastTurn(tabId, 'Click Action 3', [], 'act', allowed, {}, null);
    assert.equal(turn1.toolCalls[0].function.name, 'click_ax');
    assert.equal(verdicts.at(-1).protocol, 'v50_ax');

    agent.evaluateSystemOne = async () => ({
      model: 'jev-1.14.0',
      answers: { action: sure('escalate_llm'), escalation: sure(router.STAGE2_ESCALATIONS.LLM_COMPOSE_VALUES, 0.92) },
    });
    const turn2 = await agent._maybeJevFastTurn(tabId, 'Draft a bio', [], 'act', allowed, {}, null);
    assert.equal(turn2, null);
    assert.equal(session.lastEscalation.stage2, 'llm_compose_values');
    assert.equal(verdicts.at(-1).stage2, 'llm_compose_values');
  });
}
