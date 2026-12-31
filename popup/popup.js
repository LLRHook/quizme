// QuizMe popup logic

let currentView = 'setup';
let settings = null;
let quiz = null;
let currentQuestion = 0;
let userAnswers = [];
let isRequestingQuiz = false;
let isRequestingExplanations = false;
let explanationRequestSeq = 0;
let activeWaitCleanup = null;
let quizProvider = null;
let quizModel = null;
let currentDetailedExplanations = null;

// DOM references
const views = {
  setup: document.getElementById('setup-view'),
  ready: document.getElementById('ready-view'),
  loading: document.getElementById('loading-view'),
  quiz: document.getElementById('quiz-view'),
  results: document.getElementById('results-view'),
  error: document.getElementById('error-view'),
};

document.addEventListener('DOMContentLoaded', init);
window.addEventListener('unload', () => {
  stopWaitingForQuizReady();
  cancelExplanationsRequest({ silent: true });
});

async function init() {
  bindEvents();
  await restoreSession();
}

function bindEvents() {
  document.getElementById('open-settings-btn').addEventListener('click', openSettings);
  document.getElementById('settings-gear').addEventListener('click', openSettings);
  document.getElementById('quiz-me-btn').addEventListener('click', () => startQuiz({ forceRefresh: false }));
  document.getElementById('next-btn').addEventListener('click', nextQuestion);
  document.getElementById('redo-btn').addEventListener('click', redoQuiz);
  document.getElementById('new-quiz-btn').addEventListener('click', () => startQuiz({ forceRefresh: true }));
  document.getElementById('close-btn').addEventListener('click', closeQuiz);
  document.getElementById('try-again-btn').addEventListener('click', () => startQuiz({ forceRefresh: false }));
  document.getElementById('error-settings-btn').addEventListener('click', openSettings);

  const detailedBtn = document.getElementById('detailed-explanations-btn');
  if (detailedBtn) {
    detailedBtn.addEventListener('click', requestDetailedExplanations);
  }
  const cancelBtn = document.getElementById('cancel-explanations-btn');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => cancelExplanationsRequest());
  }
  const exportBtn = document.getElementById('export-deck-btn');
  if (exportBtn) {
    exportBtn.addEventListener('click', exportStudyDeck);
  }
}

// Restore full state from storage on every popup open
async function restoreSession() {
  try {
    const data = await chrome.storage.local.get([
      'provider', 'ollamaBaseUrl', 'ollamaModel',
      'openaiKey', 'openaiModel',
      'anthropicKey', 'anthropicModel',
      'difficulty', 'maxQuestions',
      'quizState', 'quizData', 'quizCurrentQuestion', 'quizUserAnswers', 'quizError',
      'quizExplanations', 'quizProvider', 'quizModel',
    ]);
    settings = data;
    quizProvider = data.quizProvider || null;
    quizModel = data.quizModel || null;

    const state = data.quizState || 'idle';

    switch (state) {
      case 'generating':
        showView('loading');
        document.getElementById('loading-text').textContent = 'Generating quiz...';
        waitForQuizReady();
        break;

      case 'ready':
        enterReadyQuiz(data.quizData);
        break;

      case 'in_progress':
        quiz = data.quizData;
        currentQuestion = data.quizCurrentQuestion || 0;
        userAnswers = data.quizUserAnswers || [];
        if (quiz && quiz.questions) {
          showQuizView();
        } else {
          showReadyOrSetup(data);
        }
        break;

      case 'completed':
        quiz = data.quizData;
        userAnswers = data.quizUserAnswers || [];
        if (quiz && quiz.questions) {
          showResults();
        } else {
          showReadyOrSetup(data);
        }
        break;

      case 'error':
        showError(data.quizError || 'Something went wrong');
        break;

      default:
        showReadyOrSetup(data);
        break;
    }
  } catch (err) {
    showView('setup');
  }
}

function enterReadyQuiz(quizData) {
  if (!quizData || !Array.isArray(quizData.questions) || quizData.questions.length === 0) {
    showError('Quiz data is unavailable');
    return;
  }
  quiz = quizData;
  currentQuestion = 0;
  userAnswers = [];
  // Mark as in_progress now that they're viewing it
  saveProgress('in_progress', 0, []);
  showQuizView();
}

function showReadyOrSetup(data) {
  if (isConfigured(data)) {
    updateProviderInfo(data);
    showView('ready');
  } else {
    showView('setup');
  }
}

function isConfigured(data) {
  if (!data.provider) return false;
  if (data.provider === 'ollama') return true;
  if (data.provider === 'openai') return !!data.openaiKey;
  if (data.provider === 'anthropic') return !!data.anthropicKey;
  return false;
}

function updateProviderInfo(data) {
  const providerNames = { ollama: 'Ollama', openai: 'OpenAI', anthropic: 'Anthropic' };
  const modelMap = {
    ollama: data.ollamaModel || 'llama3',
    openai: data.openaiModel || 'gpt-4o-mini',
    anthropic: data.anthropicModel || 'claude-sonnet-4-5-20250929',
  };
  const name = providerNames[data.provider] || data.provider;
  const model = modelMap[data.provider] || '';
  document.getElementById('provider-info').textContent = `Using: ${name} (${model})`;
}

function showView(name) {
  for (const [key, el] of Object.entries(views)) {
    el.classList.toggle('hidden', key !== name);
  }
  currentView = name;
}

function openSettings() {
  chrome.runtime.openOptionsPage();
}

function setGenerateButtonsDisabled(disabled) {
  const ids = ['quiz-me-btn', 'new-quiz-btn', 'try-again-btn'];
  for (const id of ids) {
    const btn = document.getElementById(id);
    if (btn) btn.disabled = disabled;
  }
}

function stopWaitingForQuizReady() {
  if (activeWaitCleanup) {
    activeWaitCleanup();
    activeWaitCleanup = null;
  }
}

function handleGenerationState(state, quizData, quizError) {
  if (state === 'ready') {
    stopWaitingForQuizReady();
    isRequestingQuiz = false;
    setGenerateButtonsDisabled(false);
    enterReadyQuiz(quizData);
    return true;
  }
  if (state === 'error') {
    stopWaitingForQuizReady();
    isRequestingQuiz = false;
    setGenerateButtonsDisabled(false);
    showError(quizError || 'Quiz generation failed');
    return true;
  }
  if (state === 'idle') {
    stopWaitingForQuizReady();
    isRequestingQuiz = false;
    setGenerateButtonsDisabled(false);
    showReadyOrSetup(settings || {});
    return true;
  }
  return false;
}

// Event-driven wait for background generation via chrome.storage.onChanged
// (avoids repeated 1-second storage polling reads)
function waitForQuizReady() {
  stopWaitingForQuizReady();

  if (chrome.storage && chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
    const onChanged = async (changes, areaName) => {
      if (areaName !== 'local') return;
      if (!changes.quizState && !changes.quizData && !changes.quizError) return;

      const nextState = changes.quizState ? changes.quizState.newValue : undefined;
      if (nextState === 'ready') {
        if (changes.quizData && changes.quizData.newValue) {
          handleGenerationState('ready', changes.quizData.newValue, null);
        } else {
          const data = await chrome.storage.local.get(['quizState', 'quizData', 'quizError']);
          handleGenerationState(data.quizState, data.quizData, data.quizError);
        }
      } else if (nextState === 'error') {
        const errMsg = changes.quizError ? changes.quizError.newValue : 'Quiz generation failed';
        handleGenerationState('error', null, errMsg);
      } else if (nextState === 'idle') {
        handleGenerationState('idle', null, null);
      }
    };

    chrome.storage.onChanged.addListener(onChanged);
    activeWaitCleanup = () => {
      chrome.storage.onChanged.removeListener(onChanged);
    };

    // Single immediate check in case generation already finished before listener attached
    chrome.storage.local.get(['quizState', 'quizData', 'quizError']).then((data) => {
      handleGenerationState(data.quizState, data.quizData, data.quizError);
    }).catch(() => {});
    return;
  }

  // Fallback for environments without chrome.storage.onChanged
  const interval = setInterval(async () => {
    const data = await chrome.storage.local.get(['quizState', 'quizData', 'quizError']);
    handleGenerationState(data.quizState, data.quizData, data.quizError);
  }, 1000);
  activeWaitCleanup = () => clearInterval(interval);
}

function startQuiz(options = {}) {
  if (isRequestingQuiz) return;
  cancelExplanationsRequest({ silent: true });
  currentDetailedExplanations = null;
  isRequestingQuiz = true;
  setGenerateButtonsDisabled(true);

  showView('loading');
  const loadingText = document.getElementById('loading-text');
  loadingText.textContent = 'Reading page content...';

  const message = { action: 'generateQuiz' };
  if (options && options.forceRefresh) {
    message.forceRefresh = true;
  }

  chrome.runtime.sendMessage(message, async (response) => {
    if (chrome.runtime.lastError) {
      isRequestingQuiz = false;
      setGenerateButtonsDisabled(false);
      showError(chrome.runtime.lastError.message || 'Failed to connect to background service');
      return;
    }

    if (response && response.success) {
      if (response.data && response.data.state === 'ready') {
        const data = await chrome.storage.local.get(['quizData']);
        isRequestingQuiz = false;
        setGenerateButtonsDisabled(false);
        enterReadyQuiz(data.quizData);
        return;
      }

      // Background accepted the request and is generating
      loadingText.textContent = 'Generating quiz...';
      waitForQuizReady();
    } else {
      isRequestingQuiz = false;
      setGenerateButtonsDisabled(false);
      showError((response && response.error) || 'Failed to generate quiz');
    }
  });
}

function showQuizView() {
  showView('quiz');
  renderQuestion();
}

function renderQuestion() {
  const q = quiz.questions[currentQuestion];
  const total = quiz.questions.length;
  const letters = ['A', 'B', 'C', 'D'];

  const progress = ((currentQuestion) / total) * 100;
  document.getElementById('progress-bar').style.width = `${progress}%`;
  document.getElementById('question-counter').textContent = `Question ${currentQuestion + 1} of ${total}`;

  document.getElementById('question-text').textContent = q.question;

  const container = document.getElementById('options-container');
  container.textContent = '';

  q.options.forEach((option, i) => {
    const card = document.createElement('button');
    card.className = 'option-card';
    // Restore selection if user already answered this question
    if (userAnswers[currentQuestion] === i) {
      card.classList.add('selected');
    }

    const letterSpan = document.createElement('span');
    letterSpan.className = 'option-letter';
    letterSpan.textContent = letters[i] || String(i + 1);

    const textSpan = document.createElement('span');
    textSpan.className = 'option-text';
    textSpan.textContent = option;

    card.appendChild(letterSpan);
    card.appendChild(textSpan);
    card.addEventListener('click', () => selectOption(i));
    container.appendChild(card);
  });

  const nextBtn = document.getElementById('next-btn');
  nextBtn.disabled = userAnswers[currentQuestion] === undefined;
  nextBtn.textContent = currentQuestion === total - 1 ? 'Finish' : 'Next';
}

function selectOption(index) {
  userAnswers[currentQuestion] = index;

  const cards = document.querySelectorAll('.option-card');
  cards.forEach((card, i) => {
    card.classList.toggle('selected', i === index);
  });

  document.getElementById('next-btn').disabled = false;

  // Persist progress
  saveProgress('in_progress', currentQuestion, [...userAnswers]);
}

function nextQuestion() {
  if (userAnswers[currentQuestion] === undefined) return;

  if (currentQuestion < quiz.questions.length - 1) {
    currentQuestion++;
    saveProgress('in_progress', currentQuestion, [...userAnswers]);
    renderQuestion();
  } else {
    saveProgress('completed', currentQuestion, [...userAnswers]);
    showResults();
  }
}

async function showResults() {
  const total = quiz.questions.length;
  let correct = 0;

  quiz.questions.forEach((q, i) => {
    if (userAnswers[i] === q.correctIndex) {
      correct++;
    }
  });

  const percent = Math.round((correct / total) * 100);

  document.getElementById('score-text').textContent = `${correct}/${total}`;
  document.getElementById('score-percent').textContent = `${percent}%`;

  const circle = document.getElementById('score-circle');
  circle.className = 'score-circle';
  if (percent >= 80) {
    // default green styling
  } else if (percent >= 60) {
    circle.classList.add('score-warning');
  } else {
    circle.classList.add('score-error');
  }

  // Fetch detailed explanations and pinned provider/model from storage if available
  let detailedExplanations = null;
  try {
    const stored = await chrome.storage.local.get(['quizExplanations', 'quizProvider', 'quizModel']);
    detailedExplanations = stored.quizExplanations;
    if (stored.quizProvider) quizProvider = stored.quizProvider;
    if (stored.quizModel) quizModel = stored.quizModel;
  } catch { /* use fallback */ }

  currentDetailedExplanations = Array.isArray(detailedExplanations) ? detailedExplanations : null;
  renderResultsList(currentDetailedExplanations);

  const hasDetailed = Array.isArray(currentDetailedExplanations) && currentDetailedExplanations.length > 0;
  updateExplanationsUI({
    loading: false,
    loaded: hasDetailed,
    statusText: hasDetailed ? 'Detailed explanations loaded.' : '',
    statusType: hasDetailed ? 'success' : '',
  });
  updateExportUI({
    enabled: Boolean(quiz && Array.isArray(quiz.questions) && quiz.questions.length > 0),
    statusText: '',
    statusType: '',
  });

  document.getElementById('progress-bar').style.width = '100%';
  showView('results');
}

function renderResultsList(detailedExplanations) {
  const list = document.getElementById('results-list');
  list.textContent = '';

  quiz.questions.forEach((q, i) => {
    const isCorrect = userAnswers[i] === q.correctIndex;
    const item = document.createElement('div');
    item.className = `result-item ${isCorrect ? 'result-correct' : 'result-incorrect'}`;

    const header = document.createElement('div');
    header.className = 'result-item-header';

    const icon = document.createElement('span');
    icon.className = 'result-icon';
    icon.textContent = isCorrect ? '\u2705' : '\u274C';

    const questionEl = document.createElement('span');
    questionEl.className = 'result-question';
    questionEl.textContent = q.question;

    header.appendChild(icon);
    header.appendChild(questionEl);
    item.appendChild(header);

    const detail = document.createElement('div');
    detail.className = 'result-detail';

    if (!isCorrect) {
      const yourAnswer = document.createElement('span');
      yourAnswer.className = 'your-answer';
      yourAnswer.textContent = `Your answer: ${q.options[userAnswers[i]] || 'No answer'}`;
      detail.appendChild(yourAnswer);
      detail.appendChild(document.createElement('br'));
    }

    const correctAnswer = document.createElement('span');
    correctAnswer.className = 'correct-answer';
    correctAnswer.textContent = `Correct: ${q.options[q.correctIndex]}`;
    detail.appendChild(correctAnswer);
    item.appendChild(detail);

    // Use detailed explanation if available, always preserving brief explanation as fallback
    const detailedText = Array.isArray(detailedExplanations) ? detailedExplanations[i] : '';
    const explanation = (typeof detailedText === 'string' && detailedText.trim()) || q.explanation || '';
    if (explanation) {
      const explanationEl = document.createElement('div');
      explanationEl.className = 'result-explanation';
      explanationEl.textContent = explanation;
      item.appendChild(explanationEl);
    }

    list.appendChild(item);
  });
}

function updateExplanationsUI({ loading = false, loaded = false, statusText = '', statusType = '', retry = false } = {}) {
  const btn = document.getElementById('detailed-explanations-btn');
  const cancelBtn = document.getElementById('cancel-explanations-btn');
  const statusEl = document.getElementById('explanations-status');

  if (btn) {
    btn.disabled = loading || loaded;
    if (typeof btn.setAttribute === 'function') {
      btn.setAttribute('aria-busy', loading ? 'true' : 'false');
    }
    if (loading) {
      btn.textContent = 'Generating explanations...';
    } else if (loaded) {
      btn.textContent = 'Detailed Explanations Loaded';
    } else if (retry) {
      btn.textContent = 'Retry Detailed Explanations';
    } else {
      btn.textContent = 'Detailed Explanations';
    }
  }

  if (cancelBtn) {
    cancelBtn.classList.toggle('hidden', !loading);
    cancelBtn.disabled = !loading;
  }

  if (statusEl) {
    if (statusText) {
      statusEl.textContent = statusText;
      statusEl.className = statusType ? `explanations-status ${statusType}` : 'explanations-status';
      statusEl.classList.remove('hidden');
      if (typeof statusEl.setAttribute === 'function') {
        statusEl.setAttribute('role', statusType === 'error' ? 'alert' : 'status');
      }
    } else {
      statusEl.textContent = '';
      statusEl.className = 'explanations-status hidden';
      if (typeof statusEl.setAttribute === 'function') {
        statusEl.setAttribute('role', 'status');
      }
    }
  }
}

function requestDetailedExplanations() {
  if (isRequestingExplanations || !quiz || !Array.isArray(quiz.questions)) return;
  isRequestingExplanations = true;
  const seq = ++explanationRequestSeq;

  updateExplanationsUI({
    loading: true,
    loaded: false,
    statusText: 'Generating detailed explanations...',
    statusType: 'loading',
  });

  const payload = { action: 'generateExplanations' };
  if (quizProvider) {
    payload.expectedProvider = quizProvider;
  }
  if (quizModel) {
    payload.expectedModel = quizModel;
  }

  chrome.runtime.sendMessage(payload, (response) => {
    if (seq !== explanationRequestSeq) return;
    isRequestingExplanations = false;

    if (chrome.runtime.lastError) {
      updateExplanationsUI({
        loading: false,
        loaded: false,
        retry: true,
        statusText: `Could not reach background worker: ${chrome.runtime.lastError.message}. Showing brief explanations.`,
        statusType: 'error',
      });
      return;
    }

    if (response && response.success && response.data && Array.isArray(response.data.explanations)) {
      currentDetailedExplanations = response.data.explanations;
      renderResultsList(currentDetailedExplanations);
      updateExplanationsUI({
        loading: false,
        loaded: true,
        statusText: 'Detailed explanations loaded.',
        statusType: 'success',
      });
      return;
    }

    if (response && (response.cancelled || response.code === 'CANCELLED')) {
      updateExplanationsUI({
        loading: false,
        loaded: false,
        statusText: 'Detailed explanations cancelled. Showing brief explanations.',
        statusType: '',
      });
      return;
    }

    const errMsg = (response && response.error) || 'Failed to generate detailed explanations.';
    updateExplanationsUI({
      loading: false,
      loaded: false,
      retry: true,
      statusText: `${errMsg} Showing brief explanations.`,
      statusType: 'error',
    });
  });
}

function cancelExplanationsRequest({ silent = false } = {}) {
  if (!isRequestingExplanations) return;
  isRequestingExplanations = false;
  explanationRequestSeq += 1;

  try {
    chrome.runtime.sendMessage({ action: 'cancelExplanations' }, () => {});
  } catch {
    // ignore errors when popup is unloading
  }

  if (!silent) {
    updateExplanationsUI({
      loading: false,
      loaded: false,
      statusText: 'Detailed explanations cancelled. Showing brief explanations.',
      statusType: '',
    });
  }
}

function updateExportUI({ enabled = true, statusText = '', statusType = '' } = {}) {
  const exportBtn = document.getElementById('export-deck-btn');
  const exportStatus = document.getElementById('export-status');

  if (exportBtn) {
    exportBtn.disabled = !enabled;
  }
  if (exportStatus) {
    if (statusText) {
      exportStatus.textContent = statusText;
      exportStatus.className = statusType ? `explanations-status ${statusType}` : 'explanations-status';
      exportStatus.classList.remove('hidden');
      if (typeof exportStatus.setAttribute === 'function') {
        exportStatus.setAttribute('role', statusType === 'error' ? 'alert' : 'status');
      }
    } else {
      exportStatus.textContent = '';
      exportStatus.className = 'explanations-status hidden';
      if (typeof exportStatus.setAttribute === 'function') {
        exportStatus.setAttribute('role', 'status');
      }
    }
  }
}

function buildStudyDeckPayload(quizData, detailedExplanations) {
  const sourceQuestions = quizData && Array.isArray(quizData.questions) ? quizData.questions : [];
  const questions = sourceQuestions.map((q, i) => {
    const question = typeof q.question === 'string' ? q.question.trim() : '';
    const options = Array.isArray(q.options)
      ? q.options.map(option => String(option ?? '').trim().replace(/\s+/g, ' ')) : [];
    if (!question || options.length !== 4 || options.some(option => !option) ||
        new Set(options.map(option => option.toLowerCase())).size !== 4 ||
        !Number.isInteger(q.correctIndex) || q.correctIndex < 0 || q.correctIndex >= options.length) {
      throw new Error(`Question ${i + 1} needs four distinct options and a valid correct answer`);
    }
    const detailed = Array.isArray(detailedExplanations) ? detailedExplanations[i] : '';
    const short = typeof q.explanation === 'string' ? q.explanation.trim() : '';
    const explanation = (typeof detailed === 'string' && detailed.trim())
      ? detailed.trim()
      : short || `Correct answer: ${options[q.correctIndex]}`;
    return { question, options, correct_index: q.correctIndex, explanation };
  });
  return { questions };
}

function exportStudyDeck() {
  if (!quiz || !Array.isArray(quiz.questions) || quiz.questions.length === 0) {
    updateExportUI({
      enabled: false,
      statusText: 'No completed quiz available to export.',
      statusType: 'error',
    });
    return;
  }

  let objectUrl = null;
  let link = null;
  try {
    const deck = buildStudyDeckPayload(quiz, currentDetailedExplanations);
    const json = JSON.stringify(deck, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    objectUrl = URL.createObjectURL(blob);

    link = document.createElement('a');
    link.href = objectUrl;
    link.download = 'quizme-study-deck.json';
    if (link.style) link.style.display = 'none';
    if (document.body && typeof document.body.appendChild === 'function') {
      document.body.appendChild(link);
    }
    link.click();

    updateExportUI({
      enabled: true,
      statusText: `Study deck exported (${deck.questions.length} questions).`,
      statusType: 'success',
    });
  } catch (error) {
    updateExportUI({
      enabled: true,
      statusText: `Could not export study deck: ${error.message || 'export failed'}.`,
      statusType: 'error',
    });
  } finally {
    if (link && typeof link.remove === 'function') {
      link.remove();
    }
    if (objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      const toRevoke = objectUrl;
      setTimeout(() => {
        try {
          URL.revokeObjectURL(toRevoke);
        } catch {
          // ignore revoke errors
        }
      }, 0);
    }
  }
}

function redoQuiz() {
  currentQuestion = 0;
  userAnswers = [];
  saveProgress('in_progress', 0, []);
  showQuizView();
}

function closeQuiz() {
  stopWaitingForQuizReady();
  cancelExplanationsRequest({ silent: true });
  currentDetailedExplanations = null;
  isRequestingQuiz = false;
  setGenerateButtonsDisabled(false);
  // Clear quiz session so next open shows ready view
  chrome.runtime.sendMessage({ action: 'clearQuiz' }, () => {
    window.close();
  });
}

function showError(message) {
  document.getElementById('error-message').textContent = message;
  showView('error');
}

function saveProgress(state, question, answers) {
  chrome.runtime.sendMessage({
    action: 'saveProgress',
    state,
    currentQuestion: question,
    userAnswers: answers,
  });
}
