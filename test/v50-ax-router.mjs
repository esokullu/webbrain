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
  const jevControlBody = axSrc.slice(axSrc.indexOf('function jevControl(el)'), axSrc.indexOf('function collectJevControl(el)'));
  assert.ok(
    jevControlBody.indexOf('jevSensitiveControlSeen = true') >= 0
      && jevControlBody.indexOf('jevSensitiveControlSeen = true') < jevControlBody.indexOf('el.getRootNode() !== document'),
    'jevControl must check sensitive controls in shadow roots before rejecting non-document root nodes',
  );
  assert.match(axSrc, /card\.\?number/, 'jevTreeExcerpt filter must cover card number lines');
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
  const scrollSchema = toolsMod.getToolsForMode('act', { tier: 'full' }).find(t => t.function.name === 'scroll')?.function?.parameters;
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
    assert.equal(req100k.state.page.includes('[object Object]'), false, 'state.page must serialize page evidence as JSON');
    assert.match(req100k.state.page, /https:\/\/app\.example\/form/);
    assert.match(req100k.state.page, /Example Form Page/);
    assert.match(req100k.state.page, /scrollHeight/);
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

  test(`${build}: only bound HTTP paths leave in AX links and excerpts`, () => {
    const hrefs = ['../report?sig=private-one#fragment', '//cdn.example/file?sig=private-two',
      'https://reader:private-three@a.example/export#private-four', '?q=private-five', 'data:text/plain,private-six'];
    const snapshot = makeSnapshot(4, {
      pageUrl: 'https://app.example/section/form?sig=private-page',
      links: hrefs.map((href, i) => ({ ref: 'ref_' + i, text: 'Open', href })),
      textExcerpt: hrefs.map(href => 'link "Open" href="' + href + '"').join('\n')
        + '\nlink "Next" href="/next?sig=private-cut',
    });
    const { state } = router.buildV50AxDecisionRequest({ task: 'Open report', snapshot, capabilities: { maxTextBytes: 128000 } });
    assert.doesNotMatch(JSON.stringify(state), /private-|fragment|reader:/);
    const page = JSON.parse(state.page.split('\n').slice(1, -1).join('\n'));
    assert.deepEqual(page.links.map(l => l.href), [
      'https://app.example/report', 'https://cdn.example/file', 'https://a.example/export',
      'https://app.example/section/form', '',
    ]);
    assert.match(page.excerpt, /href="https:\/\/app\.example\/report"/);
    assert.match(page.excerpt, /href="https:\/\/app\.example\/next"/);
  });

  test(`${build}: AX questions and tool bindings are limited to the surviving controls`, () => {
    const snapshot = makeSnapshot(64);
    for (const [i, control] of snapshot.controls.entries()) {
      control.name = 'Form control ' + i;
      if (i % 2) continue;
      control.kinds = ['select'];
      control.options = Array.from({ length: 20 }, (_, j) => ({
        value: 'office-region-' + i + '-' + j, label: 'Regional operating office ' + j,
      }));
    }
    const request = router.buildV50AxDecisionRequest({ task: 'Change region', snapshot, capabilities: { maxTextBytes: 50000 } });
    assert.ok(request && request.controls.length < 64);
    const visible = new Set(request.controls.map(c => c.ref));
    const click = snapshot.controls.at(-1).ref;
    const option = snapshot.controls.at(-2).ref + '_0';
    assert.equal(Object.hasOwn(request.questions.target.criteria, click), false);
    assert.equal(Object.hasOwn(request.questions.select_option.criteria, option), false);
    assert.ok(Object.values(request.options).every(o => visible.has(o.ref)));
    for (const answers of [
      { action: sure('click_ax'), target: sure(click) },
      { action: sure('select_option'), select_option: sure(option) },
    ]) assert.equal(router.decideV50AxStep({ request, answers, snapshot }).kind, 'escalate');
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

  test(`${build}: CLOSED_SAFE_KEYS allows Enter and rejects non-safe keys; browser_batch enforces literal values`, async () => {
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

    const scrollTop = router.decideV50AxStep({
      request: req,
      answers: { action: sure('scroll'), scroll_dir: sure('top', 0.9) },
      snapshot: snap,
    });
    assert.deepEqual(scrollTop.calls[0], { name: 'scroll', args: { direction: 'top' } });
    assert.equal(argsMod.validateToolArguments('scroll', scrollTop.calls[0].args, scrollSchema).ok, true);

    const scrollBottom = router.decideV50AxStep({
      request: req,
      answers: { action: sure('scroll'), scroll_dir: sure('bottom', 0.9) },
      snapshot: snap,
    });
    assert.deepEqual(scrollBottom.calls[0], { name: 'scroll', args: { direction: 'bottom' } });
    assert.equal(argsMod.validateToolArguments('scroll', scrollBottom.calls[0].args, scrollSchema).ok, true);

    const scrollDown = router.decideV50AxStep({
      request: req,
      answers: { action: sure('scroll'), scroll_dir: sure('down', 0.9) },
      snapshot: snap,
    });
    assert.deepEqual(scrollDown.calls[0], { name: 'scroll', args: { direction: 'down', amount: 500 } });
    assert.equal(argsMod.validateToolArguments('scroll', scrollDown.calls[0].args, scrollSchema).ok, true);

    const axSource = await fs.readFile(path.join(ROOT, `src/${build}/src/content/accessibility-tree.js`), 'utf8');
    assert.match(axSource, /const rawHref = el\.getAttribute\('href'\);\s*const href = rawHref \? modelHref\(el, rawHref\) : '';/);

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
    const task = 'Compare https://a.example/x and https://b.example/y';
    const route = { researchIntent: 'multi_source_parallel' };
    const tools = new Set(['fetch_url']);
    assert.match(agent._v50PrepareResearchPlan(task, route, tools), /read-only fetch_url calls/);
    assert.equal(agent._v50PrepareResearchPlan(task, route, new Set()), '');
    assert.equal(agent._v50PrepareResearchPlan(task, route, tools, 'none'), '');
    assert.equal(agent._v50PrepareResearchPlan(task, route, tools, { type: 'function', function: { name: 'done' } }), '');
    assert.equal(agent._v50PrepareResearchPlan(task, { researchIntent: 'single_source' }, tools), '');
    assert.equal(agent._v50PrepareResearchPlan('Check https://a.example/x only', route, tools), '');
    assert.equal(agent._v50PrepareResearchPlan('Read https://a.example and https://a.example/#anchor', route, tools), '');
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

  test(`${build}: the lightning switch gates the decision-model backbone (runOptions.v50AxRouter)`, async () => {
    const buildAgent = () => {
      const agent = new Agent({ provider: { model: 'gpt-4o', chat: async () => ({ content: '' }) } });
      const tabId = 71;
      agent.currentRunId.set(tabId, 'run-backbone');
      agent.systemOneContext = () => ({ runId: 'run-backbone', costState: null, isCurrent: () => true });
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
      let judgeCalls = 0;
      agent.evaluateSystemOne = async () => {
        judgeCalls += 1;
        return { model: 'jev-1.14.0', answers: { action: sure('click_ax'), target: sure('ref_3') } };
      };
      return { agent, tabId, verdicts, judgeCalls: () => judgeCalls };
    };
    const allowed = new Set(['get_accessibility_tree', 'click_ax', 'set_field', 'browser_batch']);

    // Switch off: the whole fast decision turn is skipped, so the main model
    // keeps driving each step — the older, stable method, even with a decision
    // model on hand.
    const off = buildAgent();
    const offTurn = await off.agent._maybeJevFastTurn(off.tabId, 'Click Action 3', [], 'act', allowed, {}, null, { v50AxRouter: false });
    assert.equal(offTurn, null, 'an off switch skips the decision-model backbone');
    assert.equal(off.judgeCalls(), 0, 'no decision model is asked when the backbone is off');
    assert.deepEqual(off.verdicts, [], 'no verdicts are recorded when the backbone is off');

    // Switch on: the decision model answers the step through the V50 router.
    const on = buildAgent();
    const onTurn = await on.agent._maybeJevFastTurn(on.tabId, 'Click Action 3', [], 'act', allowed, {}, null, { v50AxRouter: true });
    assert.equal(onTurn.toolCalls[0].function.name, 'click_ax', 'an on switch runs the decision-model backbone');
    assert.equal(on.verdicts.at(-1).protocol, 'v50_ax');

    // Unset (workflows, cloud, scheduled): the provider default still applies.
    const dflt = buildAgent();
    const dfltTurn = await dflt.agent._maybeJevFastTurn(dflt.tabId, 'Click Action 3', [], 'act', allowed, {}, null);
    assert.equal(dfltTurn.toolCalls[0].function.name, 'click_ax', 'an unset flag keeps the Compass/long-context default');
  });

  test(`${build}: decideV50AxStep bounds browser_batch by prompt tier and _executeToolBatch propagates child Jev bindings`, async () => {
    const controls = Array.from({ length: 7 }, (_, i) => ({
      ref: `ref_${i + 1}`,
      role: 'textbox',
      name: `Field ${i + 1}`,
      kinds: ['fill'],
      disabled: false,
      form: 'form_1',
      value: '',
      checked: null,
      options: [],
      signature: `sig_${i + 1}`,
    }));
    const snap7 = makeSnapshot(7, { controls });
    const literals7 = controls.map((c, i) => ({ purpose: c.name, text: `Val${i + 1}` }));
    const req7 = router.buildV50AxDecisionRequest({
      task: 'Fill all seven fields Val1 Val2 Val3 Val4 Val5 Val6 Val7',
      snapshot: snap7,
      capabilities: { maxTextBytes: 100_000 },
      literalValues: literals7,
    });
    const answers7 = { action: sure('browser_batch') };
    for (let i = 0; i < 7; i++) answers7[`value_${i}`] = sure(`ref_${i + 1}`);

    const midDecision = router.decideV50AxStep({
      request: req7,
      answers: answers7,
      snapshot: snap7,
      literalValues: literals7,
      promptTier: 'mid',
    });
    assert.equal(midDecision.kind, 'tools');
    assert.equal(midDecision.calls.length, 2);
    assert.equal(midDecision.calls[0].name, 'browser_batch');
    assert.equal(midDecision.calls[0].args.actions.length, 6);
    assert.equal(midDecision.calls[0].bindings.length, 6);
    assert.equal(midDecision.calls[1].name, 'set_field');
    assert.equal(midDecision.calls[1].binding.ref, 'ref_7');
    const midValid = batchMod.validateBrowserBatch({
      id: 'parent_mid',
      type: 'function',
      function: { name: 'browser_batch', arguments: JSON.stringify(midDecision.calls[0].args) },
    }, {
      tier: 'mid',
      allowedToolNames: new Set(['browser_batch', 'set_field']),
      toolSchemas: new Map([['set_field', setFieldSchema]]),
    });
    assert.equal(midValid.ok, true, `mid-tier generated batch must pass validateBrowserBatch: ${JSON.stringify(midValid)}`);

    const compactDecision = router.decideV50AxStep({
      request: req7,
      answers: answers7,
      snapshot: snap7,
      literalValues: literals7,
      promptTier: 'compact',
    });
    assert.equal(compactDecision.kind, 'tools');
    assert.equal(compactDecision.calls.length, 7);
    assert.equal(compactDecision.calls.every(c => c.name === 'set_field'), true);

    // Execute a Jev-generated browser_batch through _executeToolBatch and verify per-child jevBinding propagation.
    const provider = { name: 'test', model: 'gpt-4o', promptTier: 'full', contextWindow: 128000, supportsVision: false };
    const agent = new Agent({ getActive: () => provider, getProvider: () => provider, getVisionProvider: async () => null });
    agent._persist = () => {};
    agent._persistNow = async () => ({ ok: true });
    agent._currentUrl = async () => snap7.pageUrl;
    agent._skipPermissionGate = true;
    agent._ensureGateSetting = async () => true;
    agent._refreshPageFeedbackForCall = async () => false;
    agent._chromeProtectedPageFailure = async () => null;
    agent._captchaMutationPreflight = async () => null;
    agent._adoptLiveSocialPublishWorkflow = async () => false;
    agent._workflowPreSubmitDispatchBlock = async () => null;
    agent._messageRecipientGuardBlock = async () => null;
    agent._detectLikelySubmitAction = async () => null;
    agent._isFormValidationCandidate = () => false;
    agent._preflightRichTextToolbarTarget = async () => ({ block: null });
    agent._socialPublicationPreSubmitBlock = async () => null;
    agent._auditRichTextToolbarTarget = async () => {};
    agent._shouldAutoScreenshot = () => false;
    agent._maybeDispatchAutoScreenshot = async () => {};
    agent._resolveVisionRoute = async () => ({ provider: null });
    agent._settleBrowserBatchNavigation = async () => ({ settled: true, navigationObserved: false });
    const session = new fast.JevFastSession();
    session.observe(snap7);
    const parentCall = {
      name: 'browser_batch',
      args: midDecision.calls[0].args,
      binding: midDecision.calls[0].binding,
      bindings: midDecision.calls[0].bindings,
    };
    const jevTurn = agent._jevResultForCall(88, session, parentCall);
    const parentId = jevTurn.toolCalls[0].id;
    const seenBindings = [];
    agent.executeTool = async (_tabId, name, args, _onUpdate, opts) => {
      seenBindings.push({ name, ref: args.ref_id, jevBinding: opts?.jevBinding });
      assert.equal(agent._jevPendingCalls.has(parentId), false, 'parent Jev pending entry must be cleared on expansion');
      return { success: true, verified: true, ref_id: args.ref_id };
    };
    const msgs = [{ role: 'user', content: 'Fill fields' }, { role: 'assistant', content: '', tool_calls: jevTurn.toolCalls }];
    agent.conversations.set(88, msgs);
    const actTools = toolsMod.getToolsForMode('act', { tier: 'full' });
    await agent._executeToolBatch(
      88, jevTurn.toolCalls, msgs, () => {}, provider, null,
      new Set(['browser_batch', 'set_field']), 1, {},
      new Map(actTools.map(t => [t.function.name, t.function.parameters])),
    );
    assert.equal(seenBindings.length, 6);
    for (let i = 0; i < 6; i++) {
      assert.equal(seenBindings[i].ref, `ref_${i + 1}`);
      assert.equal(seenBindings[i].jevBinding?.ref, `ref_${i + 1}`, `child ${i} must receive its own jevBinding`);
      assert.equal(seenBindings[i].jevBinding?.signature, `sig_${i + 1}`);
    }
    assert.equal(agent._jevPendingCalls.size, 0, 'all expanded child pending entries must be cleaned up');
  });

  test(`${build}: buildV50AxDecisionRequest keeps page-authored labels out of question criteria and redacts secrets`, () => {
    const snap = makeSnapshot(0, {
      controls: [
        {
          ref: 'ref_1',
          role: 'button',
          name: 'Use token sk-another-999',
          kinds: ['click'],
          disabled: false,
          form: 'form_1',
          value: '',
          checked: null,
          options: [],
          signature: 'sig_1',
        },
        {
          ref: 'ref_2',
          role: 'combobox',
          name: 'Preset',
          kinds: ['select'],
          disabled: false,
          form: 'form_1',
          value: '',
          checked: null,
          options: [{ value: 'secret_opt', label: 'API key: sk-private-123' }],
          signature: 'sig_2',
        },
      ],
      totalControlsSeen: 2,
      structure: 'struct_2',
      progress: 'prog_2',
    });
    const req = router.buildV50AxDecisionRequest({
      task: 'Pick a preset',
      snapshot: snap,
      capabilities: { maxTextBytes: 100_000 },
    });
    assert.ok(req);
    const serializedQuestions = JSON.stringify(req.questions);
    assert.equal(serializedQuestions.includes('sk-private-123'), false);
    assert.equal(serializedQuestions.includes('sk-another-999'), false);
    assert.equal(serializedQuestions.includes('API key:'), false);
    assert.equal(serializedQuestions.includes('Use token'), false);
    assert.equal(req.questions.target.criteria.ref_1, 'Observed click target ref_1 in state.controls.');
    assert.equal(req.questions.select_option.criteria.ref_2_0, 'Observed select option ref_2_0 on ref_2 in state.options.');
    assert.equal(String(req.state.options).includes('sk-private-123'), false);
    assert.equal(String(req.state.controls).includes('sk-another-999'), false);
  });
}
