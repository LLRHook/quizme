const DEFAULTS = {
  provider: 'ollama',
  ollamaBaseUrl: 'http://localhost:11434',
  ollamaModel: '',
  openaiKey: '',
  openaiModel: 'gpt-6-luna',
  anthropicKey: '',
  anthropicModel: 'claude-sonnet-5-6',
  difficulty: 'medium',
  maxQuestions: 5,
};

const elements = {
  providerTabs: document.querySelectorAll('.provider-tab'),
  ollamaSettings: document.getElementById('ollama-settings'),
  openaiSettings: document.getElementById('openai-settings'),
  anthropicSettings: document.getElementById('anthropic-settings'),
  ollamaUrl: document.getElementById('ollama-url'),
  ollamaModel: document.getElementById('ollama-model'),
  ollamaModelStatus: document.getElementById('ollama-model-status'),
  openaiKey: document.getElementById('openai-key'),
  openaiModel: document.getElementById('openai-model'),
  anthropicKey: document.getElementById('anthropic-key'),
  anthropicModel: document.getElementById('anthropic-model'),
  maxQuestions: document.getElementById('max-questions'),
  maxQuestionsValue: document.getElementById('max-questions-value'),
  saveBtn: document.getElementById('save-btn'),
  statusMessage: document.getElementById('status-message'),
  testResult: document.getElementById('test-result'),
  testOllama: document.getElementById('test-ollama'),
  testOpenai: document.getElementById('test-openai'),
  testAnthropic: document.getElementById('test-anthropic'),
  cacheSummary: document.getElementById('cache-summary'),
  clearCacheBtn: document.getElementById('clear-cache-btn'),
  cacheStatus: document.getElementById('cache-status'),
};

const QUIZ_CACHE_MAX_ENTRIES = 5;
const QUIZ_CACHE_TTL_MS = 30 * 60 * 1000;
const QUIZ_CACHE_TTL_MINUTES = 30;

let activeProvider = 'ollama';
let ollamaFetchSeq = 0;

function showProviderSettings(provider, options = {}) {
  const { fetchModels = true, selectedModel } = options;
  activeProvider = provider;

  elements.providerTabs.forEach(tab => {
    tab.classList.toggle('active', tab.dataset.provider === provider);
  });

  elements.ollamaSettings.classList.toggle('hidden', provider !== 'ollama');
  elements.openaiSettings.classList.toggle('hidden', provider !== 'openai');
  elements.anthropicSettings.classList.toggle('hidden', provider !== 'anthropic');

  elements.testResult.classList.add('hidden');

  if (provider === 'ollama' && fetchModels) {
    fetchOllamaModels(selectedModel);
  }
}

function showStatus(message, type) {
  elements.statusMessage.textContent = message;
  elements.statusMessage.className = `status-message ${type}`;
  elements.statusMessage.classList.remove('hidden');

  setTimeout(() => {
    elements.statusMessage.classList.add('hidden');
  }, 3000);
}

function showTestResult(message, type) {
  elements.testResult.textContent = message;
  elements.testResult.className = `test-result ${type}`;
  elements.testResult.classList.remove('hidden');
}

async function fetchOllamaModels(selectedModel) {
  const requestSeq = ++ollamaFetchSeq;
  const baseUrl = elements.ollamaUrl.value.trim() || DEFAULTS.ollamaBaseUrl;
  const select = elements.ollamaModel;
  const status = elements.ollamaModelStatus;

  select.innerHTML = '<option value="" disabled selected>Loading models...</option>';
  select.disabled = true;
  status.textContent = '';

  try {
    const response = await fetch(`${baseUrl}/api/tags`);
    if (requestSeq !== ollamaFetchSeq) return;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (requestSeq !== ollamaFetchSeq) return;
    const models = (data.models || []).map(m => m.name);

    if (models.length === 0) {
      select.innerHTML = '<option value="" disabled selected>No models found</option>';
      status.textContent = '(none installed)';
      status.className = 'inline-status error';
      return;
    }

    select.innerHTML = '';
    models.forEach(name => {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      select.appendChild(opt);
    });
    select.disabled = false;

    // Restore previous selection if it exists in the list
    if (selectedModel && models.includes(selectedModel)) {
      select.value = selectedModel;
    } else {
      select.selectedIndex = 0;
    }

    status.textContent = `(${models.length} available)`;
    status.className = 'inline-status success';
  } catch (error) {
    if (requestSeq !== ollamaFetchSeq) return;
    select.innerHTML = '<option value="" disabled selected>Failed to connect</option>';
    status.textContent = '(offline)';
    status.className = 'inline-status error';
  }
}

function showCacheStatus(message, type) {
  if (!elements.cacheStatus) return;
  elements.cacheStatus.textContent = message;
  elements.cacheStatus.className = `status-message ${type}`;
  elements.cacheStatus.classList.remove('hidden');
}

function updateCacheSummaryDisplay(count, maxEntries = QUIZ_CACHE_MAX_ENTRIES, ttlMinutes = QUIZ_CACHE_TTL_MINUTES) {
  if (!elements.cacheSummary) return;
  elements.cacheSummary.textContent = `Cached quizzes: ${count} of ${maxEntries} (${ttlMinutes} min TTL)`;
}

async function refreshCacheSummary() {
  try {
    const { quizCache } = await chrome.storage.local.get({ quizCache: [] });
    const now = Date.now();
    const activeCount = Array.isArray(quizCache)
      ? quizCache.filter(item => item && item.quiz && (now - (item.createdAt || 0)) <= QUIZ_CACHE_TTL_MS).length
      : 0;
    updateCacheSummaryDisplay(activeCount);
  } catch {
    updateCacheSummaryDisplay(0);
  }
}

async function clearLocalQuizCache() {
  if (elements.clearCacheBtn) {
    elements.clearCacheBtn.disabled = true;
  }

  const finishCleared = () => {
    updateCacheSummaryDisplay(0);
    showCacheStatus('Local quiz cache cleared', 'success');
    if (elements.clearCacheBtn) {
      elements.clearCacheBtn.disabled = false;
    }
  };

  try {
    if (chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        chrome.runtime.sendMessage({ action: 'clearCache' }, async (response) => {
          if (chrome.runtime.lastError || !response || !response.success) {
            await chrome.storage.local.set({ quizCache: [] });
          }
          done();
        });
        // Fallback if no background listener replies in standalone page tests
        setTimeout(async () => {
          if (!settled) {
            await chrome.storage.local.set({ quizCache: [] });
            done();
          }
        }, 150);
      });
    } else {
      await chrome.storage.local.set({ quizCache: [] });
    }
    finishCleared();
  } catch (error) {
    showCacheStatus(`Failed to clear cache: ${error.message}`, 'error');
    if (elements.clearCacheBtn) {
      elements.clearCacheBtn.disabled = false;
    }
  }
}

async function loadSettings() {
  const settings = await chrome.storage.local.get(DEFAULTS);

  // Populate inputs before triggering a single model fetch for the configured Ollama URL
  elements.ollamaUrl.value = settings.ollamaBaseUrl;
  elements.openaiKey.value = settings.openaiKey;
  elements.openaiModel.value = settings.openaiModel;
  elements.anthropicKey.value = settings.anthropicKey;
  elements.anthropicModel.value = settings.anthropicModel;
  elements.maxQuestions.value = settings.maxQuestions;
  elements.maxQuestionsValue.textContent = settings.maxQuestions;

  const difficultyRadio = document.querySelector(
    `input[name="difficulty"][value="${settings.difficulty}"]`
  );
  if (difficultyRadio) difficultyRadio.checked = true;

  activeProvider = settings.provider;
  showProviderSettings(activeProvider, {
    fetchModels: activeProvider === 'ollama',
    selectedModel: settings.ollamaModel,
  });

  await refreshCacheSummary();
}

function readForm() {
  const difficulty = document.querySelector('input[name="difficulty"]:checked')?.value || 'medium';

  const settings = {
    provider: activeProvider,
    ollamaBaseUrl: elements.ollamaUrl.value.trim() || DEFAULTS.ollamaBaseUrl,
    ollamaModel: elements.ollamaModel.value || DEFAULTS.ollamaModel,
    openaiKey: elements.openaiKey.value.trim(),
    openaiModel: elements.openaiModel.value,
    anthropicKey: elements.anthropicKey.value.trim(),
    anthropicModel: elements.anthropicModel.value,
    difficulty,
    maxQuestions: parseInt(elements.maxQuestions.value, 10),
  };

  return settings;
}

async function saveSettings() {
  const settings = readForm();
  await chrome.storage.local.set(settings);
  showStatus('Settings saved', 'success');
}

let connectionSequence = 0;
async function testConnection(event) {
  const button = event.currentTarget;
  const sequence = ++connectionSequence;
  const settings = readForm();
  button.disabled = true;
  showTestResult('Checking model access…', 'loading');
  try {
    // Check the current form without saving or switching the active provider.
    const { LLMProvider } = await import('../lib/llm.js');
    const result = await new LLMProvider(settings).testConnection();
    if (sequence === connectionSequence && settings.provider === activeProvider) {
      showTestResult(result.message, result.success ? 'success' : 'error');
    }
  } catch {
    if (sequence === connectionSequence) showTestResult('Connection check failed.', 'error');
  } finally {
    button.disabled = false;
  }
}

// Provider tab clicks
elements.providerTabs.forEach(tab => {
  tab.addEventListener('click', () => showProviderSettings(tab.dataset.provider));
});

// Refetch models when URL changes
let urlDebounce;
elements.ollamaUrl.addEventListener('input', () => {
  clearTimeout(urlDebounce);
  urlDebounce = setTimeout(() => fetchOllamaModels(), 500);
});

// Slider value display
elements.maxQuestions.addEventListener('input', () => {
  elements.maxQuestionsValue.textContent = elements.maxQuestions.value;
});

// Password visibility toggles
document.querySelectorAll('.toggle-visibility').forEach(btn => {
  btn.addEventListener('click', () => {
    const target = document.getElementById(btn.dataset.target);
    const isPassword = target.type === 'password';
    target.type = isPassword ? 'text' : 'password';
    btn.querySelector('.eye-icon').classList.toggle('hidden', !isPassword);
    btn.querySelector('.eye-off-icon').classList.toggle('hidden', isPassword);
  });
});

// Save button
elements.saveBtn.addEventListener('click', saveSettings);

// Test connection buttons
elements.testOllama.addEventListener('click', testConnection);
elements.testOpenai.addEventListener('click', testConnection);
elements.testAnthropic.addEventListener('click', testConnection);

// Clear local quiz cache button
if (elements.clearCacheBtn) {
  elements.clearCacheBtn.addEventListener('click', clearLocalQuizCache);
}

// Load on open
loadSettings();
