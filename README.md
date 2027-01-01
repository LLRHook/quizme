# QuizMe

Generate a multiple-choice quiz in Chrome or practice a saved deck offline. **Daily review** runs in a full browser tab and also comes as a single HTML file. It needs no provider, API key or extension.

## Try daily review

Open `review/index.html` or double-click `dist/quizme-review.html` after [packaging](DISTRIBUTION.md). The four sample questions refer to a short fictional passage. Read the passage, choose an option with 1–4, and press Enter. **Open deck** accepts JSON from this extension or [langchain-quiz](https://github.com/LLRHook/langchain-quiz).

- In the popup choose **Open daily review**, then **Use last quiz** to copy all questions or just the first-round misses. This is a separate deck. Changing it leaves your popup score and retry intact.
- Due questions come first, oldest date first. New questions fill the remaining places in a ten-question round. Missed questions return the next local day. Correct answers return after 3, 7, 14 and then 30 days. Practice never advances a review date. These intervals are a simple default you can try.
- Use **Download progress** to keep a portable JSON checkpoint. To resume, open it as a deck. **Export misses** saves a plain deck with questions last answered incorrectly during a scored round. The file sizes are limited to 16 MiB and decks to 10,000 questions.
- **Save in this browser** keeps an independent copy of each deck you choose. Save a second one without removing the first. Repeated titles get a copy number. QuizMe writes one answer and a small summary per scored question.
- **My decks** searches saved titles. The list shows decks with returning questions first and lists the next date for completed decks. Reopen the list to pick up changes in another tab. With one saved deck, **Resume saved** is a shortcut.
- **Forget** removes only the selected copy after confirmation. Unsaved answers stay in the open tab. Download progress before closing the tab, moving the HTML file, switching browsers or clearing browser data. A browser can limit or disable local storage. The extension and a file opened on disk typically use separate storage.

### Upgrading saved reviews

If possible, download a progress file first. Close other review tabs and open version 1.2 from the same location. The new library reuses the old questions and answers. Open the original deck once to fill in its dates. The older page cannot read the upgraded database. If a tab has an outdated revision, download its progress or save a separate copy before resuming the newer deck.

The daily page does not request generation, access the current page, contact source sites or make network requests. Its files are readable JSON and may include source URLs supplied in an imported deck. Keep them private if the questions are sensitive.

## How It Works

1. Navigate to any article or content-rich web page
2. Click the QuizMe extension icon
3. Hit "Quiz Me!" to generate a quiz from the page content
4. Answer questions, get scored, and review brief explanations — or request optional **Detailed Explanations** from the results screen
5. Choose **Retry missed** to practice mistakes now or **Export missed deck** to study them later

The extension extracts readable text from the page locally using a bounded, zero-clone DOM walk (up to 24,000 characters), sends it to your selected LLM only when you explicitly request generation, and builds an interactive quiz right in the popup.

## Supported LLM Providers

| Provider | Type | Models |
|----------|------|--------|
| **Ollama** | Local | Any model you have installed |
| **OpenAI** | Cloud | GPT-6 Luna, GPT-6.3 Astra, older saved choices |
| **Anthropic** | Cloud | Claude Sonnet 5.6, Claude Haiku 5.5 and Haiku 4.5 |

Ollama remains the initial provider. For new cloud choices the defaults are Luna and Sonnet 5.6. [OpenAI lists January 14, 2027 for GPT-4o and GPT-4o Mini](https://developers.openai.com/api/docs/deprecations). [Anthropic retired Sonnet 4.5](https://platform.claude.com/docs/en/about-claude/model-deprecations). Existing selections remain visible. Select and save your replacement before requesting a quiz. QuizMe will not silently change your model or transfer a page to another provider.

Luna and Astra request [structured responses](https://developers.openai.com/api/docs/guides/structured-outputs). OpenAI requests specify Standard processing and Astra uses High effort. Confirm model availability and pricing for your account before use.

## Setup

1. Clone or download this repo
2. Go to `chrome://extensions` and enable **Developer mode**
3. Click **Load unpacked** and select this directory
4. Click the QuizMe icon in your toolbar, then open **Settings** to configure your LLM provider

### Ollama (local, free)

1. [Install Ollama](https://ollama.com)
2. Pull a model: `ollama pull llama3`
3. In QuizMe settings, select **Local (Ollama)** and pick your model

### OpenAI / Anthropic (cloud)

1. In QuizMe settings, select the provider tab
2. Enter your API key
3. Choose a model
4. **Test Connection** looks up the selected model. It sends no prompt and leaves saved settings alone. Choose **Save Settings** to apply your selection.

## Quiz Settings

- **Difficulty**: Easy, Medium, or Hard
- **Max Questions**: 3 to 15 per quiz

## Features

- Quiz generation runs in the background. Reopen the popup to return to it. If a worker restart interrupted generation, QuizMe offers a manual retry. It never automatically resubmits the page. Local Ollama requests have no time limit, so slow models can finish. Cloud requests stop after five minutes.
- Single LLM request per quiz with brief explanations included; optional **Detailed Explanations** button on the results view (cancellable, pinned to the provider, model, and endpoint used for that generation, preserving brief explanations on error or after service-worker sleep)
- Local **Export Study Deck** action on completed quizzes that downloads a `langchain-quiz`-compatible JSON file (`{ "questions": [{ "question", "options", "correct_index", "explanation" }] }`) via a browser `Blob` link with no extra permissions, containing no page text, credentials, or settings
- Bounded, zero-clone content extraction (up to 24,000 characters) that filters ads, navigation, hidden elements, scripts, and boilerplate
- Concurrent request deduplication, cancellation-safe state transitions (aborting in-flight requests on `clearQuiz`), and local fingerprint quiz caching to avoid duplicate LLM calls on unchanged pages ("New Quiz" forces a fresh generation)
- Desktop notification when your quiz is ready
- Score tracking with per-question review and session persistence across popup closes

## Privacy & Local Cache

- Page text stays local until you explicitly click **Quiz Me!** or **Detailed Explanations**.
- Raw page text is held only in service-worker memory for the active quiz session and is **never** written to `chrome.storage.local`. If Chrome puts the Manifest V3 service worker to sleep, in-memory page text is cleared and detailed explanations require generating a fresh quiz.
- Detailed explanations are pinned to the exact provider, model, and endpoint selected when the quiz was generated, and always read current provider credentials from Settings rather than retaining a credential snapshot in memory. Changing provider, model, or endpoint refuses to transmit earlier page text until you start a new quiz.
- Generated quizzes (questions, options, answers, and brief explanations only — never raw page text or endpoint credentials) are cached locally in `chrome.storage.local` under a local content+settings+hashed-endpoint fingerprint for up to **30 minutes** (maximum **5 entries**). Changing the Ollama endpoint invalidates prior cache entries without storing URL credentials.
- Exporting a study deck creates the JSON file locally via a browser `Blob` download (`{ "questions": [{ "question", "options", "correct_index", "explanation" }] }`) with zero-based `correct_index` and includes no page text, credentials, or extension settings.
- You can clear the local quiz cache at any time from **Settings → Privacy & Local Cache → Clear Local Quiz Cache**.

## Offline Tests

Run the offline regression suite (uses Node's built-in `node:test` with mocked Chrome extension APIs and mocked `fetch` — no dependencies or live LLM calls):

```bash
node --test tests/*.test.mjs
```

Open [the browser storage tests](tests/shelf.html) locally and look for PASS. The page creates a temporary test database to check migration, simultaneous saves, failed writes and deletion. It closes and removes its own database at the end.

## Related

See [langchain-quiz](https://github.com/LLRHook/langchain-quiz) for a CLI version that generates quizzes from text files, with optional Tavily web search enrichment.

## Project Structure

```
manifest.json          # Extension config (Manifest V3)
background/
  worker.js            # Service worker entry for the current popup protocol
  background.js        # Service worker: bounded extraction, cache, and LLM orchestration
content/
  content.js           # Content script: bounded page text extraction
lib/
  llm.js               # LLM provider abstraction (Ollama, OpenAI, Anthropic)
popup/
  popup.html/js/css    # Main quiz UI and optional detailed explanations controls
options/
  options.html/js/css  # Settings page and local cache management
review/
  index.html           # Offline review, checkpoints and local study
scripts/
  package.py           # Extension ZIP and portable HTML builder
icons/
  icon{16,48,128}.png  # Extension icons
tests/
  *.test.mjs           # Offline regression tests using mocked Chrome APIs
```

## Practice missed questions

Choose **Retry missed** on a completed quiz. Missed questions keep their original order and start with no answers selected. If you missed two of five, the retry score is out of two. Choose **Retry missed** again to practice only the questions still wrong. A perfect round hides both missed-question actions.

Dismiss and reopen the popup to resume a retry or see its score. **Back to full results** ends practice at any point and restores the original answers, score and explanations. **Redo Quiz** starts the full quiz over. The **Close** button clears the session, including practice. Practice stores only question indices, selections, position and completion in local session data. It leaves the quiz cache unchanged.

## Study a completed quiz offline

**Export missed deck** downloads just the misses from the displayed result as `quizme-missed-deck.json`, even when only one remains. **Export Study Deck (all)** always downloads the entire original quiz as `quizme-study-deck.json`, including from retry results. Neither practice nor export reads the page or contacts a provider.

Both files contain questions, four distinct options per question, zero-based answer indexes and explanations. The extension checks each answer before writing the file. If the model omitted an explanation, the export records the correct answer.

Once [langchain-quiz](https://github.com/LLRHook/langchain-quiz) is installed, use the exported file without requesting another model response.

```sh
langchain-quiz --from-quiz quizme-missed-deck.json
langchain-quiz --from-quiz quizme-study-deck.json --shuffle
langchain-quiz --from-quiz quizme-study-deck.json --export-anki study.tsv --json
```

Keep exported decks private when their generated questions quote sensitive material.
