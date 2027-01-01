// QuizMe popup logic

let currentView = 'setup';
let settings = null;
let quiz = null;
let currentQuestion = 0;
let userAnswers = [];
// Practice uses positions in a subset. Quiz data and explanations always use original indices.
let practice = null;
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
  document.getElementById('retry-missed-btn').addEventListener('click', retryMissed);
  document.getElementById('exit-practice-btn').addEventListener('click', backToFullResults);
  document.getElementById('full-results-btn').addEventListener('click', backToFullResults);
  document.getElementById('new-quiz-btn').addEventListener('click', () => startQuiz({ forceRefresh: true }));
  document.getElementById('cancel-generation-btn')?.addEventListener('click', closeQuiz);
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
  document.getElementById('export-deck-btn').addEventListener('click', () => exportStudyDeck());
  document.getElementById('export-missed-btn').addEventListener('click', () => exportStudyDeck(true));
}

// Restore full state from storage on every popup open
async function restoreSession() {
  try {
    const data = await chrome.storage.local.get([
      'provider', 'ollamaBaseUrl', 'ollamaModel',
      'openaiKey', 'openaiModel',
      'anthropicKey', 'anthropicModel',
      'difficulty', 'maxQuestions',
      'quizState', 'quizData', 'quizCurrentQuestion', 'quizUserAnswers', 'quizError', 'quizPractice',
      'quizExplanations', 'quizProvider', 'quizModel',
    ]);
    settings = data;
    quizProvider = data.quizProvider || null;
    quizModel = data.quizModel || null;
    currentDetailedExplanations = Array.isArray(data.quizExplanations) ? data.quizExplanations : null;

    const state = data.quizState || 'idle';

    switch (state) {
      case 'generating':
        showView('loading');
        document.getElementById('loading-text').textContent = 'Generating quiz...';
        waitForQuizReady({ resuming: true });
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
          if (validPractice(data.quizPractice)) {
            practice = data.quizPractice;
            currentQuestion = practice.position;
          }
          if (practice && !practice.completed) showQuizView();
          else showResults();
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
  practice = null;
  currentQuestion = 0;
  userAnswers = [];
  // Mark as in_progress now that they're viewing it
  saveProgress('in_progress');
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
    openai: data.openaiModel || 'gpt-6-luna',
    anthropic: data.anthropicModel || 'claude-sonnet-5-6',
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
function waitForQuizReady({ resuming = false } = {}) {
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
    // A restarted Manifest V3 service worker has lost its in-flight fetch.
    // Check once on reopen and at the two request boundaries. Never replay
    // the page or ask a second model for a result in the background.
    const cancel = document.getElementById('cancel-generation-btn');
    cancel?.classList.remove('hidden');
    function checkWorker() {
      chrome.runtime.sendMessage({ action: 'generationStatus' }, response => {
        if (activeWaitCleanup !== cleanup) return;
        if (chrome.runtime.lastError || !response?.success) {
          handleGenerationState('error', null, 'Unable to check the current quiz. Reopen QuizMe to check again.');
        } else if (!response.data.active && response.data.state === 'generating') {
          handleGenerationState('error', null, 'Quiz generation was interrupted. Choose Try Again to start a new request.');
        }
      });
    }
    const timers = [34000, 65000].map(ms => setTimeout(checkWorker, ms));
    function cleanup() {
      timers.forEach(timer => clearTimeout(timer));
      cancel?.classList.add('hidden');
      chrome.storage.onChanged.removeListener(onChanged);
    }
    activeWaitCleanup = cleanup;
    if (resuming) checkWorker();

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

function activeIndices() {
  return practice ? practice.indices : quiz.questions.map((_, i) => i);
}

function activeAnswers() {
  return practice ? practice.answers : userAnswers;
}

function missedIndices() {
  const answers = activeAnswers();
  return activeIndices().filter((index, position) => answers[position] !== quiz.questions[index].correctIndex);
}

function validPractice(saved) {
  if (!saved || !Array.isArray(saved.indices) || !Array.isArray(saved.answers)) return false;
  const { indices, answers, position, completed } = saved;
  if (!Number.isInteger(position) || position < 0 || position >= indices.length) return false;
  if (typeof completed !== 'boolean' || (completed && position !== indices.length - 1)) return false;
  // The current question may already have a selection when the popup is dismissed.
  if (answers.length !== position + 1 && (completed || answers.length !== position)) return false;
  return indices.every((index, i) => {
    const question = quiz.questions[index];
    if (!Number.isInteger(index) || !question || (i && index <= indices[i - 1])) return false;
    if (userAnswers[index] === question.correctIndex) return false;
    return i >= answers.length || (Number.isInteger(answers[i]) &&
      answers[i] >= 0 && answers[i] < question.options.length);
  });
}

function retryMissed() {
  if (currentView !== 'results' || isRequestingExplanations) return;
  const indices = missedIndices();
  if (!indices.length) return;
  practice = { indices, answers: [] };
  currentQuestion = 0;
  saveProgress('in_progress');
  showQuizView();
}

function backToFullResults() {
  if (!practice) return;
  practice = null;
  chrome.runtime.sendMessage({ action: 'saveProgress', practice: null });
  showResults();
}

function showQuizView() {
  showView('quiz');
  document.getElementById('exit-practice-btn').classList.toggle('hidden', !practice);
  renderQuestion();
}

function renderQuestion() {
  const indices = activeIndices();
  const q = quiz.questions[indices[currentQuestion]];
  const total = indices.length;
  const selected = activeAnswers()[currentQuestion];
  const letters = ['A', 'B', 'C', 'D'];

  const progress = ((currentQuestion) / total) * 100;
  document.getElementById('progress-bar').style.width = `${progress}%`;
  document.getElementById('question-counter').textContent =
    `${practice ? 'Retry · ' : ''}Question ${currentQuestion + 1} of ${total}`;

  document.getElementById('question-text').textContent = q.question;

  const container = document.getElementById('options-container');
  container.textContent = '';

  q.options.forEach((option, i) => {
    const card = document.createElement('button');
    card.className = 'option-card';
    // Restore selection if user already answered this question
    card.setAttribute?.('aria-pressed', String(selected === i));
    if (selected === i) {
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
  nextBtn.disabled = selected === undefined;
  nextBtn.textContent = currentQuestion === total - 1 ? 'Finish' : 'Next';
  document.getElementById('question-text').focus?.();
}

function selectOption(index) {
  if (currentView !== 'quiz') return;
  activeAnswers()[currentQuestion] = index;

  const cards = document.querySelectorAll('.option-card');
  cards.forEach((card, i) => {
    card.classList.toggle('selected', i === index);
    card.setAttribute?.('aria-pressed', String(i === index));
  });

  document.getElementById('next-btn').disabled = false;

  // Persist progress
  saveProgress('in_progress');
}

async function nextQuestion() {
  if (currentView !== 'quiz' || activeAnswers()[currentQuestion] === undefined) return;

  if (currentQuestion < activeIndices().length - 1) {
    currentQuestion++;
    saveProgress('in_progress');
    renderQuestion();
  } else {
    saveProgress('completed');
    if (!practice) {
      // A newly generated quiz may have finished after the popup first read its session.
      try {
        const stored = await chrome.storage.local.get(['quizExplanations', 'quizProvider', 'quizModel']);
        currentDetailedExplanations = Array.isArray(stored.quizExplanations) ? stored.quizExplanations : null;
        if (stored.quizProvider) quizProvider = stored.quizProvider;
        if (stored.quizModel) quizModel = stored.quizModel;
      } catch { /* keep the current explanations */ }
    }
    showResults();
  }
}

function showResults() {
  const total = activeIndices().length;
  const missed = missedIndices().length;
  const correct = total - missed;

  const percent = Math.round((correct / total) * 100);

  document.getElementById('score-text').textContent = `${correct}/${total}`;
  document.getElementById('score-percent').textContent = `${percent}%`;
  const title = document.getElementById('results-title');
  title.textContent = practice ? 'Retry results' : 'Quiz results';
  document.getElementById('missed-count').textContent = missed ? `${missed} missed` : 'All correct!';
  for (const id of ['retry-missed-btn', 'export-missed-btn']) {
    const button = document.getElementById(id);
    button.classList.toggle('hidden', !missed);
    button.disabled = !missed;
  }
  document.getElementById('full-results-btn').classList.toggle('hidden', !practice);
  document.getElementById('redo-btn').classList.toggle('hidden', Boolean(practice));
  document.getElementById('detailed-explanations-btn').classList.toggle('hidden', Boolean(practice));

  const circle = document.getElementById('score-circle');
  circle.className = 'score-circle';
  if (percent >= 80) {
    // default green styling
  } else if (percent >= 60) {
    circle.classList.add('score-warning');
  } else {
    circle.classList.add('score-error');
  }

  renderResultsList(currentDetailedExplanations);

  const hasDetailed = Array.isArray(currentDetailedExplanations) && currentDetailedExplanations.length > 0;
  updateExplanationsUI({
    loading: false,
    loaded: hasDetailed,
    statusText: hasDetailed && !practice ? 'Detailed explanations loaded.' : '',
    statusType: hasDetailed ? 'success' : '',
  });
  updateExportUI({
    enabled: Boolean(quiz && Array.isArray(quiz.questions) && quiz.questions.length > 0),
    statusText: '',
    statusType: '',
  });

  document.getElementById('progress-bar').style.width = '100%';
  showView('results');
  title.focus?.();
}

function renderResultsList(detailedExplanations) {
  const list = document.getElementById('results-list');
  list.textContent = '';
  list.scrollTop = 0;

  const answers = activeAnswers();
  activeIndices().forEach((i, position) => {
    const q = quiz.questions[i];
    const isCorrect = answers[position] === q.correctIndex;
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
      yourAnswer.textContent = `Your answer: ${q.options[answers[position]] || 'No answer'}`;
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
  document.getElementById('retry-missed-btn').disabled = loading || !missedIndices().length;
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
  if (practice || isRequestingExplanations || !quiz || !Array.isArray(quiz.questions)) return;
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

function buildStudyDeckPayload(quizData, detailedExplanations, indices) {
  const sourceQuestions = quizData && Array.isArray(quizData.questions) ? quizData.questions : [];
  const selected = indices ?? sourceQuestions.map((_, i) => i);
  const questions = selected.map(i => {
    const q = sourceQuestions[i];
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

function exportStudyDeck(missedOnly = false) {
  if (currentView !== 'results') return;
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
    const indices = missedOnly ? missedIndices() : undefined;
    if (missedOnly && !indices.length) return;
    const deck = buildStudyDeckPayload(quiz, currentDetailedExplanations, indices);
    const json = JSON.stringify(deck, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    objectUrl = URL.createObjectURL(blob);

    link = document.createElement('a');
    link.href = objectUrl;
    link.download = missedOnly ? 'quizme-missed-deck.json' : 'quizme-study-deck.json';
    if (link.style) link.style.display = 'none';
    if (document.body && typeof document.body.appendChild === 'function') {
      document.body.appendChild(link);
    }
    link.click();

    const count = deck.questions.length;
    updateExportUI({
      enabled: true,
      statusText: `${missedOnly ? 'Missed deck' : 'Study deck'} exported (${count} ${count === 1 ? 'question' : 'questions'}).`,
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
  cancelExplanationsRequest({ silent: true });
  practice = null;
  currentQuestion = 0;
  userAnswers = [];
  saveProgress('in_progress');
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

function saveProgress(state) {
  if (practice) {
    // Leave quizState completed and the original answers intact throughout practice.
    chrome.runtime.sendMessage({
      action: 'saveProgress',
      practice: {
        indices: practice.indices,
        answers: [...practice.answers],
        position: currentQuestion,
        completed: state === 'completed',
      },
    });
    return;
  }
  chrome.runtime.sendMessage({
    action: 'saveProgress',
    state,
    currentQuestion,
    userAnswers: [...userAnswers],
    practice: null,
  });
}
