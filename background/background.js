import { LLMProvider, OPENAI_DEFAULT, ANTHROPIC_DEFAULT } from '../lib/llm.js';

// Quiz state keys in chrome.storage.local:
//   quizState: 'idle' | 'generating' | 'ready' | 'in_progress' | 'completed' | 'error'
//   quizData: { questions: [...] }
//   quizCurrentQuestion: number
//   quizUserAnswers: number[]
//   quizPractice: { indices, answers, position, completed } | null, separate from the full result
//   quizError: string | null
//   quizSourceText: string | null (kept null in storage to avoid persisting raw page content)
//   quizExplanations: string[] | null (optional detailed explanations, generated only on explicit request)
//   quizCache: Array<{ key: string, quiz: object, createdAt: number }> (bounded local cache, no raw page text)

const DEFAULT_MAX_EXTRACTED_CHARS = 24000;
const MIN_WORD_COUNT = 50;
const QUIZ_CACHE_MAX_ENTRIES = 5;
const QUIZ_CACHE_TTL_MS = 30 * 60 * 1000;

const KEEP_AWAKE_MS = 20 * 1000;

let activeGeneration = null;
let activeExplanationGeneration = null;
let currentGenerationId = 0;
let inMemorySourceContext = null;

// Chrome stops an idle worker after 30 seconds. Any extension API call resets
// that timer, so make a cheap one while a slow model is still writing.
async function keepWorkerAwake(request) {
  const timer = setInterval(() => chrome.runtime.getPlatformInfo?.(() => {}), KEEP_AWAKE_MS);
  try {
    return await request;
  } finally {
    clearInterval(timer);
  }
}

async function getSettings() {
  return chrome.storage.local.get({
    provider: 'ollama',
    ollamaBaseUrl: 'http://localhost:11434',
    ollamaModel: 'llama3',
    openaiKey: '',
    openaiModel: OPENAI_DEFAULT,
    anthropicKey: '',
    anthropicModel: ANTHROPIC_DEFAULT,
    difficulty: 'medium',
    maxQuestions: 15,
  });
}

async function getQuizSession() {
  return chrome.storage.local.get({
    quizState: 'idle',
    quizData: null,
    quizCurrentQuestion: 0,
    quizUserAnswers: [],
    quizPractice: null,
    quizError: null,
    quizSourceText: null,
    quizExplanations: null,
    quizProvider: null,
    quizModel: null,
  });
}

async function setQuizSession(updates) {
  await chrome.storage.local.set(updates);
}

function abortActiveGeneration() {
  if (activeGeneration) {
    try {
      if (activeGeneration.controller) {
        activeGeneration.controller.abort();
      }
    } catch {
      // ignore abort errors
    }
    activeGeneration = null;
    return true;
  }
  return false;
}

function abortActiveExplanationGeneration() {
  if (activeExplanationGeneration) {
    try {
      activeExplanationGeneration.controller.abort();
    } catch {
      // ignore abort errors
    }
    activeExplanationGeneration = null;
    return true;
  }
  return false;
}

async function clearQuizSession() {
  currentGenerationId += 1;
  abortActiveGeneration();
  abortActiveExplanationGeneration();
  inMemorySourceContext = null;

  await chrome.storage.local.set({
    quizState: 'idle',
    quizData: null,
    quizCurrentQuestion: 0,
    quizUserAnswers: [],
    quizPractice: null,
    quizError: null,
    quizSourceText: null,
    quizExplanations: null,
    quizProvider: null,
    quizModel: null,
  });
}

async function clearQuizCache() {
  await chrome.storage.local.set({ quizCache: [] });
}

async function getQuizCacheSummary(now = Date.now()) {
  const { quizCache } = await chrome.storage.local.get({ quizCache: [] });
  const activeEntries = Array.isArray(quizCache)
    ? quizCache.filter(item => item && item.quiz && (now - (item.createdAt || 0)) <= QUIZ_CACHE_TTL_MS)
    : [];
  if (Array.isArray(quizCache) && activeEntries.length !== quizCache.length) {
    await chrome.storage.local.set({ quizCache: activeEntries });
  }
  return {
    count: activeEntries.length,
    maxEntries: QUIZ_CACHE_MAX_ENTRIES,
    ttlMinutes: Math.round(QUIZ_CACHE_TTL_MS / 60000),
  };
}

function getEffectiveModel(settings) {
  if (settings.provider === 'openai') return settings.openaiModel || OPENAI_DEFAULT;
  if (settings.provider === 'anthropic') return settings.anthropicModel || ANTHROPIC_DEFAULT;
  return settings.ollamaModel || 'llama3';
}

function normalizeEndpointWithoutCredentials(rawUrl, fallbackUrl = 'http://localhost:11434') {
  const input = typeof rawUrl === 'string' && rawUrl.trim() ? rawUrl.trim() : fallbackUrl;
  try {
    const parsed = new URL(input);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.host}${pathname}`;
  } catch {
    return input
      .replace(/(\/\/)[^/@\s]+@/, '$1')
      .replace(/\/+$/, '');
  }
}

function getEffectiveEndpoint(settings) {
  const provider = settings.provider || 'ollama';
  if (provider === 'openai') return 'https://api.openai.com';
  if (provider === 'anthropic') return 'https://api.anthropic.com';
  return normalizeEndpointWithoutCredentials(settings.ollamaBaseUrl, 'http://localhost:11434');
}

function buildScopedProviderSettings(settings, overrides = {}) {
  const provider = overrides.provider || settings.provider || 'ollama';
  const base = {
    provider,
    difficulty: settings.difficulty || 'medium',
  };
  if (settings.requestTimeoutMs !== undefined) base.requestTimeoutMs = settings.requestTimeoutMs;
  if (settings.testTimeoutMs !== undefined) base.testTimeoutMs = settings.testTimeoutMs;

  if (provider === 'openai') {
    return {
      ...base,
      openaiKey: settings.openaiKey || '',
      openaiModel: overrides.model || getEffectiveModel(settings),
    };
  }
  if (provider === 'anthropic') {
    return {
      ...base,
      anthropicKey: settings.anthropicKey || '',
      anthropicModel: overrides.model || getEffectiveModel(settings),
    };
  }
  return {
    ...base,
    ollamaBaseUrl: settings.ollamaBaseUrl || 'http://localhost:11434',
    ollamaModel: overrides.model || getEffectiveModel(settings),
  };
}

function computeContentFingerprint(input) {
  const str = String(input);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}:${str.length}`;
}

function buildCacheKey(text, settings, questionCount) {
  const fingerprint = computeContentFingerprint(text);
  const provider = settings.provider || 'ollama';
  const model = getEffectiveModel(settings);
  // Hash credential-free endpoint so Ollama URL changes invalidate prior cache without storing credentials
  const endpointHash = computeContentFingerprint(getEffectiveEndpoint(settings));
  const difficulty = settings.difficulty || 'medium';
  const maxQuestions = settings.maxQuestions || 15;
  return `${provider}|${model}|${endpointHash}|${difficulty}|${maxQuestions}|${questionCount}|${fingerprint}`;
}

async function readCachedQuiz(cacheKey, now = Date.now()) {
  const { quizCache } = await chrome.storage.local.get({ quizCache: [] });
  if (!Array.isArray(quizCache)) return null;
  const entry = quizCache.find(
    item => item && item.key === cacheKey && item.quiz && (now - (item.createdAt || 0)) <= QUIZ_CACHE_TTL_MS
  );
  return entry ? entry.quiz : null;
}

async function writeCachedQuiz(cacheKey, quiz, now = Date.now(), shouldContinue = null) {
  const { quizCache } = await chrome.storage.local.get({ quizCache: [] });
  if (typeof shouldContinue === 'function' && !shouldContinue()) return false;
  const existing = Array.isArray(quizCache)
    ? quizCache.filter(item => item && item.key !== cacheKey && (now - (item.createdAt || 0)) <= QUIZ_CACHE_TTL_MS)
    : [];
  existing.unshift({ key: cacheKey, quiz, createdAt: now });
  await chrome.storage.local.set({
    quizCache: existing.slice(0, QUIZ_CACHE_MAX_ENTRIES),
  });
  return true;
}

// Self-contained function executed inside the active tab via chrome.scripting.executeScript.
// Must not reference any outer module-scope variables or helpers.
function extractPageText(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxChars = typeof opts.maxChars === 'number' && opts.maxChars > 0 ? opts.maxChars : 24000;
  const maxProbeChars = 400;
  const maxCandidatesPerSelector = 12;

  const EXCLUDED_TAGS = new Set([
    'NAV', 'HEADER', 'FOOTER', 'ASIDE',
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'IFRAME',
    'SVG', 'TEMPLATE', 'OBJECT', 'EMBED',
  ]);
  const EXCLUDED_ROLES = new Set([
    'navigation', 'banner', 'complementary', 'contentinfo', 'dialog', 'alertdialog',
  ]);
  const NOISE_CLASS_OR_ID = /\b(ad|ads|advertisement|banner|sidebar|widget|nav|menu|footer|header|cookie|consent|popup|modal|social|share|comment|comments)\b/i;
  const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i;

  function isHiddenOrNoiseElement(el, isRoot) {
    if (!el || el.nodeType !== 1) return true;
    if (el.hidden) return true;
    if (typeof el.getAttribute === 'function') {
      if (el.getAttribute('aria-hidden') === 'true') return true;
      const style = el.getAttribute('style');
      if (style && HIDDEN_STYLE.test(style)) return true;
    }
    if (isRoot) return false;

    const tag = el.tagName ? String(el.tagName).toUpperCase() : '';
    if (EXCLUDED_TAGS.has(tag)) return true;

    if (typeof el.getAttribute === 'function') {
      const role = el.getAttribute('role');
      if (role && EXCLUDED_ROLES.has(String(role).toLowerCase())) return true;
    }

    const cls = typeof el.className === 'string' ? el.className : '';
    const id = typeof el.id === 'string' ? el.id : '';
    if ((cls || id) && NOISE_CLASS_OR_ID.test(`${cls} ${id}`)) return true;

    return false;
  }

  function probeTextLength(root, limit) {
    let total = 0;
    const stack = [root];
    while (stack.length > 0 && total < limit) {
      const node = stack.pop();
      if (!node) continue;
      if (node.nodeType === 3) {
        const val = node.nodeValue ? node.nodeValue.trim() : '';
        if (val) total += val.length;
        continue;
      }
      if (node.nodeType === 1) {
        if (isHiddenOrNoiseElement(node, node === root)) continue;
        const children = node.childNodes;
        if (children) {
          for (let i = children.length - 1; i >= 0; i--) {
            stack.push(children[i]);
          }
        }
      }
    }
    return total;
  }

  const selectors = [
    'article',
    '[role="main"]',
    'main',
    '.post-content',
    '.article-content',
    '.entry-content',
  ];

  let root = null;
  let bestScore = 0;

  for (const selector of selectors) {
    const first = typeof document.querySelector === 'function' ? document.querySelector(selector) : null;
    if (!first) continue;

    if (!isHiddenOrNoiseElement(first, true)) {
      const firstScore = probeTextLength(first, maxProbeChars);
      if (firstScore >= maxProbeChars) {
        root = first;
        bestScore = firstScore;
        break;
      }
      if (firstScore > bestScore) {
        bestScore = firstScore;
        root = first;
      }
    }

    if (typeof document.querySelectorAll !== 'function') continue;
    const matches = document.querySelectorAll(selector);
    const count = Math.min(matches.length, maxCandidatesPerSelector);
    for (let i = 1; i < count; i++) {
      const candidate = matches[i];
      if (!candidate || isHiddenOrNoiseElement(candidate, true)) continue;
      const probed = probeTextLength(candidate, maxProbeChars);
      if (probed >= maxProbeChars) {
        root = candidate;
        bestScore = probed;
        break;
      }
      if (probed > bestScore) {
        bestScore = probed;
        root = candidate;
      }
    }
    if (bestScore >= maxProbeChars) break;
  }

  if (!root) {
    root = document.body;
  }
  if (!root) {
    return { text: '', wordCount: 0, truncated: false, visitedNodes: 0, skippedSubtrees: 0 };
  }

  const chunks = [];
  let charCount = 0;
  let truncated = false;
  let visitedNodes = 0;
  let skippedSubtrees = 0;

  const stack = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    visitedNodes += 1;

    if (node.nodeType === 3) {
      const raw = node.nodeValue;
      if (!raw) continue;
      const normalized = raw.replace(/\s+/g, ' ').trim();
      if (!normalized) continue;

      const separatorLen = chunks.length > 0 ? 1 : 0;
      const remaining = maxChars - charCount - separatorLen;
      if (remaining <= 0) {
        truncated = true;
        break;
      }

      if (normalized.length > remaining) {
        let slice = normalized.slice(0, remaining);
        const lastSpace = slice.lastIndexOf(' ');
        if (lastSpace > Math.floor(remaining * 0.6)) {
          slice = slice.slice(0, lastSpace);
        }
        slice = slice.trim();
        if (slice) {
          chunks.push(slice);
          charCount += separatorLen + slice.length;
        }
        truncated = true;
        break;
      }

      chunks.push(normalized);
      charCount += separatorLen + normalized.length;
      continue;
    }

    if (node.nodeType === 1) {
      if (isHiddenOrNoiseElement(node, node === root)) {
        skippedSubtrees += 1;
        continue;
      }
      const children = node.childNodes;
      if (children && children.length > 0) {
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push(children[i]);
        }
      }
    }
  }

  const text = chunks.join(' ');
  const wordCount = text ? text.split(' ').length : 0;

  return {
    text,
    wordCount,
    truncated,
    visitedNodes,
    skippedSubtrees,
  };
}

async function handleGenerateQuiz(message, sendResponse) {
  const forceRefresh = Boolean(message && message.forceRefresh);

  // Deduplicate concurrent generation requests instead of starting parallel extractions/LLM calls
  if (activeGeneration) {
    sendResponse({
      success: true,
      data: { state: 'generating', deduplicated: true },
    });
    return;
  }

  abortActiveExplanationGeneration();
  const runId = ++currentGenerationId;
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : { signal: undefined, abort() {} };
  const generationRecord = {
    id: runId,
    startedAt: Date.now(),
    controller,
  };
  activeGeneration = generationRecord;

  const isStale = () => runId !== currentGenerationId || Boolean(controller.signal && controller.signal.aborted);

  let responded = false;
  const replyOnce = (payload) => {
    if (responded) return;
    responded = true;
    sendResponse(payload);
  };

  try {
    // Extract text first (needs active tab, so must happen while popup may still be open)
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (isStale()) {
      replyOnce({ success: false, cancelled: true, error: 'Quiz generation was cancelled' });
      return;
    }
    if (!tab?.id) {
      await setQuizSession({ quizState: 'error', quizError: 'No active tab found' });
      replyOnce({ success: false, error: 'No active tab found' });
      return;
    }

    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageText,
      args: [{ maxChars: DEFAULT_MAX_EXTRACTED_CHARS }],
    });

    if (isStale()) {
      replyOnce({ success: false, cancelled: true, error: 'Quiz generation was cancelled' });
      return;
    }

    if (!result?.result) {
      await setQuizSession({ quizState: 'error', quizError: 'Failed to extract text from page' });
      replyOnce({ success: false, error: 'Failed to extract text from page' });
      return;
    }

    const { text, wordCount } = result.result;

    if (wordCount < MIN_WORD_COUNT) {
      await setQuizSession({ quizState: 'error', quizError: 'Not enough readable content on this page' });
      replyOnce({ success: false, error: 'Not enough readable content on this page' });
      return;
    }

    const settings = await getSettings();
    if (isStale()) {
      replyOnce({ success: false, cancelled: true, error: 'Quiz generation was cancelled' });
      return;
    }

    const provider = settings.provider || 'ollama';
    const effectiveModel = getEffectiveModel(settings);
    const effectiveEndpoint = getEffectiveEndpoint(settings);
    const questionCount = Math.min(
      Math.max(Math.floor(wordCount / 150), 3),
      settings.maxQuestions || 15
    );
    const cacheKey = buildCacheKey(text, settings, questionCount);

    // Pin provider, model, and credential-free endpoint only — never retain API keys in memory
    const pinnedSourceContext = {
      generationId: runId,
      text,
      provider,
      model: effectiveModel,
      endpoint: effectiveEndpoint,
    };

    // Reuse locally cached quiz for unchanged content + settings unless user explicitly requested a new quiz
    if (!forceRefresh) {
      const cachedQuiz = await readCachedQuiz(cacheKey);
      if (isStale()) {
        replyOnce({ success: false, cancelled: true, error: 'Quiz generation was cancelled' });
        return;
      }
      if (cachedQuiz) {
        inMemorySourceContext = pinnedSourceContext;
        await setQuizSession({
          quizState: 'ready',
          quizData: cachedQuiz,
          quizCurrentQuestion: 0,
          quizUserAnswers: [],
          quizPractice: null,
          quizError: null,
          quizSourceText: null,
          quizExplanations: null,
          quizProvider: pinnedSourceContext.provider,
          quizModel: pinnedSourceContext.model,
        });
        replyOnce({ success: true, data: { state: 'ready', cached: true } });
        return;
      }
    }

    // Text extracted - mark as generating and respond immediately so popup knows.
    // Raw page text stays in memory only (never persisted to chrome.storage.local).
    inMemorySourceContext = pinnedSourceContext;
    await setQuizSession({
      quizState: 'generating',
      quizData: null,
      quizCurrentQuestion: 0,
      quizUserAnswers: [],
      quizPractice: null,
      quizError: null,
      quizSourceText: null,
      quizExplanations: null,
      quizProvider: pinnedSourceContext.provider,
      quizModel: pinnedSourceContext.model,
    });
    if (isStale()) {
      replyOnce({ success: false, cancelled: true, error: 'Quiz generation was cancelled' });
      return;
    }
    replyOnce({ success: true, data: { state: 'generating', cached: false } });

    // Now do the slow LLM call - popup can close, this keeps running
    const llm = new LLMProvider(buildScopedProviderSettings(settings));
    const quiz = await keepWorkerAwake(llm.generateQuiz(text, questionCount, {
      difficulty: settings.difficulty,
      signal: controller.signal,
    }));

    // Drop stale result if the session was cleared or superseded while waiting
    if (isStale()) {
      return;
    }

    const wroteCache = await writeCachedQuiz(cacheKey, quiz, Date.now(), () => !isStale());
    if (!wroteCache || isStale()) {
      return;
    }

    await setQuizSession({
      quizState: 'ready',
      quizData: quiz,
      quizCurrentQuestion: 0,
      quizUserAnswers: [],
      quizPractice: null,
      quizError: null,
      quizSourceText: null,
      quizProvider: pinnedSourceContext.provider,
      quizModel: pinnedSourceContext.model,
    });
    if (isStale()) {
      return;
    }

    // Send notification
    chrome.notifications.create('quiz-ready', {
      type: 'basic',
      iconUrl: chrome.runtime.getURL('icons/icon128.png'),
      title: 'QuizMe',
      message: `Your quiz is ready! ${quiz.questions.length} questions generated.`,
    });
  } catch (error) {
    if (isStale() || (error && error.name === 'AbortError')) {
      replyOnce({ success: false, cancelled: true, error: 'Quiz generation was cancelled' });
      return;
    }
    console.error('QuizMe: generateQuiz failed:', error);
    await setQuizSession({ quizState: 'error', quizError: error.message });

    // Notify on error only if we already acknowledged generating to the popup
    if (responded) {
      chrome.notifications.create('quiz-error', {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: 'QuizMe',
        message: `Quiz generation failed: ${error.message}`,
      });
    }
    replyOnce({ success: false, error: error.message });
  } finally {
    if (activeGeneration === generationRecord) {
      activeGeneration = null;
    }
  }
}

async function handleGenerateExplanations(message, sendResponse) {
  if (activeExplanationGeneration) {
    sendResponse({ success: true, data: { state: 'generating', deduplicated: true } });
    return;
  }

  const runId = currentGenerationId;
  let record = null;

  try {
    const session = await getQuizSession();
    if (!session.quizData || !Array.isArray(session.quizData.questions) || session.quizData.questions.length === 0) {
      sendResponse({
        success: false,
        code: 'NO_ACTIVE_QUIZ',
        error: 'No active quiz available for explanations.',
      });
      return;
    }
    if (Array.isArray(session.quizExplanations) && session.quizExplanations.length > 0) {
      sendResponse({ success: true, data: { explanations: session.quizExplanations, cached: true } });
      return;
    }
    if (!inMemorySourceContext || inMemorySourceContext.generationId !== runId || !inMemorySourceContext.text) {
      sendResponse({
        success: false,
        code: 'SOURCE_UNAVAILABLE',
        error: 'The background worker slept and cleared the in-memory page text. Generate a new quiz from the page to request detailed explanations.',
      });
      return;
    }

    // Never send page text to a different provider, model, or endpoint than the one explicitly selected for this generation
    const currentSettings = await getSettings();
    if (runId !== currentGenerationId) {
      sendResponse({
        success: false,
        code: 'CANCELLED',
        cancelled: true,
        error: 'Detailed explanation generation was cancelled.',
      });
      return;
    }

    const currentProvider = currentSettings.provider || 'ollama';
    const currentModel = getEffectiveModel(currentSettings);
    const currentEndpoint = getEffectiveEndpoint(currentSettings);
    const expectedProvider = message && message.expectedProvider ? message.expectedProvider : null;
    const expectedModel = message && message.expectedModel ? message.expectedModel : null;

    if (currentProvider !== inMemorySourceContext.provider || (expectedProvider && expectedProvider !== inMemorySourceContext.provider)) {
      sendResponse({
        success: false,
        code: 'PROVIDER_CHANGED',
        error: `Provider changed since this quiz was generated (${inMemorySourceContext.provider} -> ${currentProvider}). Start a new quiz to send page text to the currently selected provider.`,
      });
      return;
    }

    if (currentModel !== inMemorySourceContext.model || (expectedModel && expectedModel !== inMemorySourceContext.model)) {
      sendResponse({
        success: false,
        code: 'MODEL_CHANGED',
        error: `Model changed since this quiz was generated (${inMemorySourceContext.model} -> ${currentModel}). Start a new quiz to request detailed explanations with the newly selected model.`,
      });
      return;
    }

    if (currentEndpoint !== inMemorySourceContext.endpoint) {
      sendResponse({
        success: false,
        code: 'ENDPOINT_CHANGED',
        error: 'Endpoint changed since this quiz was generated. Start a new quiz to request detailed explanations with the newly configured endpoint.',
      });
      return;
    }

    // Use current provider credentials only (never a retained credential snapshot)
    if (currentProvider === 'openai' && !currentSettings.openaiKey) {
      sendResponse({
        success: false,
        code: 'MISSING_CREDENTIALS',
        error: 'OpenAI API key is not configured. Update your key in Settings to request detailed explanations.',
      });
      return;
    }
    if (currentProvider === 'anthropic' && !currentSettings.anthropicKey) {
      sendResponse({
        success: false,
        code: 'MISSING_CREDENTIALS',
        error: 'Anthropic API key is not configured. Update your key in Settings to request detailed explanations.',
      });
      return;
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : { signal: undefined, abort() {} };
    const llm = new LLMProvider(buildScopedProviderSettings(currentSettings, {
      provider: inMemorySourceContext.provider,
      model: inMemorySourceContext.model,
    }));
    const pending = llm.generateExplanations(
      inMemorySourceContext.text,
      session.quizData.questions,
      { signal: controller.signal }
    );
    record = { runId, controller, promise: pending };
    activeExplanationGeneration = record;

    const result = await keepWorkerAwake(pending);

    if (runId !== currentGenerationId || (controller.signal && controller.signal.aborted)) {
      sendResponse({
        success: false,
        code: 'CANCELLED',
        cancelled: true,
        error: 'Detailed explanation generation was cancelled.',
      });
      return;
    }

    if (result && Array.isArray(result.explanations)) {
      await setQuizSession({ quizExplanations: result.explanations });
      sendResponse({ success: true, data: { explanations: result.explanations } });
      return;
    }

    sendResponse({
      success: false,
      code: 'INVALID_RESPONSE',
      error: 'Failed to generate detailed explanations.',
    });
  } catch (error) {
    const isAborted = Boolean(
      (error && error.name === 'AbortError') ||
      (record && record.controller.signal && record.controller.signal.aborted)
    );
    if (isAborted) {
      sendResponse({
        success: false,
        code: 'CANCELLED',
        cancelled: true,
        error: 'Detailed explanation generation was cancelled.',
      });
      return;
    }
    console.warn('QuizMe: detailed explanation generation failed:', error);
    sendResponse({
      success: false,
      code: 'REQUEST_FAILED',
      error: error.message || 'Detailed explanation generation failed.',
    });
  } finally {
    if (record && activeExplanationGeneration === record) {
      activeExplanationGeneration = null;
    }
  }
}

async function handleCancelExplanations(sendResponse) {
  const cancelled = abortActiveExplanationGeneration();
  sendResponse({ success: true, data: { cancelled } });
}

async function handleClearCache(sendResponse) {
  try {
    await clearQuizCache();
    sendResponse({ success: true, data: { cleared: true } });
  } catch (error) {
    sendResponse({ success: false, error: error.message });
  }
}

async function handleGetCacheSummary(sendResponse) {
  try {
    const summary = await getQuizCacheSummary();
    sendResponse({ success: true, data: summary });
  } catch (error) {
    sendResponse({ success: false, error: error.message });
  }
}

async function handleTestConnection(sendResponse) {
  try {
    const settings = await getSettings();
    const llm = new LLMProvider(settings);
    const result = await llm.testConnection();
    sendResponse({ success: true, data: result });
  } catch (error) {
    console.error('QuizMe: testConnection failed:', error);
    sendResponse({ success: false, error: error.message });
  }
}

async function handleGetQuizSession(sendResponse) {
  try {
    const session = await getQuizSession();
    sendResponse({ success: true, data: session });
  } catch (error) {
    sendResponse({ success: false, error: error.message });
  }
}

async function handleSaveProgress(message, sendResponse) {
  try {
    const updates = {};
    if (message.currentQuestion !== undefined) updates.quizCurrentQuestion = message.currentQuestion;
    if (message.userAnswers !== undefined) updates.quizUserAnswers = message.userAnswers;
    if (message.practice !== undefined) updates.quizPractice = message.practice;
    if (message.state !== undefined) updates.quizState = message.state;
    await setQuizSession(updates);
    sendResponse({ success: true });
  } catch (error) {
    sendResponse({ success: false, error: error.message });
  }
}

async function handleClearQuiz(sendResponse) {
  try {
    await clearQuizSession();
    sendResponse({ success: true });
  } catch (error) {
    sendResponse({ success: false, error: error.message });
  }
}

function onMessageListener(message, _sender, sendResponse) {
  if (!message || typeof message !== 'object') {
    sendResponse({ success: false, error: 'Invalid message' });
    return false;
  }

  switch (message.action) {
    case 'generateQuiz':
      handleGenerateQuiz(message, sendResponse);
      break;
    case 'generateExplanations':
      handleGenerateExplanations(message, sendResponse);
      break;
    case 'cancelExplanations':
      handleCancelExplanations(sendResponse);
      break;
    case 'clearCache':
      handleClearCache(sendResponse);
      break;
    case 'getCacheSummary':
      handleGetCacheSummary(sendResponse);
      break;
    case 'testConnection':
      handleTestConnection(sendResponse);
      break;
    case 'generationStatus':
      chrome.storage.local.get(['quizState']).then(({ quizState }) => {
        sendResponse({ success: true, data: { state: quizState, active: !!activeGeneration } });
      }).catch(() => sendResponse({ success: false }));
      break;
    case 'getQuizSession':
      handleGetQuizSession(sendResponse);
      break;
    case 'saveProgress':
      handleSaveProgress(message, sendResponse);
      break;
    case 'clearQuiz':
      handleClearQuiz(sendResponse);
      break;
    default:
      sendResponse({ success: false, error: `Unknown action: ${message.action}` });
      return false;
  }
  return true;
}

if (typeof chrome !== 'undefined') {
  if (chrome.notifications && chrome.notifications.onClicked) {
    chrome.notifications.onClicked.addListener((notificationId) => {
      if (notificationId === 'quiz-ready' || notificationId === 'quiz-error') {
        chrome.action.openPopup().catch(() => {
          // openPopup may not be supported in all contexts, that's fine
        });
      }
    });
  }

  if (chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener(onMessageListener);
  }
}

export {
  DEFAULT_MAX_EXTRACTED_CHARS,
  MIN_WORD_COUNT,
  QUIZ_CACHE_MAX_ENTRIES,
  QUIZ_CACHE_TTL_MS,
  extractPageText,
  computeContentFingerprint,
  normalizeEndpointWithoutCredentials,
  getEffectiveEndpoint,
  buildCacheKey,
  onMessageListener,
};
