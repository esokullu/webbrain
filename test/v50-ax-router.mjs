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
  const judgeMod = await import(pathToFileURL(path.join(ROOT, `src/${build}/src/agent/systemone-judge.js`)).href);
  const batchMod = await import(pathToFileURL(path.join(ROOT, `src/${build}/src/agent/browser-batch.js`)).href);
  const toolsMod = await import(pathToFileURL(path.join(ROOT, `src/${build}/src/agent/tools.js`)).href);
  const argsMod = await import(pathToFileURL(path.join(ROOT, `src/${build}/src/agent/tool-arguments.js`)).href);
  const { Agent } = await import(pathToFileURL(path.join(ROOT, `src/${build}/src/agent/agent.js`)).href);

  const pressKeysSchema = toolsMod.getToolsForMode('act', { tier: 'full' }).find(t => t.function.name === 'press_keys')?.function?.parameters;
  const batchSchema = toolsMod.getToolsForMode('act', { tier: 'full' }).find(t => t.function.name === 'browser_batch')?.function?.parameters;
  const setFieldSchema = toolsMod.getToolsForMode('act', { tier: 'full' }).find(t => t.function.name === 'set_field')?.function?.parameters;

  test(`${build}: buildV50AxDecisionRequest honors 100 KB vs 12 KB capabilities, 64 controls, valid judge question types, and uncached fill choices`, async () => {
    const bigSnap = makeSnapshot(64, { textExcerpt: 'A'.repeat(1400) });
    const reqUncached = router.buildV50AxDecisionRequest({
      task: 'Submit the form',
      snapshot: bigSnap,
      capabilities: { maxTextBytes: 100_000 },
    });
    assert.ok(reqUncached.questions.action.criteria.set_field, 'set_field must be offered before values are prepared');
    assert.ok(reqUncached.questions.action.criteria.browser_batch, 'browser_batch must be offered before values are prepared');

    const req100k = router.buildV50AxDecisionRequest({
      task: 'Submit the form',
      snapshot: bigSnap,
      capabilities: { maxTextBytes: 100_000 },
      literalValues: [{ purpose: 'First Name', text: 'Ada' }, { purpose: 'Last Name', text: 'Lovelace' }],
    });
    assert.ok(req100k);
    assert.equal(req100k.controls.length, 64);
    assert.equal(req100k.questions.batch_targets, undefined, 'must not emit unsupported multi_select questions');
    let judgeReachedFetch = false;
    const judge = judgeMod.createSystemOneJudge({
      fetchImpl: async () => {
        judgeReachedFetch = true;
        return new Response(JSON.stringify({ model: 'jev-1.14.0', usage: { output_tokens: 1 }, answers: {} }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      },
    });
    await judge.evaluate({
      config: { enabled: true, provider: 'typesafe', model: 'jev-1.14.0', capabilities: { maxTextBytes: 100_000, longContext: true } },
      apiKey: 'k',
      state: req100k.state,
      questions: req100k.questions,
    }).catch(() => {});
    assert.equal(judgeReachedFetch, true, 'validateQuestions in systemone-judge must accept all generated questions');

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
    assert.deepEqual(safeKey.calls[0], { name: 'press_keys', args: { key: 'Enter' } });
    assert.equal(argsMod.validateToolArguments('press_keys', safeKey.calls[0].args, pressKeysSchema).ok, true);

    for (const badKey of ['Delete', 'PageUp', 'PageDown']) {
      const unsafeKey = router.decideV50AxStep({
        request: req,
        answers: { action: sure('press_keys'), key_name: sure(badKey) },
        snapshot: snap,
      });
      assert.equal(unsafeKey.kind, 'escalate');
    }

    const batchOk = router.decideV50AxStep({
      request: req,
      answers: {
        action: sure('browser_batch'),
        value_0: sure('ref_1'),
        value_1: sure('ref_2'),
      },
      snapshot: snap,
      literalValues: literals,
    });
    assert.equal(batchOk.kind, 'tools');
    assert.equal(batchOk.calls[0].name, 'browser_batch');
    assert.deepEqual(batchOk.calls[0].args.actions, [
      { name: 'set_field', input: { ref_id: 'ref_1', text: 'Ada', submit: false } },
      { name: 'set_field', input: { ref_id: 'ref_2', text: 'Lovelace', submit: false } },
    ]);
    assert.equal(argsMod.validateToolArguments('browser_batch', batchOk.calls[0].args, batchSchema).ok, true);
    const expanded = batchMod.expandBrowserBatchCalls([
      { id: 'jev_parent', type: 'function', function: { name: 'browser_batch', arguments: JSON.stringify(batchOk.calls[0].args) } },
    ], {
      allowedToolNames: new Set(['browser_batch', 'set_field']),
      toolSchemas: new Map([['set_field', setFieldSchema]]),
    });
    assert.equal(expanded.length, 2, `expandBrowserBatchCalls failed: ${JSON.stringify(expanded)}`);
    assert.equal(expanded[0].function.name, 'set_field');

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

    // Initial turn with uncached literalValues offers set_field and triggers _jevPrepareValues -> browser_batch
    const sessionFill = new fast.JevFastSession();
    sessionFill.observe(makeSnapshot(4));
    agent._jevSessions.set(tabId, sessionFill);
    let prepCalls = 0;
    agent._jevPrepareValues = async () => {
      prepCalls += 1;
      const prepared = [{ purpose: 'First Name', text: 'Ada' }, { purpose: 'Last Name', text: 'Lovelace' }];
      sessionFill.values = prepared;
      return prepared;
    };
    let judgeRound = 0;
    agent.evaluateSystemOne = async (_t, _j, req) => {
      judgeRound += 1;
      assert.ok(req.questions.action.criteria.set_field);
      if (judgeRound === 1) {
        return { model: 'jev-1.14.0', answers: { action: sure('set_field'), target: sure('ref_1') } };
      }
      return {
        model: 'jev-1.14.0',
        answers: { action: sure('browser_batch'), value_0: sure('ref_1'), value_1: sure('ref_2') },
      };
    };
    const turnFill = await agent._maybeJevFastTurn(tabId, 'Fill Ada Lovelace', [], 'act', allowed, {}, null);
    assert.equal(prepCalls, 1, 'initial set_field must trigger _jevPrepareValues');
    assert.equal(turnFill.toolCalls[0].function.name, 'browser_batch');
  });
}
