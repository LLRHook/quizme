import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  buildLargeArticleDocument,
  createChromeMock,
  createMockQuizPayload,
} from './helpers/mocks.mjs';
import { loadHtmlDocument } from './helpers/html-dom.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const BG_URL = pathToFileURL(path.join(REPO_ROOT, 'background/background.js')).href;
const POPUP_HTML = path.join(REPO_ROOT, 'popup/popup.html');
const POPUP_JS = fs.readFileSync(path.join(REPO_ROOT, 'popup/popup.js'), 'utf8');
const OPTIONS_HTML = path.join(REPO_ROOT, 'options/options.html');
const OPTIONS_JS = fs.readFileSync(path.join(REPO_ROOT, 'options/options.js'), 'utf8');

async function loadBackgroundWithMock({ docFactory, fetchImpl, initialStorage = {} }) {
  const mock = createChromeMock({ docFactory, initialStorage });
  globalThis.chrome = mock.chrome;
  globalThis.fetch = fetchImpl;
  await import(`${BG_URL}?ui=${Date.now()}-${Math.random()}`);
  return mock;
}

function mountRealPopup(chrome, extraGlobals = {}) {
  const { document, window } = loadHtmlDocument(POPUP_HTML);
  const createdBlobs = [];
  const revokedUrls = [];
  let urlCounter = 0;

  const mockURL = {
    createObjectURL(blob) {
      const url = `blob:mock-quizme/${++urlCounter}`;
      createdBlobs.push({ url, blob });
      return url;
    },
    revokeObjectURL(url) {
      revokedUrls.push(url);
    },
  };

  vm.runInNewContext(POPUP_JS, {
    chrome,
    document,
    window,
    Blob,
    URL: mockURL,
    setInterval() {
      throw new Error('popup must use chrome.storage.onChanged instead of polling');
    },
    clearInterval() {},
    setTimeout,
    clearTimeout,
    ...extraGlobals,
  });
  return { document, window, createdBlobs, revokedUrls };
}

function mountRealOptions(chrome, fetchImpl) {
  const { document, window } = loadHtmlDocument(OPTIONS_HTML);
  vm.runInNewContext(OPTIONS_JS, {
    chrome,
    document,
    window,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    parseInt,
  });
  return { document, window };
}

async function completeQuizInPopup(document) {
  const totalQuestions = 3;
  for (let i = 0; i < totalQuestions; i++) {
    const firstOption = document.querySelector('.option-card');
    assert.ok(firstOption, `expected option card on question ${i + 1}`);
    firstOption.click();
    document.getElementById('next-btn').click();
  }
  await new Promise(r => setTimeout(r, 20));
}

test('real popup.html results action requests detailed explanations with progress and updates DOM', async () => {
  const fetchCalls = [];
  let resolveExplFetch;

  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    initialStorage: {
      provider: 'ollama',
      ollamaModel: 'llama3',
      quizState: 'idle',
    },
    fetchImpl: (url, opts = {}) => {
      const body = String(opts.body || '');
      fetchCalls.push({ url: String(url), body });
      const isExplanation = body.includes('QUESTIONS:');
      if (!isExplanation) {
        return Promise.resolve({
          ok: true,
          status: 200,
          async json() {
            return { response: JSON.stringify(createMockQuizPayload('dom-ok')) };
          },
        });
      }
      return new Promise((resolve) => {
        resolveExplFetch = () => resolve({
          ok: true,
          status: 200,
          async json() {
            return {
              response: JSON.stringify({
                explanations: [
                  'Deep explanation 1 with full quorum protocol context.',
                  'Deep explanation 2 covering log compaction invariants.',
                  'Deep explanation 3 detailing write-ahead durability.',
                ],
              }),
            };
          },
        });
      });
    },
  });

  const { document } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();

  // Verify accessible controls exist in the real popup.html DOM
  const detailedBtn = document.getElementById('detailed-explanations-btn');
  const cancelBtn = document.getElementById('cancel-explanations-btn');
  const statusEl = document.getElementById('explanations-status');
  assert.ok(detailedBtn);
  assert.ok(cancelBtn);
  assert.ok(statusEl);
  assert.equal(detailedBtn.getAttribute('type'), 'button');
  assert.equal(detailedBtn.getAttribute('aria-describedby'), 'explanations-status');
  assert.equal(statusEl.getAttribute('aria-live'), 'polite');

  // Generate quiz and finish all questions to reach Results view
  document.getElementById('quiz-me-btn').click();
  await new Promise(r => setTimeout(r, 40));
  assert.equal(fetchCalls.length, 1, 'initial quiz generation must make only 1 LLM call');

  await completeQuizInPopup(document);

  // Brief explanations are displayed initially
  const briefEls = document.querySelectorAll('.result-explanation');
  assert.equal(briefEls.length, 3);
  assert.ok(briefEls[0].textContent.includes('Quorum log ordering enforces'));
  assert.equal(detailedBtn.disabled, false);
  assert.equal(detailedBtn.getAttribute('aria-busy'), 'false');
  assert.equal(cancelBtn.classList.contains('hidden'), true);

  // Click Detailed Explanations -> loading state while keeping brief explanations visible
  detailedBtn.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(detailedBtn.disabled, true);
  assert.equal(detailedBtn.getAttribute('aria-busy'), 'true');
  assert.equal(document.getElementById('retry-missed-btn').disabled, true);
  assert.equal(cancelBtn.classList.contains('hidden'), false);
  assert.equal(statusEl.classList.contains('hidden'), false);
  assert.match(statusEl.textContent, /Generating detailed explanations/);
  assert.ok(document.querySelectorAll('.result-explanation')[0].textContent.includes('Quorum log ordering enforces'));

  // Resolve detailed explanations
  resolveExplFetch();
  await new Promise(r => setTimeout(r, 30));

  assert.equal(fetchCalls.length, 2);
  const updatedEls = document.querySelectorAll('.result-explanation');
  assert.equal(updatedEls[0].textContent, 'Deep explanation 1 with full quorum protocol context.');
  assert.equal(updatedEls[1].textContent, 'Deep explanation 2 covering log compaction invariants.');
  assert.equal(updatedEls[2].textContent, 'Deep explanation 3 detailing write-ahead durability.');
  assert.equal(detailedBtn.disabled, true);
  assert.equal(detailedBtn.getAttribute('aria-busy'), 'false');
  assert.equal(detailedBtn.textContent, 'Detailed Explanations Loaded');
  assert.equal(document.getElementById('retry-missed-btn').disabled, false);
  assert.equal(cancelBtn.classList.contains('hidden'), true);
  assert.equal(statusEl.textContent, 'Detailed explanations loaded.');
});

test('cancelling detailed explanations aborts in-flight fetch and preserves brief explanations', async () => {
  let abortedObserved = false;

  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    initialStorage: {
      provider: 'ollama',
      ollamaModel: 'llama3',
      quizState: 'idle',
    },
    fetchImpl: (_url, opts = {}) => {
      const body = String(opts.body || '');
      if (!body.includes('QUESTIONS:')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          async json() {
            return { response: JSON.stringify(createMockQuizPayload('cancel')) };
          },
        });
      }
      return new Promise((_resolve, reject) => {
        if (opts.signal) {
          opts.signal.addEventListener('abort', () => {
            abortedObserved = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }
      });
    },
  });

  const { document } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();
  document.getElementById('quiz-me-btn').click();
  await new Promise(r => setTimeout(r, 40));
  await completeQuizInPopup(document);

  const detailedBtn = document.getElementById('detailed-explanations-btn');
  const cancelBtn = document.getElementById('cancel-explanations-btn');
  const statusEl = document.getElementById('explanations-status');

  detailedBtn.click();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(cancelBtn.classList.contains('hidden'), false);

  cancelBtn.click();
  await new Promise(r => setTimeout(r, 30));

  assert.equal(abortedObserved, true, 'cancelling must abort the underlying fetch signal');
  assert.equal(detailedBtn.disabled, false);
  assert.equal(detailedBtn.getAttribute('aria-busy'), 'false');
  assert.equal(cancelBtn.classList.contains('hidden'), true);
  assert.match(statusEl.textContent, /cancelled/i);

  // Brief explanations remain intact
  const explanations = document.querySelectorAll('.result-explanation');
  assert.equal(explanations.length, 3);
  assert.ok(explanations[0].textContent.includes('Quorum log ordering enforces'));
});

test('sleeping service worker reports clear error, makes 0 LLM calls, and preserves brief explanations', async () => {
  let fetchCalls = 0;

  // Simulate MV3 service worker restart: completed quiz exists in chrome.storage.local,
  // but in-memory source context is gone.
  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    initialStorage: {
      provider: 'ollama',
      ollamaModel: 'llama3',
      quizState: 'completed',
      quizData: createMockQuizPayload('slept'),
      quizUserAnswers: [0, 1, 0],
      quizExplanations: null,
      quizProvider: 'ollama',
    },
    fetchImpl: async () => {
      fetchCalls++;
      throw new Error('must not call LLM when in-memory page text expired');
    },
  });

  const { document } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();
  await new Promise(r => setTimeout(r, 15));

  const detailedBtn = document.getElementById('detailed-explanations-btn');
  const statusEl = document.getElementById('explanations-status');

  detailedBtn.click();
  await new Promise(r => setTimeout(r, 25));

  assert.equal(fetchCalls, 0);
  assert.equal(statusEl.getAttribute('role'), 'alert');
  assert.match(statusEl.textContent, /slept|in-memory/i);
  assert.equal(detailedBtn.disabled, false);
  assert.equal(detailedBtn.getAttribute('aria-busy'), 'false');

  // Brief explanations remain intact
  const explanations = document.querySelectorAll('.result-explanation');
  assert.equal(explanations.length, 3);
  assert.ok(explanations[0].textContent.includes('Quorum log ordering enforces'));
});

test('provider change refuses to send earlier page text to a different provider and preserves brief explanations', async () => {
  const fetchUrls = [];

  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    initialStorage: {
      provider: 'ollama',
      ollamaModel: 'llama3',
      openaiKey: 'test-openai-key',
      openaiModel: 'gpt-4o-mini',
      quizState: 'idle',
    },
    fetchImpl: async (url) => {
      fetchUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: JSON.stringify(createMockQuizPayload('pinned')) };
        },
      };
    },
  });

  const { document } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();
  document.getElementById('quiz-me-btn').click();
  await new Promise(r => setTimeout(r, 40));
  assert.deepEqual(fetchUrls, ['http://localhost:11434/api/generate']);

  await completeQuizInPopup(document);

  // User switches provider from local Ollama to cloud OpenAI after quiz generation
  await mock.chrome.storage.local.set({ provider: 'openai' });

  const detailedBtn = document.getElementById('detailed-explanations-btn');
  const statusEl = document.getElementById('explanations-status');
  detailedBtn.click();
  await new Promise(r => setTimeout(r, 25));

  assert.equal(fetchUrls.length, 1, 'must NOT send page text to newly selected OpenAI provider');
  assert.equal(statusEl.getAttribute('role'), 'alert');
  assert.match(statusEl.textContent, /Provider changed/i);

  // Brief explanations remain intact
  const explanations = document.querySelectorAll('.result-explanation');
  assert.equal(explanations.length, 3);
  assert.ok(explanations[0].textContent.includes('Quorum log ordering enforces'));
});

test('detailed explanations failure preserves brief explanations and allows retry to succeed', async () => {
  let explAttempts = 0;

  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    initialStorage: {
      provider: 'ollama',
      ollamaModel: 'llama3',
      quizState: 'idle',
    },
    fetchImpl: async (_url, opts = {}) => {
      const body = String(opts.body || '');
      if (!body.includes('QUESTIONS:')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { response: JSON.stringify(createMockQuizPayload('retry')) };
          },
        };
      }
      explAttempts++;
      if (explAttempts === 1) {
        return {
          ok: false,
          status: 503,
          async text() { return 'temporary outage'; },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            response: JSON.stringify({
              explanations: ['Recovered detailed 1', 'Recovered detailed 2', 'Recovered detailed 3'],
            }),
          };
        },
      };
    },
  });

  const { document } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();
  document.getElementById('quiz-me-btn').click();
  await new Promise(r => setTimeout(r, 40));
  await completeQuizInPopup(document);

  const detailedBtn = document.getElementById('detailed-explanations-btn');
  const statusEl = document.getElementById('explanations-status');

  // First attempt fails -> brief explanations preserved, Retry offered
  detailedBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(statusEl.getAttribute('role'), 'alert');
  assert.match(statusEl.textContent, /503/);
  assert.equal(detailedBtn.disabled, false);
  assert.equal(detailedBtn.textContent, 'Retry Detailed Explanations');
  assert.ok(document.querySelectorAll('.result-explanation')[0].textContent.includes('Quorum log ordering enforces'));

  // Retry succeeds
  detailedBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(document.querySelectorAll('.result-explanation')[0].textContent, 'Recovered detailed 1');
  assert.equal(detailedBtn.textContent, 'Detailed Explanations Loaded');
});

test('real options.html displays privacy/TTL info and clears local quiz cache end-to-end', async () => {
  let generateCalls = 0;
  const tagsUrls = [];

  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    initialStorage: {
      provider: 'ollama',
      ollamaBaseUrl: 'http://localhost:11435',
      ollamaModel: 'mistral',
    },
    fetchImpl: async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/api/tags')) {
        tagsUrls.push(urlStr);
        return {
          ok: true,
          status: 200,
          async json() {
            return { models: [{ name: 'llama3' }, { name: 'mistral' }] };
          },
        };
      }
      generateCalls++;
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: JSON.stringify(createMockQuizPayload(`cache-${generateCalls}`)) };
        },
      };
    },
  });

  // Populate local quiz cache via 1 explicit generation
  await mock.sendMessageAsync({ action: 'generateQuiz' });
  await new Promise(r => setTimeout(r, 40));
  assert.equal(generateCalls, 1);
  assert.equal(mock.storage.quizCache.length, 1);

  // Mount real options.html + options.js
  const { document } = mountRealOptions(mock.chrome, globalThis.fetch);
  await new Promise(r => setTimeout(r, 40));

  // Verify privacy & TTL copy is present in the real options HTML
  const helpText = document.querySelector('.section-help').textContent;
  assert.match(helpText, /30 minutes/i);
  assert.match(helpText, /5 quizzes/i);
  assert.match(helpText, /never saved/i);

  // Single Ollama tags fetch using stored URL
  assert.deepEqual(tagsUrls, ['http://localhost:11435/api/tags']);
  assert.equal(document.getElementById('ollama-model').value, 'mistral');

  // Cache summary reflects the 1 cached quiz
  const cacheSummary = document.getElementById('cache-summary');
  const clearCacheBtn = document.getElementById('clear-cache-btn');
  const cacheStatus = document.getElementById('cache-status');
  assert.equal(cacheSummary.textContent, 'Cached quizzes: 1 of 5 (30 min TTL)');
  assert.equal(cacheStatus.getAttribute('role'), 'status');
  assert.equal(cacheStatus.getAttribute('aria-live'), 'polite');

  // Click Clear Local Quiz Cache
  clearCacheBtn.click();
  await new Promise(r => setTimeout(r, 40));

  assert.deepEqual(mock.storage.quizCache, []);
  assert.equal(cacheSummary.textContent, 'Cached quizzes: 0 of 5 (30 min TTL)');
  assert.equal(cacheStatus.textContent, 'Local quiz cache cleared');

  // Clearing cache means next generateQuiz on the same page makes a fresh LLM call
  await mock.sendMessageAsync({ action: 'clearQuiz' });
  const afterClear = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(afterClear.success, true);
  assert.equal(afterClear.data.state, 'generating');
  await new Promise(r => setTimeout(r, 40));
  assert.equal(generateCalls, 2);
});

test('explanation request pins model and endpoint and uses current credentials only (no retained snapshot)', async () => {
  const seenAuthHeaders = [];
  const seenUrls = [];

  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    initialStorage: {
      provider: 'openai',
      openaiKey: 'sk-initial-generation-key',
      openaiModel: 'gpt-4o-mini',
      quizState: 'idle',
    },
    fetchImpl: async (url, opts = {}) => {
      seenUrls.push(String(url));
      seenAuthHeaders.push(opts.headers?.Authorization || '');
      const body = String(opts.body || '');
      const isExpl = body.includes('QUESTIONS:');
      const content = isExpl
        ? JSON.stringify({ explanations: ['Current-key deep 1', 'Current-key deep 2', 'Current-key deep 3'] })
        : JSON.stringify(createMockQuizPayload('pin-cred'));
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content } }] };
        },
      };
    },
  });

  const { document } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();
  document.getElementById('quiz-me-btn').click();
  await new Promise(r => setTimeout(r, 40));
  await completeQuizInPopup(document);

  assert.deepEqual(seenAuthHeaders, ['Bearer sk-initial-generation-key']);

  const detailedBtn = document.getElementById('detailed-explanations-btn');
  const statusEl = document.getElementById('explanations-status');

  // 1. Model changed -> refused with 0 additional fetches
  await mock.chrome.storage.local.set({ openaiModel: 'gpt-4o' });
  detailedBtn.click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(seenUrls.length, 1);
  assert.equal(statusEl.getAttribute('role'), 'alert');
  assert.match(statusEl.textContent, /Model changed/i);

  // Restore original model, but clear API key -> refused (proving no retained credential snapshot!)
  await mock.chrome.storage.local.set({ openaiModel: 'gpt-4o-mini', openaiKey: '' });
  detailedBtn.click();
  await new Promise(r => setTimeout(r, 25));
  assert.equal(seenUrls.length, 1, 'must never use retained credential snapshot after key is cleared');
  assert.match(statusEl.textContent, /API key is not configured/i);

  // Rotate API key to a new key (same provider, model, endpoint) -> uses ONLY the new current key
  await mock.chrome.storage.local.set({ openaiKey: 'sk-rotated-live-key' });
  detailedBtn.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(seenUrls.length, 2);
  assert.equal(seenAuthHeaders[1], 'Bearer sk-rotated-live-key');
  assert.equal(document.querySelectorAll('.result-explanation')[0].textContent, 'Current-key deep 1');
});

test('explanation request pins Ollama endpoint and rejects endpoint changes', async () => {
  const seenUrls = [];

  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25 }),
    initialStorage: {
      provider: 'ollama',
      ollamaBaseUrl: 'http://localhost:11434',
      ollamaModel: 'llama3',
      quizState: 'idle',
    },
    fetchImpl: async (url) => {
      seenUrls.push(String(url));
      return {
        ok: true,
        status: 200,
        async json() {
          return { response: JSON.stringify(createMockQuizPayload('pin-ep')) };
        },
      };
    },
  });

  const { document } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();
  document.getElementById('quiz-me-btn').click();
  await new Promise(r => setTimeout(r, 40));
  await completeQuizInPopup(document);

  // Change Ollama endpoint while keeping provider and model the same
  await mock.chrome.storage.local.set({ ollamaBaseUrl: 'http://localhost:11435' });
  document.getElementById('detailed-explanations-btn').click();
  await new Promise(r => setTimeout(r, 25));

  assert.deepEqual(seenUrls, ['http://localhost:11434/api/generate']);
  const statusEl = document.getElementById('explanations-status');
  assert.equal(statusEl.getAttribute('role'), 'alert');
  assert.match(statusEl.textContent, /Endpoint changed/i);
  assert.ok(document.querySelectorAll('.result-explanation')[0].textContent.includes('Quorum log ordering enforces'));
});

test('real popup.html Export Study Deck downloads exact langchain-quiz JSON via local Blob with no secrets or page text', async () => {
  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument({ sectionCount: 25, topic: 'SecretArticleToken' }),
    initialStorage: {
      provider: 'openai',
      openaiKey: 'sk-never-export-this-secret',
      openaiModel: 'gpt-4o-mini',
      ollamaBaseUrl: 'http://user:pass@localhost:11434',
      quizState: 'idle',
    },
    fetchImpl: async (_url, opts = {}) => {
      const body = String(opts.body || '');
      const isExpl = body.includes('QUESTIONS:');
      const content = isExpl
        ? JSON.stringify({
            explanations: [
              'Detailed deck explanation 1',
              'Detailed deck explanation 2',
              'Detailed deck explanation 3',
            ],
          })
        : JSON.stringify(createMockQuizPayload('deck'));
      return {
        ok: true,
        status: 200,
        async json() {
          return { choices: [{ message: { content } }] };
        },
      };
    },
  });

  const { document, createdBlobs, revokedUrls } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();
  document.getElementById('quiz-me-btn').click();
  await new Promise(r => setTimeout(r, 40));
  await completeQuizInPopup(document);

  const exportBtn = document.getElementById('export-deck-btn');
  const exportStatus = document.getElementById('export-status');
  assert.ok(exportBtn);
  assert.ok(exportStatus);
  assert.equal(exportBtn.getAttribute('type'), 'button');
  assert.equal(exportBtn.getAttribute('aria-describedby'), 'export-status');
  assert.equal(exportStatus.getAttribute('role'), 'status');
  assert.equal(exportStatus.getAttribute('aria-live'), 'polite');

  // Export with brief explanations first
  exportBtn.click();
  await new Promise(r => setTimeout(r, 20));

  const links = document.getClickedLinks();
  assert.equal(links.length, 1);
  assert.equal(links[0].download, 'quizme-study-deck.json');
  assert.equal(links[0].href, createdBlobs[0].url);
  assert.equal(links[0].connected, true, 'download anchor should be attached to document.body before click');
  assert.deepEqual(revokedUrls, [createdBlobs[0].url], 'object URL must be revoked after download trigger');
  assert.equal(createdBlobs[0].blob.type, 'application/json');
  assert.match(exportStatus.textContent, /Study deck exported \(3 questions\)/);

  const exportedText = await createdBlobs[0].blob.text();
  const parsed = JSON.parse(exportedText);

  // Verify exact top-level and per-question schema matching langchain-quiz
  assert.deepEqual(Object.keys(parsed), ['questions']);
  assert.equal(parsed.questions.length, 3);
  for (const [idx, item] of parsed.questions.entries()) {
    assert.deepEqual(
      Object.keys(item).sort(),
      ['correct_index', 'explanation', 'options', 'question'],
      `question ${idx} must have exact langchain-quiz keys`
    );
    assert.equal(Number.isInteger(item.correct_index), true);
    assert.ok(item.correct_index >= 0 && item.correct_index < item.options.length);
  }
  assert.equal(parsed.questions[0].correct_index, 0);
  assert.equal(parsed.questions[1].correct_index, 1);
  assert.equal(parsed.questions[0].explanation, 'Quorum log ordering enforces a single agreed sequence of commands.');

  // Verify ZERO page text, credentials, or settings leaked into export
  for (const forbidden of [
    'SecretArticleToken',
    'sk-never-export-this-secret',
    'gpt-4o-mini',
    'openai',
    'localhost:11434',
    'correctIndex',
  ]) {
    assert.equal(exportedText.includes(forbidden), false, `export must not include ${forbidden}`);
  }

  // Now load detailed explanations and export again -> exported explanation uses detailed text
  document.getElementById('detailed-explanations-btn').click();
  await new Promise(r => setTimeout(r, 30));
  exportBtn.click();
  await new Promise(r => setTimeout(r, 20));

  assert.equal(createdBlobs.length, 2);
  const parsedAfterDetailed = JSON.parse(await createdBlobs[1].blob.text());
  assert.deepEqual(Object.keys(parsedAfterDetailed), ['questions']);
  assert.equal(parsedAfterDetailed.questions[0].explanation, 'Detailed deck explanation 1');
});

test('study decks reject ambiguous answers and fill missing explanations from the recorded answer', () => {
  const { document, window } = loadHtmlDocument(POPUP_HTML);
  const build = vm.runInNewContext(POPUP_JS + '\nbuildStudyDeckPayload', { document, window });
  const q = { question: 'Which number is even?', options: ['1', '2', '3', '5'], correctIndex: 1 };
  const deck = build({ questions: [q] });
  assert.equal(deck.questions[0].explanation, 'Correct answer: 2');
  for (const invalid of [
    { correctIndex: -1 }, { correctIndex: null }, { options: ['a', 'b'] },
    { options: ['ONE', ' One ', '2', '3'] }, { options: ['3', '', '4', '5'] },
  ]) {
    assert.throws(() => build({ questions: [{ ...q, ...invalid }] }), /four distinct options/);
  }
});

async function practiceFixture(overrides = {}) {
  const quizData = createMockQuizPayload('practice');
  const cache = [{ key: 'fictional', createdAt: 1000, quiz: structuredClone(quizData) }];
  let requests = 0;
  const mock = await loadBackgroundWithMock({
    initialStorage: {
      quizData, quizCache: structuredClone(cache), quizState: 'completed',
      quizUserAnswers: [2, 1, 3], quizExplanations: ['Detail A', 'Detail B', 'Detail C'],
      ...overrides,
    },
    fetchImpl: async () => { requests++; throw new Error('Unexpected network request'); },
  });
  const messages = [];
  const send = mock.chrome.runtime.sendMessage;
  mock.chrome.runtime.sendMessage = (message, callback) => {
    messages.push(message.action);
    send(structuredClone(message), callback);
  };
  let popup;
  async function open() {
    popup?.window.triggerUnload();
    popup = mountRealPopup(mock.chrome);
    const { document, createdBlobs } = popup;
    const el = id => document.getElementById(id);
    const click = id => {
      const button = el(id);
      assert.ok(!button.disabled && !button.classList.contains('hidden'), id);
      button.click();
    };
    const choose = index => document.querySelectorAll('.option-card')[index].click();
    for (const id of ['question-text', 'results-title']) {
      el(id).focus = () => { document.activeElement = el(id); };
    }
    await document.triggerDOMContentLoaded();
    return { document, el, click, choose, createdBlobs };
  }
  function checkLocal() {
    assert.equal(requests, 0);
    assert.equal(mock.stats.executeScriptCalls, 0);
    assert.deepEqual(mock.storage.quizCache, cache);
    assert.deepEqual(mock.storage.quizData, cache[0].quiz);
    assert.ok(messages.every(action => action === 'saveProgress' || action === 'clearQuiz'));
  }
  return { open, checkLocal, storage: mock.storage };
}

test('popup retries nonadjacent misses, resumes selections, narrows again and restores full results', async () => {
  const { open, checkLocal, storage } = await practiceFixture();
  const questions = storage.quizData.questions;
  let ui = await open();
  const original = ui.el('results-list').textContent;
  assert.equal(ui.el('score-text').textContent, '1/3');
  assert.equal(ui.el('retry-missed-btn').getAttribute('aria-describedby'), 'missed-count');
  assert.equal(ui.el('export-missed-btn').getAttribute('aria-describedby'), 'missed-count export-status');
  ui.click('retry-missed-btn');
  assert.equal(ui.document.activeElement, ui.el('question-text'));
  assert.equal(ui.el('question-counter').textContent, 'Retry · Question 1 of 2');
  assert.equal(ui.el('question-text').textContent, questions[0].question);
  assert.equal(ui.el('next-btn').disabled, true);
  ui.choose(0);
  ui.click('next-btn');
  assert.equal(ui.el('question-text').textContent, questions[2].question);
  assert.equal(ui.el('progress-bar').style.width, '50%');
  ui.choose(2);
  assert.deepEqual(storage.quizPractice, { indices: [0, 2], answers: [0, 2], position: 1, completed: false });

  ui = await open();
  assert.equal(ui.el('question-counter').textContent, 'Retry · Question 2 of 2');
  assert.equal(ui.document.querySelector('.selected').getAttribute('aria-pressed'), 'true');
  assert.equal(ui.document.querySelectorAll('.option-card')[2].getAttribute('aria-pressed'), 'true');
  assert.equal(ui.el('next-btn').textContent, 'Finish');
  ui.click('next-btn');
  assert.equal(ui.document.activeElement, ui.el('results-title'));
  assert.equal(ui.el('score-text').textContent, '1/2');
  assert.equal(ui.el('score-percent').textContent, '50%');
  assert.equal(ui.document.querySelector('.your-answer').textContent, 'Your answer: ' + questions[2].options[2]);
  assert.deepEqual(ui.document.querySelectorAll('.result-explanation').map(e => e.textContent), ['Detail A', 'Detail C']);

  ui = await open();
  assert.equal(ui.el('results-title').textContent, 'Retry results');
  assert.equal(ui.el('score-text').textContent, '1/2');
  ui.click('export-missed-btn');
  assert.equal(ui.document.getClickedLinks()[0].download, 'quizme-missed-deck.json');
  assert.equal(ui.createdBlobs[0].blob.type, 'application/json');
  assert.deepEqual(JSON.parse(await ui.createdBlobs[0].blob.text()), {
    questions: [{ question: questions[2].question, options: questions[2].options, correct_index: 0, explanation: 'Detail C' }],
  });
  assert.match(ui.el('export-status').textContent, /1 question\)/);
  ui.click('export-deck-btn');
  assert.equal(ui.document.getClickedLinks()[1].download, 'quizme-study-deck.json');
  const full = JSON.parse(await ui.createdBlobs[1].blob.text());
  assert.deepEqual(full.questions.map(q => q.question), questions.map(q => q.question));

  ui.click('retry-missed-btn');
  assert.equal(ui.el('question-counter').textContent, 'Retry · Question 1 of 1');
  assert.equal(ui.el('question-text').textContent, questions[2].question);
  assert.equal(ui.el('next-btn').disabled, true);
  ui.choose(0);
  ui.click('next-btn');
  assert.equal(ui.el('score-text').textContent, '1/1');
  assert.equal(ui.el('retry-missed-btn').disabled, true);
  assert.equal(ui.el('export-missed-btn').disabled, true);
  ui.click('full-results-btn');
  assert.equal(storage.quizPractice, null);
  assert.deepEqual(storage.quizUserAnswers, [2, 1, 3]);
  assert.equal(ui.el('results-list').textContent, original);
  ui = await open();
  assert.equal(ui.el('score-text').textContent, '1/3');
  ui.click('export-missed-btn');
  const missed = JSON.parse(await ui.createdBlobs[0].blob.text());
  assert.deepEqual(missed.questions, [full.questions[0], full.questions[2]]);
  checkLocal();
});

test('popup finishes a quiz, exits practice early and clears practice on explicit Close', async () => {
  const { open, checkLocal, storage } = await practiceFixture({
    quizState: 'ready', quizUserAnswers: [], quizExplanations: null,
  });
  const ui = await open();
  await completeQuizInPopup(ui.document);
  assert.equal(ui.el('score-text').textContent, '2/3');
  ui.click('export-missed-btn');
  const deck = JSON.parse(await ui.createdBlobs[0].blob.text());
  assert.equal(deck.questions.length, 1);
  assert.equal(deck.questions[0].correct_index, 1);
  assert.equal(deck.questions[0].explanation, storage.quizData.questions[1].explanation);
  ui.click('retry-missed-btn');
  ui.choose(1);
  ui.click('exit-practice-btn');
  assert.equal(ui.el('score-text').textContent, '2/3');
  assert.equal(storage.quizPractice, null);
  const resumed = await open();
  resumed.click('retry-missed-btn');
  assert.equal(resumed.el('next-btn').disabled, true);
  resumed.choose(3);
  resumed.click('next-btn');
  assert.equal(resumed.el('score-text').textContent, '0/1');
  assert.equal(resumed.el('score-percent').textContent, '0%');
  checkLocal();
  resumed.click('close-btn');
  assert.equal(storage.quizPractice, null);
  assert.equal(storage.quizState, 'idle');
});

test('perfect original hides missed actions, keeps full export and starts a clean full redo', async () => {
  const { open, checkLocal } = await practiceFixture({ quizUserAnswers: [0, 1, 0] });
  const ui = await open();
  assert.equal(ui.el('missed-count').textContent, 'All correct!');
  for (const id of ['retry-missed-btn', 'export-missed-btn']) {
    assert.ok(ui.el(id).classList.contains('hidden'));
    assert.equal(ui.el(id).disabled, true);
    ui.el(id).click();
  }
  assert.equal(ui.createdBlobs.length, 0);
  ui.click('export-deck-btn');
  assert.equal(JSON.parse(await ui.createdBlobs[0].blob.text()).questions.length, 3);
  ui.click('redo-btn');
  assert.equal(ui.el('question-counter').textContent, 'Question 1 of 3');
  assert.equal(ui.el('next-btn').disabled, true);
  checkLocal();
});

test('invalid saved practice falls back to the full result and invalid missed options never download', async () => {
  const { open, storage } = await practiceFixture({
    quizPractice: { indices: [2, 0], answers: [], position: 0, completed: false },
  });
  storage.quizData.questions[2].options[2] = storage.quizData.questions[2].options[0];
  const ui = await open();
  assert.equal(ui.el('results-title').textContent, 'Quiz results');
  ui.click('export-missed-btn');
  assert.equal(ui.createdBlobs.length, 0);
  assert.equal(ui.el('export-status').getAttribute('role'), 'alert');
  assert.match(ui.el('export-status').textContent, /Question 3 needs four distinct options/);
});


test('reopening a stranded generation after a worker restart offers an explicit retry', async () => {
  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument(),
    initialStorage: { quizState: 'generating', provider: 'ollama' },
    fetchImpl: () => { throw new Error('Must not resend'); },
  });
  const { document } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();
  await new Promise(r => setTimeout(r, 20));
  assert.match(document.getElementById('error-message').textContent, /interrupted/);
  assert.equal(mock.stats.executeScriptCalls, 0);
  assert.equal(mock.storageListeners.size ?? mock.storageListeners.length, 0);
});

test('reopening an active quiz keeps the same request and cancellation clears the session', async () => {
  let calls = 0;
  const mock = await loadBackgroundWithMock({
    docFactory: () => buildLargeArticleDocument(),
    initialStorage: { provider: 'ollama', ollamaModel: 'study' },
    fetchImpl: async (_, { signal }) => {
      calls++;
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })));
      });
    },
  });
  const start = await mock.sendMessageAsync({ action: 'generateQuiz' });
  assert.equal(start.data.state, 'generating');
  const { document } = mountRealPopup(mock.chrome);
  await document.triggerDOMContentLoaded();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(document.getElementById('loading-view').classList.contains('hidden'), false);
  document.getElementById('cancel-generation-btn').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(calls, 1);
  assert.equal(mock.storage.quizState, 'idle');
  assert.equal(mock.storageListeners.size ?? mock.storageListeners.length, 0);
});
