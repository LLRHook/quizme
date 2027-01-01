import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import review from '../review/core.js';

const day = '2027-01-01';
const question = () => ({
  question: 'What color is the ferry?',
  options: ['Blue', 'Red', 'Green', 'Orange'],
  correct_index: 0, explanation: 'The ferry is blue.',
});
const deck = (n = 3) => review.parse({ questions: Array.from({ length: n }, question) });
const saved = () => {
  const plan = new review.Plan(deck(), day);
  plan.answer(0, 1);
  plan.answer(1, 0);
  return plan.deck;
};

test('review dates are calendar dates across leap days, years and daylight saving', () => {
  assert.equal(review.shift('2028-02-27', 3), '2028-03-01');
  assert.equal(review.shift('2026-12-30', 3), '2027-01-02');
  assert.equal(review.shift('2027-03-13', 3), '2027-03-16');
  assert.equal(review.shift('2027-11-06', 3), '2027-11-09');
  for (const invalid of ['2027-02-29', '20270110', '2027-01-02T14:00Z', 123]) {
    assert.throws(() => review.shift(invalid, 1), /Invalid review date/);
  }
});

test('review a due question once until its return date, even after a retry', () => {
  const plan = new review.Plan(deck(1), day);
  assert.deepEqual(plan.select(), [0]);
  assert.equal(plan.answer(0, 2).review.due, '2027-01-02');
  const after = JSON.stringify(plan.deck);
  assert.deepEqual(plan.answer(0, 0), { right: true, changed: false });
  assert.deepEqual(plan.answer(0, 0, true), { right: true, changed: false });
  assert.equal(JSON.stringify(plan.deck), after);
  assert.deepEqual(plan.select(), []);
  assert.deepEqual(plan.select('missed'), [0]);
  assert.equal(plan.missed, 1);
  assert.equal(plan.right, 0);
  assert.equal(plan.answered, 1);
  assert.equal(plan.nextDay(), '2027-01-02');
});

test('correct answers increase the interval and a miss resets the streak', () => {
  let value = deck(1);
  let current = '2028-02-26';
  for (const [answer, days] of [[0, 3], [0, 7], [0, 14], [0, 30], [0, 30], [3, 1], [0, 3]]) {
    const plan = new review.Plan(value, current);
    assert.equal(plan.ready, 1);
    const { review: updated } = plan.answer(0, answer);
    current = review.shift(current, days);
    assert.equal(updated.due, current);
    value = review.parse(JSON.stringify(plan.deck));
  }
  assert.equal(value.questions[0].review.correct, 6);
  assert.equal(value.questions[0].review.streak, 1);
});

test('review the oldest due questions before unseen ones in a bounded round', () => {
  const loaded = new review.Plan(saved(), day);
  assert.deepEqual(loaded.select(), [2]);
  assert.equal(loaded.answered, 2);
  assert.equal(loaded.right, 1);
  assert.equal(loaded.missed, 1);
  const later = new review.Plan(loaded.deck, '2027-01-05');
  assert.equal(later.answered, 0);
  assert.equal(later.due, 2);
  assert.equal(later.unseen, 1);
  assert.deepEqual(later.select('due', 2), [0, 1]);
  assert.deepEqual(later.select('due', 3), [0, 1, 2]);
  assert.throws(() => later.select('all', 0));
  assert.throws(() => later.answer(99, 1));
  assert.throws(() => later.answer(0, -1));
});

test('new decks and partial checkpoints round-trip with a strict field allowlist', () => {
  const source = { ...saved(), ignored: true };
  source.questions[0].extra = 'drop';
  source.questions[0].sources = ['https://example.org/reference'];
  const plan = new review.Plan(review.fromBytes(new TextEncoder().encode('\uFEFF' + JSON.stringify(source))), day);
  assert.equal('ignored' in plan.deck, false);
  assert.equal('extra' in plan.deck.questions[0], false);
  const misses = plan.missedDeck();
  assert.equal(misses.questions.length, 1);
  assert.equal('review' in misses.questions[0], false);
  assert.deepEqual(misses.questions[0].sources, source.questions[0].sources);
  assert.equal(new review.Plan(review.parse(misses), day).unseen, 1);
});

test('malformed input fails as a whole, never silently resets review history', () => {
  for (const input of ['{', 'null', { questions: [] }, { ...saved(), format: 'future' },
    { questions: saved().questions }, { questions: new Array(10001) }]) {
    assert.throws(() => review.parse(input));
  }
  for (const patch of [{ correct_index: 1.2 }, { question: '' }, { explanation: null },
    { options: ['A', ' B ', 'C', 'b'] }, { options: ['one'] }, { sources: [1] }]) {
    assert.throws(() => review.parse({ questions: [question(), { ...question(), ...patch }] }), /Question 2/);
  }
  for (const patch of [{ correct: 2 }, { seen: 0 }, { streak: 1 }, { due: day }, { last: '2027-02-29' }]) {
    const value = saved();
    Object.assign(value.questions[0].review, patch);
    assert.throws(() => review.parse(value), /Question 1/);
  }
});

test('use the completed popup only on demand and keep the full result separate', () => {
  const state = {
    quizState: 'completed',
    quizData: { questions: [0, 1].map(correctIndex => ({ ...question(), correctIndex })) },
    quizUserAnswers: [0, 0], quizPractice: { answers: [1] },
    quizExplanations: [null, 'A longer explanation.'],
  };
  const before = JSON.stringify(state);
  const from = review.fromPopup(state, true);
  assert.equal(from.questions.length, 1);
  assert.equal(from.questions[0].correct_index, 1);
  assert.equal(from.questions[0].explanation, 'A longer explanation.');
  assert.equal(JSON.stringify(state), before);
  assert.equal(review.fromPopup(state).questions.length, 2);
  assert.throws(() => review.fromPopup({ ...state, quizState: 'idle' }), /Finish a quiz/);
  assert.throws(() => review.fromPopup({ ...state, quizUserAnswers: [0, 1] }, true), /no missed/);
});

test('a scored answer updates one question on a 10,000-item deck', () => {
  const value = deck(10000);
  const plan = new review.Plan(value, day);
  assert.deepEqual(plan.select(), Array.from({ length: 10 }, (_, i) => i));
  const keep = value.questions[9999];
  Object.freeze(keep);
  plan.answer(0, 0);
  assert.equal(plan.ready, 9999);
  assert.equal(plan.unseen, 9999);
  assert.equal(plan.right, 1);
  assert.equal(value.questions[9999], keep);
  assert.equal(plan.nextDay(), '2027-01-04');
});

test('the extension review page does not depend on a provider or extra permission', () => {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const html = read('review/index.html');
  const manifest = JSON.parse(read('manifest.json'));
  assert.doesNotMatch(html, /https?:\/\//);
  assert.deepEqual(manifest.permissions, ['activeTab', 'storage', 'scripting', 'notifications']);
  for (const source of ['review/app.js', 'review/core.js', 'review/shelf.js', 'review/reader.js']) {
    assert.doesNotMatch(read(source), /fetch\s*\(|XMLHttpRequest|api\.openai|api\.anthropic/);
  }
});

test('the library predicts due and new questions without opening decks on subsequent days', () => {
  for (let first = 0; first < 42; first++) {
    const today = review.shift(day, first);
    const value = deck(35);
    value.questions.forEach((row, i) => {
      if (i % 7) {
        const n = 1 + (i % 5);
        const last = review.shift(today, -((first + i) % 43));
        row.review = { last, seen: n, correct: n, streak: n,
          due: review.shift(last, [0, 3, 7, 14, 30, 30][n]) };
      }
    });
    const plan = new review.Plan(review.parse(value), today);
    for (const index of plan.select('due', 7)) plan.answer(index, (index + first) % 2);
    const calendar = JSON.parse(JSON.stringify(plan.calendar()));
    for (let delta = 0; delta <= 33; delta++) {
      const when = review.shift(today, delta);
      const loaded = new review.Plan(plan.deck, when);
      assert.deepEqual(review.calendarAt(calendar, when),
        { due: loaded.due, unseen: loaded.unseen, next: loaded.nextDay() });
    }
    assert.equal(review.calendarAt(calendar, review.shift(today, -1)), null);
  }
});

test('a large backlog stays small and future clock anomalies never invent a due count', () => {
  const value = deck(10000);
  const fill = offset => value.questions.forEach((q, i) => {
    const last = review.shift(day, i + offset);
    q.review = { last, seen: 1, correct: 0, streak: 0, due: review.shift(last, 1) };
  });
  fill(-10000);
  const past = new review.Plan(value, day);
  assert.equal(past.due, 10000);
  assert.equal(past.nextDay(), null);
  assert.deepEqual(past.calendar().dates, []);
  past.answer(0, 0);
  assert.equal(past.due, 9999);
  assert.deepEqual(past.calendar().dates, [['2027-01-04', 1]]);
  fill(1);
  const future = new review.Plan(value, day);
  assert.equal(future.calendar().dates, null);
  assert.equal(review.calendarAt(future.calendar(), day).next, '2027-01-03');
  assert.equal(review.calendarAt(future.calendar(), '2027-01-02'), null);
  assert.equal(review.calendarAt(undefined, day), null);
});

test('library offers returning decks before new, unknown and later decks', () => {
  const schedule = (n, wrong) => {
    const plan = new review.Plan(deck(n), day);
    plan.answer(0, wrong ? 1 : 0);
    return plan.calendar();
  };
  const heads = [
    { title: 'new', calendar: schedule(2, false), updated: 2 },
    { title: 'later', calendar: schedule(1, false), updated: 4 },
    { title: 'legacy' },
    { title: 'sooner', calendar: schedule(1, true), updated: 3 },
    { title: 'more new', calendar: schedule(2, false), updated: 5 },
  ];
  assert.deepEqual(review.libraryRows(heads, day).map(r => r.head.title),
    ['more new', 'new', 'legacy', 'sooner', 'later']);
  assert.deepEqual(review.libraryRows(heads, '2027-01-02').map(r => r.head.title),
    ['sooner', 'more new', 'new', 'legacy', 'later']);
  assert.equal(heads[0].title, 'new');
});
