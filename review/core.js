// One portable format for full decks, saved misses and review checkpoints.
// Keep the functions independent of the DOM and browser storage.
'use strict';
const QuizReview = (() => {
  const format = 'quizme-review/v1';
  const maxRows = 10000;
  const maxBytes = 16 * 1024 * 1024;
  const intervals = [1, 3, 7, 14, 30];

  function localDay(now = new Date()) {
    return [String(now.getFullYear()).padStart(4, '0'), String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0')].join('-');
  }

  function shift(day, days) {
    // The input is already a local calendar day. UTC arithmetic avoids DST jumps.
    if (typeof day !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid review date.');
    const date = new Date(day + 'T00:00:00Z');
    if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== day) throw new Error('Invalid review date.');
    date.setUTCDate(date.getUTCDate() + days);
    if (date.getUTCFullYear() > 9999) throw new Error('Review date out of range.');
    return date.toISOString().slice(0, 10);
  }

  function dueAfter(day, streak) {
    return shift(day, intervals[Math.min(streak, intervals.length - 1)]);
  }

  function checkReview(value) {
    if (value == null) return null;
    const { seen, correct, streak, last, due } = value;
    if (![seen, correct, streak].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1000000) ||
        !seen || correct > seen || streak > correct || (correct === seen && streak !== seen) ||
        due !== dueAfter(last, streak)) {
      throw new Error('Invalid counts or return date in the saved review.');
    }
    return { seen, correct, streak, last, due };
  }

  function clean(value, label, max = 20000) {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('Check the ' + label + '.');
    return value.trim().replace(/\s+/g, ' ');
  }

  function normalize(row, saved) {
    if (!row || typeof row !== 'object') throw new Error('Expected a question.');
    const question = clean(row.question, 'question');
    const explanation = clean(row.explanation, 'explanation');
    if (!Array.isArray(row.options) || row.options.length !== 4) throw new Error('Expected four answers.');
    const options = row.options.map(value => clean(value, 'answer'));
    const folded = options.map(value => value.toLowerCase().replaceAll('ß', 'ss').replaceAll('ς', 'σ'));
    if (new Set(folded).size !== 4) throw new Error('Answers must be distinct.');
    const answer = row.correct_index;
    if (!Number.isInteger(answer) || answer < 0 || answer > 3) throw new Error('Expected a correct index from 0 to 3.');
    if (!saved && row.review != null) throw new Error('Missing checkpoint format.');
    const result = { question, options, correct_index: answer, explanation };
    if (row.sources != null) {
      if (!Array.isArray(row.sources) || row.sources.some(s => typeof s !== 'string' || !/^https?:\/\/[^\s/]+/i.test(s))) {
        throw new Error('Expected a list of source URLs.');
      }
      if (row.sources.length) result.sources = [...new Set(row.sources)];
    }
    result.review = checkReview(row.review);
    return result;
  }

  function parse(input) {
    let data = input;
    if (typeof input === 'string') {
      try { data = JSON.parse(input.replace(/^\uFEFF/, '')); }
      catch { throw new Error('Choose a readable JSON deck or progress file.'); }
    }
    if (data?.format != null && data.format !== format) throw new Error('Unknown checkpoint format.');
    if (!Array.isArray(data?.questions) || !data.questions.length || data.questions.length > maxRows) {
      throw new Error('Choose a deck with 1 to 10,000 questions.');
    }
    const name = data.title == null ? 'Study deck' : clean(data.title, 'deck title', 120);
    const questions = data.questions.map((row, i) => {
      try { return normalize(row, data.format === format); }
      catch (error) { throw new Error('Question ' + (i + 1) + ' · ' + error.message); }
    });
    return { format, title: name, questions };
  }

  function fromBytes(bytes) {
    const deck = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    // Leave room in a near-limit file for new counters and due dates.
    if (bytes.byteLength > maxBytes - maxRows * 128) {
      const projected = deck.questions.reduce((total, row) => total + (row.review ? 18 : 128),
        new TextEncoder().encode(JSON.stringify(deck)).byteLength);
      if (projected > maxBytes) throw new Error('This deck needs more room for progress. Split it into smaller files.');
    }
    return deck;
  }

  function fromPopup(data, misses = false) {
    const quiz = data.quizData?.questions;
    if (data.quizState !== 'completed' || !Array.isArray(quiz) || !quiz.length) {
      throw new Error('Finish a quiz in the popup first, or open a saved deck.');
    }
    const questions = [];
    for (const [i, item] of quiz.entries()) {
      if (misses && item.correctIndex === data.quizUserAnswers?.[i]) continue;
      questions.push({
        question: item.question, options: item.options, correct_index: item.correctIndex,
        explanation: data.quizExplanations?.[i]?.trim() || item.explanation?.trim() ||
          'Correct answer: ' + item.options[item.correctIndex],
      });
    }
    if (!questions.length) throw new Error('Your full quiz has no missed questions.');
    return parse({ title: misses ? 'Missed questions' : 'Last quiz', questions });
  }

  // Review late cards first, then unseen questions in their original order.
  // The due list is built once per round. Updating one answer is constant work.
  class Plan {
    constructor(deck, day) {
      this.deck = deck;
      this.day = shift(day, 0);
      // Only future returns affect the next review. Old dates can be
      // numerous in a large imported history and are already counted in due.
      this.counts = new Map();
      this.unseen = this.missed = this.due = this.answered = this.right = 0;
      for (const q of deck.questions) this.include(q.review, 1);
    }

    include(review, delta) {
      if (!review) {
        this.unseen += delta;
        return;
      }
      const { due, streak, last } = review;
      if (due <= this.day) this.due += delta;
      if (!streak) this.missed += delta;
      if (last === this.day) {
        this.answered += delta;
        if (streak) this.right += delta;
      }
      if (due <= this.day) return;
      const count = (this.counts.get(due) || 0) + delta;
      if (count) this.counts.set(due, count);
      else this.counts.delete(due);
    }

    get ready() { return this.due + this.unseen; }

    nextDay() {
      let next = null;
      for (const day of this.counts.keys()) {
        if (!next || day < next) next = day;
      }
      return next;
    }

    // A normal review never schedules more than 30 days ahead. Files
    // from a future clock can contain many more dates. Keep the summary
    // bounded and fall back to opening that deck when its date changes.
    calendar() {
      return {
        day: this.day, due: this.due, unseen: this.unseen, next: this.nextDay(),
        dates: this.counts.size <= 30 ? [...this.counts] : null,
      };
    }

    select(mode = 'due', limit = 10) {
      if (!['due', 'missed', 'all'].includes(mode) || !Number.isInteger(limit) || limit < 1 || limit > maxRows) {
        throw new Error('Invalid review round.');
      }
      const rows = this.deck.questions;
      const due = [], fresh = [];
      for (const [i, row] of rows.entries()) {
        const review = row.review;
        if (mode !== 'due') {
          if (mode === 'all' || review?.streak === 0) due.push(i);
          if (due.length === limit) break;
        } else if (!review) {
          if (fresh.length < limit) fresh.push(i);
        } else if (review.due <= this.day) due.push(i);
      }
      if (mode === 'due') {
        due.sort((a, b) => rows[a].review.due < rows[b].review.due ? -1 :
          rows[a].review.due > rows[b].review.due ? 1 : a - b);
      }
      return due.concat(fresh).slice(0, limit);
    }

    answer(index, choice, practice = false) {
      const q = this.deck.questions[index];
      if (!q || !Number.isInteger(choice) || choice < 0 || choice > 3) throw new Error('Invalid answer.');
      const right = q.correct_index === choice;
      const old = q.review;
      if (practice || (old && old.due > this.day)) return { right, changed: false };
      const streak = right ? (old?.streak || 0) + 1 : 0;
      const review = checkReview({
        seen: (old?.seen || 0) + 1, correct: (old?.correct || 0) + Number(right),
        streak, last: this.day, due: dueAfter(this.day, streak),
      });
      this.include(old, -1);
      q.review = review;
      this.include(review, 1);
      return { right, changed: true, review };
    }

    missedDeck() {
      const questions = this.deck.questions.filter(q => q.review?.streak === 0).map(({ review, ...row }) => row);
      return questions.length ? { questions } : null;
    }
  }

  function calendarAt(calendar, day) {
    if (!calendar || day < calendar.day) return null;
    if (day === calendar.day) {
      return { due: calendar.due, unseen: calendar.unseen, next: calendar.next };
    }
    if (!calendar.dates) return null;
    let due = calendar.due, next = null;
    for (const [date, count] of calendar.dates) {
      if (date <= day) due += count;
      else if (!next || date < next) next = date;
    }
    return { due, unseen: calendar.unseen, next };
  }

  function libraryRows(heads, day) {
    return heads.map(head => {
      const counts = calendarAt(head.calendar, day);
      const rank = !counts ? 2 : counts.due ? 0 : counts.unseen ? 1 : 3;
      return { head, counts, rank };
    }).sort((a, b) => a.rank - b.rank ||
      (a.rank === 3 && (a.counts.next || '').localeCompare(b.counts.next || '')) ||
      (b.head.updated || 0) - (a.head.updated || 0) ||
      a.head.title.localeCompare(b.head.title));
  }

  return Object.freeze({ format, maxRows, maxBytes, localDay, shift, parse, fromBytes, fromPopup,
    Plan, calendarAt, libraryRows });
})();

if (typeof module !== 'undefined') module.exports = QuizReview;
