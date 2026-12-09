import { answerQuestion, captureVisibleText, PAGE_LIMIT, PROVIDERS } from './ask.js';

const api = globalThis.browser ?? globalThis.chrome;
const $ = id => document.getElementById(id);
const provider = $('provider');
const model = $('model');
const key = $('key');
const page = $('page');
const status = $('status');
const result = $('result');
const modelIds = {};
let selected = provider.value;
let controller;

function refresh() {
  const config = PROVIDERS[provider.value];
  $('cloud-key').hidden = !config.cloud;
  key.required = Boolean(config.cloud);
  model.placeholder = config.example;
  $('privacy').textContent = config.cloud
    ? 'Your question and any included page text are sent to OpenRouter and its selected model provider.'
    : 'Your question and any included page text go to the model server on this Mac.';
}

provider.addEventListener('change', () => {
  modelIds[selected] = model.value;
  selected = provider.value;
  model.value = modelIds[selected] || '';
  refresh();
});
refresh();
api.storage.local.get(['provider', 'modelIds']).then(saved => {
  if (!model.value && provider.value === selected && Object.hasOwn(PROVIDERS, saved?.provider ?? '')) {
    for (const id of Object.keys(PROVIDERS)) {
      if (typeof saved.modelIds?.[id] === 'string') modelIds[id] = saved.modelIds[id];
    }
    provider.value = selected = saved.provider;
    model.value = modelIds[selected] || '';
    refresh();
  }
}).catch(() => {});

$('stop').addEventListener('click', () => controller?.abort());
$('ask').addEventListener('submit', async event => {
  event.preventDefault();
  if (controller) return;
  const providerId = provider.value;
  const modelId = model.value.trim();
  const question = $('question').value.trim();
  const apiKey = key.value.trim();
  const includePage = page.checked;
  if (!question || !modelId || (PROVIDERS[providerId].cloud && !apiKey)) return;

  controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller?.abort('timeout'), 90000);
  $('submit').disabled = true;
  $('stop').disabled = false;
  status.textContent = 'Preparing your question…';
  result.hidden = true;
  result.textContent = '';
  let promptSent = false;
  try {
    // Start the permission request in the user gesture, before awaiting anything.
    const origin = PROVIDERS[providerId].origin;
    const permission = api.permissions?.request ? api.permissions.request({ origins: [origin] }) : true;
    const tabs = includePage ? api.tabs.query({ active: true, currentWindow: true }) : [];
    const [allowed, [tab]] = await Promise.all([permission, tabs]);
    if (!allowed) throw new Error('Allow access to the selected model server in Safari to continue.');
    signal.throwIfAborted();
    modelIds[providerId] = modelId;
    void api.storage.local.set({ provider: providerId, modelIds }).catch(() => {});

    let pageText;
    if (includePage) {
      if (tab?.id == null || !/^https?:\/\//i.test(tab.url ?? '')) {
        throw new Error('Open a regular web page and allow WebBrain to read this tab, or ask without page text.');
      }
      let captured;
      try {
        [captured] = await api.scripting.executeScript({
          target: { tabId: tab.id }, func: captureVisibleText, args: [tab.url, PAGE_LIMIT],
        });
      } catch {
        throw new Error('Safari did not allow WebBrain to read this page. Check the extension’s website access.');
      }
      pageText = captured?.result;
      if (!pageText) throw new Error('No page text was captured. Reopen WebBrain on this page or ask without page text.');
    }
    signal.throwIfAborted();
    status.textContent = 'Waiting for the model…';
    promptSent = true;
    const answer = await answerQuestion({ provider: providerId, model: modelId, key: apiKey, question, pageText, signal });
    signal.throwIfAborted();
    result.textContent = answer;
    result.hidden = false;
    status.textContent = '';
  } catch (error) {
    status.textContent = signal.aborted ? (signal.reason === 'timeout' ? 'The model took too long to answer.' : 'Stopped.')
      : promptSent && error instanceof TypeError
        ? 'Could not reach the model server. Check that it is running and Safari has allowed access.'
        : error.message || 'The request failed.';
  } finally {
    clearTimeout(timer);
    controller = null;
    $('submit').disabled = false;
    $('stop').disabled = true;
  }
});
