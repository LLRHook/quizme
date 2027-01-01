# Distribution

QuizMe is packaged as an unpacked Manifest V3 Chrome extension. Load the source directory directly for development. Packaging uses Python 3.11+ and the regression tests use Node 24.

## Preflight

```bash
python -m json.tool manifest.json >/dev/null
node --test tests/*.test.mjs
python scripts/package.py
python -m zipfile -e dist/quizme-chrome.zip dist/unpacked
```

The ZIP uses an explicit list of runtime files. Extract into a fresh folder for an unpacked test. The standalone review page is a separate artifact.

Load `dist/unpacked/` in `chrome://extensions` with Developer mode enabled and run through:

- Ollama local provider connection (verify single `/api/tags` fetch on Settings open)
- OpenAI or Anthropic provider connection with a throwaway test key
- Quiz generation on an article page (verify brief explanations appear on Results)
- Optional **Detailed Explanations** action and **Cancel** button on Results (verify brief explanations remain intact on cancel/error and provider/model/endpoint changes are rejected)
- Miss two nonadjacent questions. Choose **Retry missed**, answer one, dismiss and reopen the popup. Check order and selections, finish with one miss and verify a score of 1/2.
- **Export missed deck** should download one question in `quizme-missed-deck.json`. **Export Study Deck (all)** should download the original full quiz in `quizme-study-deck.json`. Both contain only `{ questions: [{ question, options, correct_index, explanation }] }` with zero-based indexes.
- Retry that last miss correctly. Verify both missed-question actions disappear and **Back to full results** restores the original score and answers. Practice and downloads should make zero page reads or provider requests.
- Repeating "Quiz Me!" on an unchanged page (local cache hit) vs. "New Quiz" (fresh generation) and Ollama endpoint change invalidating cache
- **Settings → Privacy & Local Cache → Clear Local Quiz Cache**
- Close and reopen the popup during generation. Cancel an active request, then simulate a worker restart. A stranded request offers a manual retry.
- With a completed quiz, open **Daily review**, select **Use last quiz** and check both import choices. Save two decks, restart the browser, and verify each resumes with its own answers.
- Test an upgrade with a saved 1.1.0 review on a disposable profile. Check that **Resume saved** keeps the answer and **My decks** reports its remaining questions. Run [the browser storage tests](tests/shelf.html) and verify PASS.
- Open `dist/quizme-review.html` directly, offline. Finish the sample, download progress, reopen it and try a practice round. Verify the progress dates remain unchanged.
- Options persistence after browser restart

## Chrome Web Store Checklist

- Confirm the extension name, description, version, and icons in `manifest.json`.
- Use the generated `dist/quizme-chrome.zip`. Confirm the manifest sits at the archive root.
- Include screenshots of the popup, settings page, and generated quiz review state.
- Explain remote code/API usage and local storage in the privacy disclosure:
  - Bounded readable page text (up to 24,000 characters) is extracted and sent only to the provider explicitly selected by the user when they click **Quiz Me!** or **Detailed Explanations**.
  - Raw page text is never written to `chrome.storage.local`, and no provider credential snapshot is retained after generation.
  - Generated quizzes only (never raw page text or endpoint credentials) are cached locally by content+settings+hashed-endpoint fingerprint for up to 30 minutes (max 5 entries) and can be cleared in Settings.
  - Local study deck export uses an in-browser `Blob` download link with no extra permissions and exports only quiz questions/options/`correct_index`/explanations.
  - Retry indices, selections, position and completion are kept with the local quiz session, separate from the cache. **Back to full results** discards the retry and **Close** clears the session.
  - The daily review page has separate, opt-in storage for each deck and its progress. Users can forget individual copies and export progress as plain JSON. Review files may carry imported source URLs.
- Do not include API keys, `.pem` signing keys, or local browser profiles in the package.
