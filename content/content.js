const DEFAULT_MAX_EXTRACTED_CHARS = 24000;
const MIN_LINE_LENGTH = 20;
const MAX_CANDIDATES_PER_SELECTOR = 12;
const MAX_PROBE_CHARS = 400;

const EXCLUDED_TAGS = new Set([
  'NAV', 'HEADER', 'FOOTER', 'ASIDE',
  'IFRAME', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG',
  'TEMPLATE', 'OBJECT', 'EMBED',
]);

const EXCLUDED_ROLES = new Set([
  'navigation', 'banner', 'complementary', 'contentinfo', 'dialog', 'alertdialog',
]);

const NOISE_CLASS_PATTERNS = /\b(ad|ads|advertisement|banner|sidebar|widget|nav|menu|footer|header|cookie|consent|popup|modal|social|share|comment|comments)\b/i;
const HIDDEN_STYLE_PATTERN = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i;
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'LI', 'UL', 'OL',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'TR', 'BR',
]);

function isExcludedNode(el, isRoot) {
  if (!el || el.nodeType !== 1) return true;
  if (el.hidden) return true;

  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('aria-hidden') === 'true') return true;
    const style = el.getAttribute('style');
    if (style && HIDDEN_STYLE_PATTERN.test(style)) return true;
  }

  if (isRoot) return false;

  const tag = el.tagName ? String(el.tagName).toUpperCase() : '';
  if (EXCLUDED_TAGS.has(tag)) return true;

  if (typeof el.getAttribute === 'function') {
    const role = el.getAttribute('role');
    if (role && EXCLUDED_ROLES.has(String(role).toLowerCase())) return true;
  }

  const className = typeof el.className === 'string' ? el.className : '';
  const id = typeof el.id === 'string' ? el.id : '';
  if ((className || id) && NOISE_CLASS_PATTERNS.test(`${className} ${id}`)) {
    return true;
  }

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
      if (isExcludedNode(node, node === root)) continue;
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

function findContentContainer() {
  const selectors = [
    'article',
    'main',
    '[role="main"]',
    '.content',
    '.post',
    '.article',
    '.entry-content',
  ];

  let best = null;
  let bestScore = 0;

  for (const selector of selectors) {
    const first = typeof document.querySelector === 'function' ? document.querySelector(selector) : null;
    if (!first) continue;

    if (!isExcludedNode(first, true)) {
      const firstScore = probeTextLength(first, MAX_PROBE_CHARS);
      if (firstScore >= MAX_PROBE_CHARS) {
        return first;
      }
      if (firstScore > bestScore) {
        bestScore = firstScore;
        best = first;
      }
    }

    if (typeof document.querySelectorAll !== 'function') continue;
    const candidates = document.querySelectorAll(selector);
    const limit = Math.min(candidates.length, MAX_CANDIDATES_PER_SELECTOR);
    for (let i = 1; i < limit; i++) {
      const el = candidates[i];
      if (!el || isExcludedNode(el, true)) continue;
      const score = probeTextLength(el, MAX_PROBE_CHARS);
      if (score >= MAX_PROBE_CHARS) {
        return el;
      }
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
  }

  return best || document.body;
}

function extractText(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxChars = typeof opts.maxChars === 'number' && opts.maxChars > 0
    ? opts.maxChars
    : DEFAULT_MAX_EXTRACTED_CHARS;

  const container = findContentContainer();
  if (!container) {
    return { text: '', wordCount: 0, title: document.title, truncated: false };
  }

  const lines = [];
  let currentLine = [];
  let charCount = 0;
  let truncated = false;

  function flushLine() {
    if (currentLine.length === 0) return false;
    const joined = currentLine.join(' ').replace(/\s+/g, ' ').trim();
    currentLine = [];
    if (joined.length < MIN_LINE_LENGTH) return false;

    const sepLen = lines.length > 0 ? 1 : 0;
    const remaining = maxChars - charCount - sepLen;
    if (remaining <= 0) {
      truncated = true;
      return true;
    }

    if (joined.length > remaining) {
      let slice = joined.slice(0, remaining);
      const lastSpace = slice.lastIndexOf(' ');
      if (lastSpace > Math.floor(remaining * 0.6)) {
        slice = slice.slice(0, lastSpace);
      }
      slice = slice.trim();
      if (slice.length >= MIN_LINE_LENGTH) {
        lines.push(slice);
        charCount += sepLen + slice.length;
      }
      truncated = true;
      return true;
    }

    lines.push(joined);
    charCount += sepLen + joined.length;
    return charCount >= maxChars;
  }

  // Iterative DFS with explicit block-break markers so we never clone the DOM
  const stack = [container];
  while (stack.length > 0) {
    const item = stack.pop();
    if (!item) continue;

    if (item === '__LINE_BREAK__') {
      if (flushLine()) {
        truncated = true;
        break;
      }
      continue;
    }

    if (item.nodeType === 3) {
      const normalized = item.nodeValue ? item.nodeValue.replace(/\s+/g, ' ').trim() : '';
      if (normalized) {
        currentLine.push(normalized);
        // Guard against a single huge text node exceeding maxChars without a block break
        if (charCount + currentLine.join(' ').length >= maxChars) {
          if (flushLine()) {
            truncated = true;
            break;
          }
        }
      }
      continue;
    }

    if (item.nodeType === 1) {
      if (isExcludedNode(item, item === container)) continue;

      const isBlock = BLOCK_TAGS.has(String(item.tagName || '').toUpperCase());
      if (isBlock) {
        if (flushLine()) {
          truncated = true;
          break;
        }
        stack.push('__LINE_BREAK__');
      }

      const children = item.childNodes;
      if (children && children.length > 0) {
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push(children[i]);
        }
      }
    }
  }

  if (!truncated) {
    flushLine();
  }

  const text = lines.join('\n');
  const wordCount = text ? text.split(/\s+/).filter(Boolean).length : 0;

  return {
    text,
    wordCount,
    title: document.title,
    truncated,
  };
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.action === 'extractText') {
      try {
        const result = extractText(message.options);
        sendResponse({ success: true, data: result });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
    }
    return true; // keep channel open for async response
  });
}
