'use strict';

const $ = id => document.getElementById(id);
const put = (id, value) => { $(id).textContent = value; };
const on = (id, fn) => $(id).addEventListener('click', fn);
const letters = 'ABCD';
const shortDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const pretty = day => shortDate.format(new Date(day + 'T00:00:00Z'));
let plan, round, shelf, saved, linked = false, demo, dirty = false, busy = false;
let pending = null;
let library = new Map();

function example() {
  return QuizReview.parse({
    title: 'A crossing at Mosswick',
    questions: [
      {
        question: 'Which ferry leaves Mosswick at dawn?',
        options: ['The Lark', 'The Wren', 'The Kite', 'The Rook'], correct_index: 1,
        explanation: 'The Wren makes the first crossing of the day.',
      },
      {
        question: 'What color are the tiles at the North Gate?',
        options: ['Amber', 'Green', 'Violet', 'Blue'], correct_index: 3,
        explanation: 'Travelers can recognize the North Gate by its blue tiles.',
      },
      {
        question: 'What do passengers collect before crossing?',
        options: ['A brass token', 'A lantern', 'A silver coin', 'A ticket book'], correct_index: 0,
        explanation: 'The passage describes collecting a brass token before the crossing.',
      },
      {
        question: 'What provides the light in the dock lanterns?',
        options: ['Wind', 'Starlight', 'Glow seeds', 'Fireflies'], correct_index: 2,
        explanation: 'Orchard keepers use glow seeds to power the lanterns at dusk.',
      },
    ],
  });
}

function issue(text = '') {
  put('issue', text);
  $('issue').hidden = !text;
  if (text) $('issue').scrollIntoView({ block: 'nearest' });
}

async function run(action) {
  if (busy) return;
  closePrompt();
  busy = true;
  issue();
  try { await action(); }
  catch (error) { issue(error.message || 'Unable to complete the action.'); }
  finally { busy = false; }
}

function ask(message, label, action) {
  pending = action;
  put('confirm-msg', message);
  put('accept', label);
  $('confirm').hidden = false;
  $('stay').focus();
}

function closePrompt() {
  $('confirm').hidden = true;
  pending = null;
}

function openDeck(deck, { sample = false, resume, initial = false } = {}) {
  const activate = () => {
    closePrompt();
    plan = new QuizReview.Plan(deck, QuizReview.localDay());
    const ref = example();
    demo = sample || (deck.title === ref.title && deck.questions.length === ref.questions.length &&
      deck.questions.every((q, i) => q.question === ref.questions[i].question));
    closeLibrary();
    linked = !!resume;
    saved = resume;
    dirty = false;
    put('title', deck.title);
    put('eyebrow', (demo ? 'Sample deck' : 'Study deck') + ' · ' +
      deck.questions.length.toLocaleString('en') + (deck.questions.length === 1 ? ' question' : ' questions'));
    $('reading').hidden = !demo;
    $('sample').hidden = demo;
    $('source-hint').hidden = !demo;
    $('last-options').hidden = true;
    drawStorage();
    start('due', !initial);
  };
  if (dirty) ask('This tab has unsaved answers. Download progress first to keep them.', 'Switch deck', activate);
  else activate();
}

const deckName = head => head.copy > 1 ? head.title + ' · Copy ' + head.copy : head.title;

function updateHead(head) {
  library.set(head.id, head);
}

function closeLibrary() {
  $('library').hidden = true;
  $('decks').setAttribute('aria-expanded', 'false');
  $('deck-list').replaceChildren();
}

function drawStorage(message) {
  const only = library.size === 1 ? library.values().next().value : null;
  $('saved').hidden = !linked;
  $('keep').hidden = !shelf || linked;
  $('resume').hidden = linked || !only;
  $('decks').hidden = !shelf;
  $('deck-count').hidden = !library.size;
  put('deck-count', String(library.size));
  put('saved-title', linked ? 'Saved here · ' + deckName(saved) : only ? 'Available here · ' + deckName(only) : '');
  put('status', message || (linked ? 'Saved in this browser after each scored answer.'
    : !shelf ? 'Download a copy to continue later. Browser storage is unavailable.'
      : dirty ? 'This tab has unsaved progress. Keep a copy before closing.'
        : 'Progress stays in this tab until you save or download a copy.'));
  if (!$('library').hidden) drawLibrary();
}

function cardFor({ head, counts }) {
  const li = document.createElement('li');
  const name = deckName(head);
  const active = linked && head.id === saved.id && head.revision === saved.revision;
  if (active) li.dataset.active = '';
  const add = (tag, className, text) => {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    li.append(el);
    return el;
  };
  const ready = counts && counts.due + counts.unseen;
  const label = !counts ? 'Open to refresh dates' :
    ready ? [counts.due && counts.due + ' returning', counts.unseen && counts.unseen + ' new']
      .filter(Boolean).join(' · ') :
      counts.next ? 'Next review ' + pretty(counts.next) : 'All caught up';
  add('span', ready ? 'badge ready' : 'badge', label);
  add('strong', '', name);
  add('span', 'small', head.size.toLocaleString('en') + (head.size === 1 ? ' question' : ' questions') +
    (active ? ' · Open now' : ''));
  const actions = add('div', 'actions', '');
  const button = (text, handler) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = text;
    el.setAttribute('aria-label', text + ' ' + name);
    el.addEventListener('click', handler);
    actions.append(el);
  };
  button(active ? 'Continue' : 'Open', () => {
    if (active) {
      closeLibrary();
      ($('study').hidden ? $('result') : $('question')).focus();
    } else run(() => resumeDeck(head.id));
  });
  button('Forget', () => forgetDeck(head));
  return li;
}

let visibleDecks = 12;
function drawLibrary() {
  const query = $('find-decks').value.trim().toLowerCase();
  const matches = [...library.values()].filter(head => deckName(head).toLowerCase().includes(query));
  const rows = QuizReview.libraryRows(matches, QuizReview.localDay());
  const count = rows.length;
  const ready = rows.filter(row => row.rank < 2).length;
  const unknown = rows.filter(row => !row.counts).length;
  put('library-summary', !library.size ? 'Choose “Save in this browser” below to keep a deck here.' :
    !count ? 'No matching decks. Try another title.' :
    ready + ' of ' + count + (count === 1 ? ' deck' : ' decks') + ' ready today. Returning questions come first.' +
      (unknown ? ' Open ' + unknown + ' to refresh dates.' : ''));
  $('deck-list').replaceChildren(...rows.slice(0, visibleDecks).map(cardFor));
  $('show-more-decks').hidden = count <= visibleDecks;
}

async function loadLibrary() {
  const heads = await shelf.inspect();
  library = new Map(heads.map(head => [head.id, head]));
  drawStorage();
}

on('decks', () => run(async () => {
  if (!$('library').hidden) return closeLibrary();
  await loadLibrary();
  $('find-decks').value = '';
  visibleDecks = 12;
  $('library').hidden = false;
  $('decks').setAttribute('aria-expanded', 'true');
  drawLibrary();
  $('library-heading').focus();
}));
on('close-decks', () => { closeLibrary(); $('decks').focus(); });
$('find-decks').addEventListener('input', () => { visibleDecks = 12; drawLibrary(); });
on('show-more-decks', () => {
  const next = visibleDecks;
  visibleDecks += 12;
  drawLibrary();
  $('deck-list').children[next]?.querySelector('button').focus();
});

function drawCounts() {
  put('remaining', plan.ready.toLocaleString('en'));
  put('due', plan.due.toLocaleString('en'));
  put('new', plan.unseen.toLocaleString('en'));
  put('answered', plan.answered.toLocaleString('en'));
  const meter = $('meter').children;
  [plan.due, plan.unseen, plan.answered].forEach((count, i) => {
    meter[i].hidden = !count;
    meter[i].style.flexGrow = String(count);
  });
  const next = plan.nextDay();
  const score = plan.answered ? plan.right + ' of ' + plan.answered + ' correct today. ' : '';
  put('next', score + (next ? 'Next return on ' + pretty(next) + '.' : 'Answer a question to set its next date.'));
  $('today').dateTime = plan.day;
  put('today', pretty(plan.day));
  $('download-missed').hidden = !plan.missed;
}

function start(mode, focus = true) {
  const indices = plan.select(mode, mode === 'due' ? 10 : QuizReview.maxRows);
  round = { indices, mode, index: 0, right: 0, checked: false };
  $('leave').hidden = mode === 'due';
  drawCounts();
  if (!round.indices.length) finish(focus);
  else question(focus);
}

function question(focus) {
  const { indices, index, mode } = round;
  const card = plan.deck.questions[indices[index]];
  round.checked = false;
  $('finish').hidden = true;
  $('study').hidden = false;
  $('feedback').hidden = true;
  put('step', (mode === 'due' ? 'Question ' : 'Practice ') + (index + 1) + ' of ' + indices.length);
  put('kind', mode !== 'due' ? 'Unscored' : card.review ? 'Returning' : 'New question');
  $('progress').max = indices.length;
  $('progress').value = index;
  put('question', card.question);
  const choices = card.options.map((text, i) => {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'answer';
    input.value = i;
    const letter = document.createElement('b');
    letter.textContent = letters[i];
    const value = document.createElement('span');
    value.textContent = text;
    const mark = document.createElement('span');
    mark.className = 'mark';
    label.append(input, letter, value, mark);
    return label;
  });
  $('answers').replaceChildren(...choices);
  $('submit').disabled = true;
  put('submit', 'Check answer');
  put('key-help', 'Choose 1–4, then press Enter');
  if (focus) $('question').focus();
}

async function check(choice) {
  const index = round.indices[round.index];
  const item = plan.deck.questions[index];
  const result = plan.answer(index, choice, round.mode !== 'due');
  round.checked = true;
  if (result.right) round.right++;
  for (const [i, label] of [...$('answers').children].entries()) {
    label.firstElementChild.disabled = true;
    if (i === item.correct_index || i === choice) {
      label.classList.add(i === item.correct_index ? 'right' : 'wrong');
      label.lastElementChild.textContent = i === item.correct_index ? 'Correct' : 'Your choice';
    }
  }
  put('outcome', result.right ? 'Correct' : 'Answer ' + letters[item.correct_index] + ' is correct');
  put('why', item.explanation);
  put('when', result.changed ? 'Returns ' + pretty(result.review.due) + '.' : 'Practice only. Review date unchanged.');
  $('feedback').hidden = false;
  $('progress').value = round.index + 1;
  put('key-help', round.right + ' of ' + (round.index + 1) + ' correct');
  put('submit', round.index === round.indices.length - 1 ? 'See results' : 'Next question');
  $('submit').focus();
  drawCounts();
  if (result.changed) {
    dirty = true;
    if (linked) {
      try {
        saved = await shelf.record(saved, index, result.review, plan.calendar());
        updateHead(saved);
        dirty = false;
      } catch (error) {
        linked = false;
        saved = undefined;
        issue('Your answer stays in the tab. ' + error.message);
      }
    }
    drawStorage();
  }
}

function finish(focus = true) {
  $('finish').hidden = false;
  $('study').hidden = true;
  const { mode, indices, right } = round;
  put('finish-tag', indices.length ? mode === 'due' ? 'Round complete' : 'Practice complete' : 'Today');
  put('result', indices.length ? right + ' of ' + indices.length + ' correct' : 'All caught up');
  const next = plan.nextDay();
  put('outlook', plan.ready ? plan.ready + ' left to review today.'
    : next ? 'The next review is ' + pretty(next) + '. Keep your progress to pick up then.' : 'No questions due.');
  $('more').hidden = !plan.ready;
  $('again').hidden = !plan.missed;
  if (focus) $('result').focus();
}

function refreshDate() {
  const day = QuizReview.localDay();
  if (day === plan.day || busy) return false;
  plan = new QuizReview.Plan(plan.deck, day);
  start('due', false);
  if (!$('library').hidden) drawLibrary();
  issue('A new local day has started. Review dates have been refreshed.');
  return true;
}

$('choice-form').addEventListener('submit', event => {
  event.preventDefault();
  if (busy || pending || refreshDate()) return;
  if (round.checked) {
    if (++round.index === round.indices.length) finish();
    else question(true);
    return;
  }
  const selected = $('answers').querySelector('input:checked');
  if (selected) run(() => check(Number(selected.value)));
});
$('answers').addEventListener('change', () => { $('submit').disabled = false; });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('library').hidden && !pending) {
    closeLibrary();
    $('decks').focus();
    return;
  }
  if (event.target.closest?.('#library') || event.altKey || event.ctrlKey || event.metaKey || event.repeat || pending || busy ||
      $('study').hidden || !$('last-options').hidden || round.checked) return;
  if (/^[1-4]$/.test(event.key)) {
    const input = $('answers').children[Number(event.key) - 1].firstElementChild;
    input.focus();
    input.click();
    event.preventDefault();
  }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshDate(); });
window.addEventListener('focus', refreshDate);
on('again', () => start('missed'));
on('leave', () => start('due'));
on('free', () => start('all'));
on('more', () => start('due'));
on('sample', () => run(() => openDeck(example(), { sample: true })));
on('stay', () => { closePrompt(); $('open').focus(); });
on('accept', () => {
  const action = pending;
  closePrompt();
  if (action) run(action);
});

async function readFile(file) {
  if (file.size > QuizReview.maxBytes) throw new Error('Choose a file up to 16 MiB.');
  const embedded = $('reader-source');
  if (typeof Worker !== 'undefined' && (embedded || location.protocol !== 'file:')) {
    let workerURL, reader;
    try {
      workerURL = embedded ? URL.createObjectURL(new Blob(
        [$('review-core').textContent, '\n', embedded.textContent], { type: 'text/javascript' })) : 'reader.js';
      reader = new Worker(workerURL);
      // Some browsers cannot read a File cloned into a worker. Transfer
      // its bytes instead, then decode and validate away from the UI.
      const bytes = await file.arrayBuffer();
      const result = await new Promise((resolve, reject) => {
        reader.onmessage = e => resolve(e.data);
        reader.onerror = e => { e.preventDefault(); reject(new Error('Reader unavailable')); };
        reader.postMessage(bytes, [bytes]);
      });
      if (!result.error) return result.deck;
      throw new RangeError(result.error);
    } catch (error) {
      if (error instanceof RangeError) throw error;
      // Some file viewers block workers. Read the same bytes on this page.
    } finally {
      reader?.terminate();
      if (embedded && workerURL) URL.revokeObjectURL(workerURL);
    }
  }
  return QuizReview.fromBytes(await file.arrayBuffer());
}

function download(data, filename) {
  if (!data) return;
  const contents = new Blob([JSON.stringify(data)], { type: 'application/json' });
  if (contents.size > QuizReview.maxBytes) throw new Error('The export is over 16 MiB. Use a smaller source deck.');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(contents);
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
on('open', () => { if (!busy) $('file').click(); });
$('file').addEventListener('change', () => {
  const [file] = $('file').files;
  $('file').value = '';
  if (file) run(async () => {
    put('status', 'Reading deck…');
    try { openDeck(await readFile(file)); }
    finally { drawStorage(); }
  });
});
on('download', () => run(() => {
  download(plan.deck, 'quizme-progress.json');
  dirty = false;
  drawStorage('Download requested. Open the progress file here or in the command line tool to resume.');
}));
on('download-missed', () => run(() => download(plan.missedDeck(), 'quizme-missed.json')));

on('keep', () => run(async () => {
  saved = await shelf.keep(plan);
  updateHead(saved);
  linked = true;
  dirty = false;
  drawStorage();
}));

function forgetDeck(head) {
  if (busy || !head) return;
  ask('Remove “' + deckName(head) + '” from this browser? Open questions stay in the tab.',
    'Remove copy', async () => {
      await shelf.forget(head);
      library.delete(head.id);
      if (linked && saved.id === head.id) {
        dirty = true;
        linked = false;
        saved = undefined;
      }
      drawStorage('Saved copy removed. The open deck stays in this tab.');
      ($('library').hidden ? $('decks') : $('library-heading')).focus();
    });
}
on('forget', () => forgetDeck(saved));

async function resumeDeck(id) {
  if (!id) return;
  const { head, base, patches } = await shelf.resume(id);
  if (base.questions?.length !== head.size) throw new Error('Saved question count has changed.');
  for (const { index, review } of patches) {
    if (!Number.isInteger(index) || !base.questions[index]) throw new Error('Invalid saved answer.');
    base.questions[index].review = review;
  }
  const deck = QuizReview.parse(base);
  const day = QuizReview.localDay();
  const current = QuizReview.calendarAt(head.calendar, day) ? head :
    await shelf.refresh(head, new QuizReview.Plan(deck, day).calendar());
  updateHead(current);
  openDeck(deck, { resume: current });
}
on('resume', () => run(() => resumeDeck(library.keys().next().value)));

// No extension API or provider is needed to open a saved JSON file.
if (globalThis.chrome?.storage?.local && location.protocol === 'chrome-extension:') {
  $('last').hidden = false;
  on('last', () => {
    $('last-options').hidden = false;
    $('use-all').focus();
  });
  on('use-cancel', () => { $('last-options').hidden = true; $('last').focus(); });
  for (const key of ['use-all', 'use-missed']) on(key, () => run(async () => {
    const data = await chrome.storage.local.get(['quizState', 'quizData', 'quizUserAnswers', 'quizExplanations']);
    openDeck(QuizReview.fromPopup(data, key === 'use-missed'));
  }));
}
openDeck(example(), { sample: true, initial: true });
openReviewShelf(message => drawStorage(message)).then(async db => {
  const heads = await db.inspect();
  library = new Map(heads.map(head => [head.id, head]));
  shelf = db;
  drawStorage();
}).catch(() => drawStorage());
