const QUIZ_PROMPT_TEMPLATE = `You are a quiz generator. Based on the following text, generate exactly {count} multiple choice questions that test understanding of the KEY CONCEPTS and IMPORTANT FACTS in the text.

IMPORTANT RULES:
- Focus ONLY on substantive, educational content
- IGNORE any advertisements, promotional content, navigation text, or irrelevant information
- Difficulty level: {difficulty}
- Each question should have exactly 4 options (A, B, C, D)
- Only one correct answer per question
- Include a clear, concise explanation for why the correct answer is right
- Questions should test comprehension, not trivial details

Respond with ONLY a JSON object in this exact format:
{
  "questions": [
    {
      "question": "What is...?",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctIndex": 0,
      "explanation": "Brief explanation of why this is correct"
    }
  ]
}

TEXT TO QUIZ ON:
{text}`;

const SYSTEM_PROMPT = 'You are a quiz generator that creates multiple choice questions from text. Always respond with valid JSON only.';

const DIFFICULTY_GUIDANCE = {
  easy: 'easy (focus on clear recall and core definitions)',
  medium: 'medium (focus on conceptual understanding and relationships)',
  hard: 'hard (focus on deeper analysis, nuance, and application)',
};

const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
const DEFAULT_TEST_TIMEOUT_MS = 10000;

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
  const externalSignal = options.signal;
  if (externalSignal && externalSignal.aborted) {
    const err = new Error('Request cancelled');
    err.name = 'AbortError';
    throw err;
  }

  if (typeof AbortController === 'undefined' || (!timeoutMs && !externalSignal)) {
    return fetch(url, options);
  }

  const controller = new AbortController();
  let timedOut = false;
  let timer = null;

  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error && error.name === 'AbortError') {
      if (timedOut) {
        throw new Error(`Request timed out after ${timeoutMs}ms`);
      }
      const cancelledErr = new Error('Request cancelled');
      cancelledErr.name = 'AbortError';
      throw cancelledErr;
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

function parseQuizJSON(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Failed to parse quiz response as JSON');
  }

  try {
    return JSON.parse(raw);
  } catch {
    // Try extracting JSON from markdown code blocks
    const codeBlockMatch = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (codeBlockMatch) {
      try {
        return JSON.parse(codeBlockMatch[1].trim());
      } catch {
        // Fall through to object extraction
      }
    }

    // Try extracting the outermost JSON object when surrounded by prose
    const firstBrace = raw.indexOf('{');
    const lastBrace = raw.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(raw.slice(firstBrace, lastBrace + 1));
      } catch {
        // Fall through to throw
      }
    }

    throw new Error('Failed to parse quiz response as JSON');
  }
}

function validateQuizPayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.questions) || parsed.questions.length === 0) {
    throw new Error('Quiz response did not contain any valid questions');
  }

  const questions = parsed.questions.map((item, idx) => {
    if (!item || typeof item !== 'object') {
      throw new Error(`Invalid question at index ${idx}`);
    }
    const question = typeof item.question === 'string' ? item.question.trim() : '';
    const options = Array.isArray(item.options)
      ? item.options.map(opt => (typeof opt === 'string' ? opt.trim() : String(opt ?? '').trim()))
      : [];
    const correctIndex = Number.isInteger(item.correctIndex) ? item.correctIndex : -1;
    const explanation = typeof item.explanation === 'string' ? item.explanation.trim() : '';

    if (!question || options.length < 2 || options.some(option => !option) || correctIndex < 0 || correctIndex >= options.length) {
      throw new Error(`Invalid question structure at index ${idx}`);
    }

    return {
      question,
      options,
      correctIndex,
      explanation,
    };
  });

  return { questions };
}

function validateExplanationsPayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.explanations) || parsed.explanations.length === 0) {
    throw new Error('Explanation response did not contain any valid explanations');
  }
  const explanations = parsed.explanations.map(item => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()));
  if (explanations.every(text => !text)) {
    throw new Error('Explanation response contained only empty explanations');
  }
  return { explanations };
}

function buildQuizPrompt(text, questionCount, difficulty = 'medium') {
  const normalizedDifficulty = DIFFICULTY_GUIDANCE[difficulty] || DIFFICULTY_GUIDANCE.medium;
  return QUIZ_PROMPT_TEMPLATE
    .replace('{count}', () => String(questionCount))
    .replace('{difficulty}', () => normalizedDifficulty)
    .replace('{text}', () => String(text));
}

async function generateWithOllama(settings, prompt, signal) {
  const baseUrl = settings.ollamaBaseUrl || 'http://localhost:11434';
  const timeoutMs = settings.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const response = await fetchWithTimeout(`${baseUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({
      model: settings.ollamaModel,
      prompt,
      stream: false,
    }),
  }, timeoutMs);

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`Ollama request failed (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  return data.response;
}

async function generateWithOpenAI(settings, systemPrompt, userPrompt, signal) {
  const timeoutMs = settings.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const response = await fetchWithTimeout('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${settings.openaiKey}`,
      'Content-Type': 'application/json',
    },
    signal,
    body: JSON.stringify({
      model: settings.openaiModel,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.7,
      response_format: { type: 'json_object' },
    }),
  }, timeoutMs);

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`OpenAI request failed (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  return data.choices[0].message.content;
}

async function generateWithAnthropic(settings, systemPrompt, userPrompt, signal) {
  const timeoutMs = settings.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const response = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': settings.anthropicKey,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    signal,
    body: JSON.stringify({
      model: settings.anthropicModel,
      max_tokens: 4096,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    }),
  }, timeoutMs);

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`Anthropic request failed (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  return data.content[0].text;
}

const EXPLANATION_PROMPT_TEMPLATE = `You are an expert educator. For each of the following quiz questions, write a detailed explanation that helps the reader deeply understand the topic. Go beyond just stating the correct answer — explain the underlying concept, why the other options are wrong, and provide any helpful context from the source text.

QUESTIONS:
{questions}

SOURCE TEXT:
{text}

Respond with ONLY a JSON object in this exact format:
{
  "explanations": [
    "Detailed explanation for question 1...",
    "Detailed explanation for question 2...",
    ...
  ]
}`;

const EXPLANATION_SYSTEM_PROMPT = 'You are an expert educator that writes clear, detailed explanations. Always respond with valid JSON only.';

class LLMProvider {
  constructor(settings) {
    this.settings = settings;
    this.provider = settings.provider || 'ollama';
  }

  async generateQuiz(text, questionCount, options = {}) {
    const difficulty = options.difficulty || this.settings.difficulty || 'medium';
    const signal = options.signal;
    const prompt = buildQuizPrompt(text, questionCount, difficulty);
    let raw;

    switch (this.provider) {
      case 'ollama':
        raw = await generateWithOllama(this.settings, prompt, signal);
        break;
      case 'openai':
        raw = await generateWithOpenAI(this.settings, SYSTEM_PROMPT, prompt, signal);
        break;
      case 'anthropic':
        raw = await generateWithAnthropic(this.settings, SYSTEM_PROMPT, prompt, signal);
        break;
      default:
        throw new Error(`Unknown provider: ${this.provider}`);
    }

    return validateQuizPayload(parseQuizJSON(raw));
  }

  async generateExplanations(text, questions, options = {}) {
    const signal = options.signal;
    const questionsFormatted = questions.map((q, i) => {
      const letters = ['A', 'B', 'C', 'D'];
      const optionsList = q.options.map((opt, j) => `  ${letters[j]}) ${opt}`).join('\n');
      return `${i + 1}. ${q.question}\n${optionsList}\n   Correct: ${letters[q.correctIndex]}`;
    }).join('\n\n');

    const prompt = EXPLANATION_PROMPT_TEMPLATE
      .replace('{questions}', () => questionsFormatted)
      .replace('{text}', () => String(text));

    let raw;
    switch (this.provider) {
      case 'ollama':
        raw = await generateWithOllama(this.settings, prompt, signal);
        break;
      case 'openai':
        raw = await generateWithOpenAI(this.settings, EXPLANATION_SYSTEM_PROMPT, prompt, signal);
        break;
      case 'anthropic':
        raw = await generateWithAnthropic(this.settings, EXPLANATION_SYSTEM_PROMPT, prompt, signal);
        break;
      default:
        throw new Error(`Unknown provider: ${this.provider}`);
    }

    return validateExplanationsPayload(parseQuizJSON(raw));
  }

  async testConnection() {
    const timeoutMs = this.settings.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;
    try {
      switch (this.provider) {
        case 'ollama': {
          const baseUrl = this.settings.ollamaBaseUrl || 'http://localhost:11434';
          const response = await fetchWithTimeout(`${baseUrl}/api/tags`, {}, timeoutMs);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = await response.json();
          const modelNames = (data.models || []).map(m => m.name);
          return {
            success: true,
            message: `Connected to Ollama. Available models: ${modelNames.join(', ') || 'none'}`,
          };
        }
        case 'openai': {
          if (!this.settings.openaiKey) {
            return { success: false, message: 'OpenAI API key is not set' };
          }
          const response = await fetchWithTimeout('https://api.openai.com/v1/models', {
            headers: { 'Authorization': `Bearer ${this.settings.openaiKey}` },
          }, timeoutMs);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return { success: true, message: 'Connected to OpenAI successfully' };
        }
        case 'anthropic': {
          if (!this.settings.anthropicKey) {
            return { success: false, message: 'Anthropic API key is not set' };
          }
          // Anthropic doesn't have a lightweight endpoint, so send a minimal request
          const response = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: {
              'x-api-key': this.settings.anthropicKey,
              'anthropic-version': '2023-06-01',
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model: this.settings.anthropicModel || 'claude-sonnet-4-5-20250929',
              max_tokens: 10,
              messages: [{ role: 'user', content: 'Hi' }],
            }),
          }, timeoutMs);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return { success: true, message: 'Connected to Anthropic successfully' };
        }
        default:
          return { success: false, message: `Unknown provider: ${this.provider}` };
      }
    } catch (error) {
      return { success: false, message: `Connection failed: ${error.message}` };
    }
  }
}

export { LLMProvider, buildQuizPrompt, parseQuizJSON, validateQuizPayload, validateExplanationsPayload };
export default LLMProvider;
