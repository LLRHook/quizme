import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildLargeArticleDocument,
  buildShortDocument,
  createChromeMock,
  createMockQuizPayload,
} from './helpers/mocks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BG_URL = pathToFileURL(path.join(REPO_ROOT, 'background/background.js')).href;

async function loadFreshBackground({ docFactory, fetchImpl, initialStorage = {} }) {
  const mock = createChromeMock({ docFactory, initialStorage });
  globalThis.chrome = mock.chrome;
  globalThis.fetch = fetchImpl;
  await import(`${BG_URL}?case=${Date.now()}-${Math.random()}`);
  return mock;
}

test('single generation makes 1 LLM call, keeps page text out of storage, and deduplicates concurrent requests', async () => {
  const llmCalls = [];
  let quizCallSeq = 0;

  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 90 }),
    fetchImpl: async (url, opts = {}) => {
      llmCalls.push({ url: String(url), body: opts.body || '' });
      await new Promise(r => setTimeout(r, 25));
      quizCallSeq++;
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: JSON.stringify(createMockQuizPayload(`run-${quizCallSeq}`)) };
        },
      };
    },
  });

  // Fire 3 concurrent generateQuiz requests (simulating double/triple click)
  const [r1, r2, r3] = await Promise.all([
    mock.sendMessageAsync({ action: 'generateQuiz' }),
    mock.sendMessageAsync({ action: 'generateQuiz' }),
    mock.sendMessageAsync({ action: 'generateQuiz' }),
  ]);

  assert.equal(r1.success, true);
  assert.equal(r2.success, true);
  assert.equal(r2.data.deduplicated, true);
  assert.equal(r3.success, true);
  assert.equal(r3.data.deduplicated, true);

  await new Promise(r => setTimeout(r, 80));

  assert.equal(mock.stats.executeScriptCalls, 1, 'must extract DOM only once for concurrent requests');
  assert.equal(llmCalls.length, 1, 'must make only 1 LLM call (no concurrent duplicate, no eager explanation call)');
  assert.equal(mock.stats.notificationsCreated.length, 1, 'must fire only 1 notification');
  assert.equal(mock.storage.quizState, 'ready');
  assert.equal(mock.storage.quizSourceText, null, 'must never persist raw page text in chrome.storage.local');

  // Verify cache does not store raw page text
  const serializedCache = JSON.stringify(mock.storage.quizCache || []);
  assert.equal(serializedCache.includes('Consensus Architecture Overview'), false);
});

test('unchanged repeat hits local cache (0 LLM calls), forceRefresh and setting changes regenerate', async () => {
  let topic = 'Consensus';
  let llmCalls = 0;

  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 30, topic }),
    fetchImpl: async () => {
      llmCalls++;
      await new Promise(r => setTimeout(r, 15));
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: JSON.stringify(createMockQuizPayload(`v${llmCalls}`)) };
        },
      };
    },
  });

  // 1st explicit generation -> cache miss (1 LLM call)
  const first = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(first.success, true);
  assert.equal(first.data.state, 'generating');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(llmCalls, 1);
  assert.equal(mock.storage.quizState, 'ready');

  // Clear quiz and click Quiz Me! again on unchanged page -> cache hit (0 LLM calls)
  await mock.sendMessageAsync({ action: 'clearQuiz' });
  const repeat = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(repeat.success, true);
  assert.equal(repeat.data.state, 'ready');
  assert.equal(repeat.data.cached, true);
  assert.equal(llmCalls, 1, 'unchanged page repeat must reuse local cache');

  // Explicit New Quiz (forceRefresh: true) -> bypasses cache (1 new LLM call)
  const forced = await mock.sendMessageAsync({ action: 'generateQuiz', forceRefresh: true });
  assert.equal(forced.success, true);
  assert.equal(forced.data.state, 'generating');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(llmCalls, 2);

  // Changing difficulty invalidates cache -> fresh LLM call
  await mock.chrome.storage.local.set({ difficulty: 'hard' });
  const diffChanged = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(diffChanged.success, true);
  assert.equal(diffChanged.data.state, 'generating');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(llmCalls, 3);

  // Changing page content invalidates cache -> fresh LLM call
  topic = 'Compilers';
  const contentChanged = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(contentChanged.success, true);
  assert.equal(contentChanged.data.state, 'generating');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(llmCalls, 4);
});

test('clearQuiz during in-flight generation aborts fetch and suppresses stale writes and notifications', async () => {
  let fetchAborted = false;
  let resolveFetch;
  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 20 }),
    fetchImpl: (_url, opts = {}) => new Promise((resolve, reject) => {
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => {
          fetchAborted = true;
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }
      resolveFetch = () => resolve({
        ok: true,
        status: 200,
        async json() {
          return { response: JSON.stringify(createMockQuizPayload('stale')) };
        },
      });
    }),
  });

  const resp = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(resp.success, true);
  assert.equal(resp.data.state, 'generating');

  // User clears quiz before LLM responds
  await mock.sendMessageAsync({ action: 'clearQuiz' });
  assert.equal(mock.storage.quizState, 'idle');
  assert.equal(fetchAborted, true, 'clearQuiz must abort in-flight generateQuiz fetch');

  // Even if something tried to resolve later, session stays idle
  if (resolveFetch) resolveFetch();
  await new Promise(r => setTimeout(r, 30));

  assert.equal(mock.storage.quizState, 'idle', 'stale generation must not overwrite cleared session');
  assert.equal(mock.storage.quizData, null);
  assert.equal(mock.stats.notificationsCreated.length, 0, 'stale generation must not fire notification');
});

test('clearQuiz while awaiting getSettings stops generation and discards stale writes', async () => {
  let llmCalls = 0;
  let releaseSettingsGet;
  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 20 }),
    fetchImpl: async () => {
      llmCalls++;
      throw new Error('LLM must not be called after clearQuiz during getSettings');
    },
  });

  const origGet = mock.chrome.storage.local.get.bind(mock.chrome.storage.local);
  let interceptedSettings = false;
  mock.chrome.storage.local.get = async (keys) => {
    if (!interceptedSettings && keys && typeof keys === 'object' && !Array.isArray(keys) && 'ollamaBaseUrl' in keys) {
      interceptedSettings = true;
      await new Promise((resolve) => { releaseSettingsGet = resolve; });
    }
    return origGet(keys);
  };

  const genPromise = mock.sendMessageAsync({ action: 'generateQuiz' });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(interceptedSettings, true);

  await mock.sendMessageAsync({ action: 'clearQuiz' });
  releaseSettingsGet();
  const genResp = await genPromise;
  await new Promise(r => setTimeout(r, 25));

  assert.equal(genResp.success, false);
  assert.equal(genResp.cancelled, true);
  assert.equal(llmCalls, 0);
  assert.equal(mock.storage.quizState, 'idle');
  assert.equal(mock.storage.quizData, null);
  assert.equal(mock.stats.notificationsCreated.length, 0);
});

test('clearQuiz while awaiting readCachedQuiz stops generation and discards stale writes', async () => {
  let llmCalls = 0;
  let releaseCacheRead;
  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 20 }),
    fetchImpl: async () => {
      llmCalls++;
      throw new Error('LLM must not be called after clearQuiz during readCachedQuiz');
    },
  });

  const origGet = mock.chrome.storage.local.get.bind(mock.chrome.storage.local);
  let interceptedCacheRead = false;
  mock.chrome.storage.local.get = async (keys) => {
    if (!interceptedCacheRead && keys && typeof keys === 'object' && !Array.isArray(keys) && 'quizCache' in keys) {
      interceptedCacheRead = true;
      await new Promise((resolve) => { releaseCacheRead = resolve; });
    }
    return origGet(keys);
  };

  const genPromise = mock.sendMessageAsync({ action: 'generateQuiz' });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(interceptedCacheRead, true);

  await mock.sendMessageAsync({ action: 'clearQuiz' });
  releaseCacheRead();
  const genResp = await genPromise;
  await new Promise(r => setTimeout(r, 25));

  assert.equal(genResp.success, false);
  assert.equal(genResp.cancelled, true);
  assert.equal(llmCalls, 0);
  assert.equal(mock.storage.quizState, 'idle');
  assert.equal(mock.storage.quizData, null);
  assert.equal(mock.stats.notificationsCreated.length, 0);
});

test('clearQuiz while awaiting writeCachedQuiz discards stale cache and session writes', async () => {
  let releaseCacheWrite;
  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 20 }),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { response: JSON.stringify(createMockQuizPayload('stale-write')) };
      },
    }),
  });

  const origGet = mock.chrome.storage.local.get.bind(mock.chrome.storage.local);
  let cacheGetCount = 0;
  mock.chrome.storage.local.get = async (keys) => {
    if (keys && typeof keys === 'object' && !Array.isArray(keys) && 'quizCache' in keys) {
      cacheGetCount++;
      // 1st quizCache get is readCachedQuiz; 2nd is writeCachedQuiz
      if (cacheGetCount === 2) {
        await new Promise((resolve) => { releaseCacheWrite = resolve; });
      }
    }
    return origGet(keys);
  };

  const genResp = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(genResp.success, true);
  assert.equal(genResp.data.state, 'generating');
  await new Promise(r => setTimeout(r, 25));
  assert.equal(cacheGetCount, 2, 'must have reached writeCachedQuiz');

  await mock.sendMessageAsync({ action: 'clearQuiz' });
  releaseCacheWrite();
  await new Promise(r => setTimeout(r, 25));

  assert.equal(mock.storage.quizState, 'idle');
  assert.equal(mock.storage.quizData, null);
  assert.deepEqual(mock.storage.quizCache || [], [], 'stale writeCachedQuiz must not write into quizCache');
  assert.equal(mock.stats.notificationsCreated.length, 0);
});

test('changed Ollama endpoint invalidates prior cache without persisting endpoint credentials', async () => {
  let llmCalls = 0;
  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    initialStorage: {
      provider: 'ollama',
      ollamaBaseUrl: 'http://localhost:11434',
      ollamaModel: 'llama3',
    },
    fetchImpl: async () => {
      llmCalls++;
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: JSON.stringify(createMockQuizPayload(`ep-${llmCalls}`)) };
        },
      };
    },
  });

  // 1st generation on localhost:11434
  await mock.sendMessageAsync({ action: 'generateQuiz' });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(llmCalls, 1);

  // Switch Ollama endpoint to another port with embedded credentials -> must miss cache
  await mock.sendMessageAsync({ action: 'clearQuiz' });
  await mock.chrome.storage.local.set({
    ollamaBaseUrl: 'http://alice:supersecret-token@localhost:11435/',
  });

  const second = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(second.success, true);
  assert.equal(second.data.state, 'generating', 'changed Ollama endpoint must invalidate prior cache');
  await new Promise(r => setTimeout(r, 40));
  assert.equal(llmCalls, 2);

  // Verify credentials are NEVER persisted anywhere in quizCache
  const serializedCache = JSON.stringify(mock.storage.quizCache || []);
  assert.equal(serializedCache.includes('alice'), false);
  assert.equal(serializedCache.includes('supersecret-token'), false);
  assert.equal(serializedCache.includes('11435'), false, 'endpoint should be hashed, not stored raw');

  // Repeating with equivalent endpoint (trailing slash difference) hits cache
  await mock.sendMessageAsync({ action: 'clearQuiz' });
  await mock.chrome.storage.local.set({
    ollamaBaseUrl: 'http://localhost:11435',
  });
  const third = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(third.success, true);
  assert.equal(third.data.state, 'ready');
  assert.equal(third.data.cached, true);
  assert.equal(llmCalls, 2);
});

test('short page rejects locally without any LLM call', async () => {
  let llmCalls = 0;
  const mock = await loadFreshBackground({
    docFactory: () => buildShortDocument(),
    fetchImpl: async () => {
      llmCalls++;
      throw new Error('must not be called');
    },
  });

  const resp = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(resp.success, false);
  assert.match(resp.error, /Not enough readable content/);
  assert.equal(llmCalls, 0);
  const session = await mock.sendMessageAsync({ action: 'getQuizSession' });
  assert.equal(session.data.quizSourceText, null);
});

test('explicit opt-in generateExplanations works on demand and respects clearQuiz', async () => {
  let fetchCalls = 0;
  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    fetchImpl: async (_url, opts = {}) => {
      fetchCalls++;
      const body = opts.body || '';
      const isExpl = body.includes('QUESTIONS:');
      const payload = isExpl
        ? { explanations: ['Detailed 1', 'Detailed 2', 'Detailed 3'] }
        : createMockQuizPayload('expl');
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: JSON.stringify(payload) };
        },
      };
    },
  });

  await mock.sendMessageAsync({ action: 'generateQuiz' });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(fetchCalls, 1, 'generateQuiz alone must not trigger explanations automatically');
  assert.equal(mock.storage.quizExplanations, null);

  const explResp = await mock.sendMessageAsync({ action: 'generateExplanations' });
  assert.equal(explResp.success, true);
  assert.deepEqual(explResp.data.explanations, ['Detailed 1', 'Detailed 2', 'Detailed 3']);
  assert.equal(fetchCalls, 2);

  // Calling again returns already-stored explanations without another LLM call
  const explCached = await mock.sendMessageAsync({ action: 'generateExplanations' });
  assert.equal(explCached.success, true);
  assert.equal(explCached.data.cached, true);
  assert.equal(fetchCalls, 2);

  // After clearQuiz, explanations request fails cleanly with no LLM call
  await mock.sendMessageAsync({ action: 'clearQuiz' });
  const explAfterClear = await mock.sendMessageAsync({ action: 'generateExplanations' });
  assert.equal(explAfterClear.success, false);
  assert.equal(fetchCalls, 2);
});

test('popup stays local on open, uses storage.onChanged without polling, prevents double clicks, and blocks XSS', async () => {
  const popupCode = fs.readFileSync(path.join(REPO_ROOT, 'popup/popup.js'), 'utf8');
  const mock = createChromeMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 20 }),
    initialStorage: {
      provider: 'ollama',
      ollamaModel: 'llama3',
      quizState: 'idle',
    },
  });

  const sentMessages = [];
  const origSend = mock.chrome.runtime.sendMessage;
  let pendingGenerateReply = null;
  mock.chrome.runtime.sendMessage = (msg, cb) => {
    sentMessages.push(msg);
    if (msg.action === 'generateQuiz') {
      pendingGenerateReply = async () => {
        await mock.chrome.storage.local.set({ quizState: 'generating' });
        if (cb) cb({ success: true, data: { state: 'generating' } });
      };
      return;
    }
    return origSend(msg, cb);
  };

  let intervalsCreated = 0;
  let domLoadedCb = null;
  const elements = new Map();

  function makeEl(id = '', tag = 'div') {
    const listeners = {};
    const el = {
      id,
      tagName: tag.toUpperCase(),
      textContent: '',
      _innerHTML: '',
      get innerHTML() { return this._innerHTML; },
      set innerHTML(val) { this._innerHTML = val; },
      disabled: false,
      style: {},
      className: '',
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c); else this._set.add(c);
          } else if (force) this._set.add(c); else this._set.delete(c);
        },
        contains(c) { return this._set.has(c); },
      },
      children: [],
      appendChild(c) { this.children.push(c); return c; },
      addEventListener(ev, fn) { listeners[ev] = fn; },
      click() { if (listeners.click) listeners.click(); },
    };
    return el;
  }

  function getEl(id) {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  }

  const sandbox = {
    chrome: mock.chrome,
    window: { close() {}, addEventListener() {} },
    setInterval() { intervalsCreated++; return 1; },
    clearInterval() {},
    setTimeout,
    clearTimeout,
    document: {
      addEventListener(ev, cb) { if (ev === 'DOMContentLoaded') domLoadedCb = cb; },
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: (tag) => makeEl(`el-${Math.random()}`, tag),
    },
  };

  vm.runInNewContext(popupCode, sandbox);
  await domLoadedCb();

  // Privacy invariant: opening popup performs 0 extractions and 0 messages
  assert.equal(mock.stats.executeScriptCalls, 0);
  assert.equal(sentMessages.length, 0);

  // Rapid double-click on Quiz Me! sends only 1 generateQuiz message
  getEl('quiz-me-btn').click();
  getEl('quiz-me-btn').click();
  assert.equal(sentMessages.filter(m => m.action === 'generateQuiz').length, 1);

  // Background accepts generating state
  await pendingGenerateReply();
  await new Promise(r => setTimeout(r, 10));
  assert.equal(intervalsCreated, 0, 'must use chrome.storage.onChanged instead of setInterval polling');

  // Background delivers quiz containing hostile XSS payloads
  const xssQuiz = {
    questions: [
      {
        question: '<img src=x onerror=alert(1)>Question?',
        options: ['<b>Option A</b>', 'Option B', 'Option C', 'Option D'],
        correctIndex: 0,
        explanation: '<script>evil()</script>Safe explanation',
      },
    ],
  };
  await mock.chrome.storage.local.set({ quizState: 'ready', quizData: xssQuiz });
  await new Promise(r => setTimeout(r, 10));

  // Verify rendered via textContent (innerHTML stays empty on created option elements)
  const optionContainer = getEl('options-container');
  assert.equal(optionContainer.children.length, 4);
  assert.equal(optionContainer.children[0].innerHTML, '');
  assert.equal(optionContainer.children[0].children[1].textContent, '<b>Option A</b>');

  // Verify New Quiz button sends forceRefresh: true
  getEl('new-quiz-btn').click();
  const lastGen = sentMessages.filter(m => m.action === 'generateQuiz').at(-1);
  assert.equal(lastGen.forceRefresh, true);
});

test('end-to-end popup <-> background flow serves cached quiz immediately on repeat without extra LLM call', async () => {
  const popupCode = fs.readFileSync(path.join(REPO_ROOT, 'popup/popup.js'), 'utf8');
  let llmCalls = 0;

  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 30 }),
    initialStorage: {
      provider: 'ollama',
      ollamaModel: 'llama3',
      quizState: 'idle',
    },
    fetchImpl: async () => {
      llmCalls++;
      await new Promise(r => setTimeout(r, 15));
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: JSON.stringify(createMockQuizPayload(`e2e-${llmCalls}`)) };
        },
      };
    },
  });

  function mountPopup() {
    let domLoadedCb = null;
    const elements = new Map();
    function makeEl(id = '', tag = 'div') {
      const listeners = {};
      return {
        id,
        tagName: tag.toUpperCase(),
        textContent: '',
        innerHTML: '',
        disabled: false,
        style: {},
        className: '',
        classList: {
          _set: new Set(),
          add(c) { this._set.add(c); },
          remove(c) { this._set.delete(c); },
          toggle(c, force) {
            if (force === undefined) {
              if (this._set.has(c)) this._set.delete(c); else this._set.add(c);
            } else if (force) this._set.add(c); else this._set.delete(c);
          },
          contains(c) { return this._set.has(c); },
        },
        children: [],
        appendChild(c) { this.children.push(c); return c; },
        addEventListener(ev, fn) { listeners[ev] = fn; },
        click() { if (listeners.click) listeners.click(); },
      };
    }
    const getEl = (id) => {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id);
    };
    vm.runInNewContext(popupCode, {
      chrome: mock.chrome,
      window: { close() {}, addEventListener() {} },
      setInterval() { throw new Error('polling must not be used when storage.onChanged exists'); },
      clearInterval() {},
      setTimeout,
      clearTimeout,
      document: {
        addEventListener(ev, cb) { if (ev === 'DOMContentLoaded') domLoadedCb = cb; },
        getElementById: getEl,
        querySelectorAll: () => [],
        createElement: (tag) => makeEl(`el-${Math.random()}`, tag),
      },
    });
    return { ready: () => domLoadedCb(), getEl };
  }

  // First popup session: generate quiz
  const p1 = mountPopup();
  await p1.ready();
  assert.equal(llmCalls, 0);
  p1.getEl('quiz-me-btn').click();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(llmCalls, 1);
  assert.ok(p1.getEl('question-text').textContent.includes('[e2e-1]'));

  // Close quiz (clears session)
  p1.getEl('close-btn').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(mock.storage.quizState, 'idle');

  // Reopen popup and click Quiz Me! again on same page -> instant local cache hit (0 LLM calls)
  const p2 = mountPopup();
  await p2.ready();
  p2.getEl('quiz-me-btn').click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(llmCalls, 1, 'repeat click on unchanged page must not trigger another LLM call');
  assert.ok(p2.getEl('question-text').textContent.includes('[e2e-1]'));
});

test('options page fetches Ollama models once using stored URL and drops stale responses', async () => {
  const optionsCode = fs.readFileSync(path.join(REPO_ROOT, 'options/options.js'), 'utf8');
  const mock = createChromeMock({
    initialStorage: {
      provider: 'ollama',
      ollamaBaseUrl: 'http://localhost:11435',
      ollamaModel: 'mistral',
    },
  });

  const fetchedUrls = [];
  const fetchMock = async (url) => {
    fetchedUrls.push(String(url));
    return {
      ok: true,
      status: 200,
      async json() {
        return { models: [{ name: 'llama3' }, { name: 'mistral' }] };
      },
    };
  };

  function makeDummy(id = '', extra = {}) {
    return {
      id,
      value: extra.value ?? '',
      textContent: '',
      innerHTML: '',
      disabled: false,
      checked: false,
      selectedIndex: 0,
      dataset: extra.dataset || {},
      className: '',
      classList: { add() {}, remove() {}, toggle() {} },
      children: [],
      appendChild(c) { this.children.push(c); },
      addEventListener() {},
      querySelector() { return makeDummy(); },
    };
  }

  const byId = new Map([
    ['ollama-settings', makeDummy('ollama-settings')],
    ['openai-settings', makeDummy('openai-settings')],
    ['anthropic-settings', makeDummy('anthropic-settings')],
    ['ollama-url', makeDummy('ollama-url', { value: 'http://localhost:11434' })],
    ['ollama-model', makeDummy('ollama-model')],
    ['ollama-model-status', makeDummy('ollama-model-status')],
    ['openai-key', makeDummy('openai-key')],
    ['openai-model', makeDummy('openai-model', { value: 'gpt-4o-mini' })],
    ['anthropic-key', makeDummy('anthropic-key')],
    ['anthropic-model', makeDummy('anthropic-model', { value: 'claude-sonnet-4-5-20250929' })],
    ['max-questions', makeDummy('max-questions', { value: '5' })],
    ['max-questions-value', makeDummy('max-questions-value')],
    ['save-btn', makeDummy('save-btn')],
    ['status-message', makeDummy('status-message')],
    ['test-result', makeDummy('test-result')],
    ['test-ollama', makeDummy('test-ollama')],
    ['test-openai', makeDummy('test-openai')],
    ['test-anthropic', makeDummy('test-anthropic')],
  ]);
  const tabs = [
    makeDummy('tab-ollama', { dataset: { provider: 'ollama' } }),
    makeDummy('tab-openai', { dataset: { provider: 'openai' } }),
    makeDummy('tab-anthropic', { dataset: { provider: 'anthropic' } }),
  ];

  vm.runInNewContext(optionsCode, {
    chrome: mock.chrome,
    fetch: fetchMock,
    setTimeout,
    clearTimeout,
    parseInt,
    document: {
      getElementById: (id) => byId.get(id) || makeDummy(id),
      querySelectorAll: (sel) => (sel === '.provider-tab' ? tabs : []),
      querySelector: () => makeDummy('radio'),
      createElement: (tag) => makeDummy(tag),
    },
  });

  await new Promise(r => setTimeout(r, 30));

  assert.deepEqual(fetchedUrls, ['http://localhost:11435/api/tags']);
  assert.equal(byId.get('ollama-model').value, 'mistral');
  assert.equal(mock.stats.executeScriptCalls, 0);
});

test('the worker is kept awake while a slow model writes, and only then', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let release;
  const mock = await loadFreshBackground({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 90 }),
    fetchImpl: () => new Promise(resolve => { release = resolve; }),
  });
  const calls = () => mock.stats.keepAwakeCalls || 0;
  const settle = () => new Promise(resolve => setTimeout(resolve, 20));

  await mock.sendMessageAsync({ action: 'generateQuiz' });
  await settle();
  t.mock.timers.tick(60 * 1000);
  assert.equal(calls(), 3);

  release({ ok: true, json: async () => ({ response: JSON.stringify(createMockQuizPayload('slow')) }) });
  await settle();
  assert.equal(mock.storage.quizState, 'ready');
  t.mock.timers.tick(60 * 1000);
  assert.equal(calls(), 3);
});
