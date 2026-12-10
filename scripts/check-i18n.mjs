import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HTML_PATH = join(ROOT, 'index.html');
const LOCALES = ['uk', 'en', 'pl', 'ru', 'ko'];
const SCRIPT_LEAK_RULES = {
  en: { label: 'Cyrillic', re: /[А-Яа-яЁёІіЇїЄєҐґ]/ },
  pl: { label: 'Cyrillic', re: /[А-Яа-яЁёІіЇїЄєҐґ]/ },
  ko: { label: 'Cyrillic', re: /[А-Яа-яЁёІіЇїЄєҐґ]/ },
  uk: { label: 'Russian-only Cyrillic', re: /[ыэёъЫЭЁЪ]/ },
  ru: { label: 'Ukrainian-only Cyrillic', re: /[єіїґЄІЇҐ]/ },
};

const NON_TRANSLATABLE_TEXT_RES = [
  /^&[a-z0-9#]+;$/i,
  /^[\p{Emoji}\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u,
  /^--[a-z0-9-]+(?:\s*\([A-Z]+\))?$/i,
  /^#[0-9a-f]{3,8}$/i,
  /^\d+(?:\.\d+)?:1$/,
  /^(?:🌐\s*)?sivochka\.com(?:\/[a-z0-9-]+)?(?:\s*↗)?$/i,
  /^🎮\s*Friendly Arcade UI$/,
  /^(?:Navy|Card Blue|Midnight)$/,
];

function isAllowlistedText(txt) {
  return NON_TRANSLATABLE_TEXT_RES.some((re) => re.test(txt));
}

function findUnlocalizedHtml(html) {
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<script\b/i);
  if (!bodyMatch) return ['Could not locate <body>...<script> section in index.html'];
  const clean = bodyMatch[1].replace(/<!--[\s\S]*?-->/g, '');
  const tokens = clean.match(/<[^>]+>|[^<]+/g) || [];
  const stack = [];
  const findings = [];

  for (const tok of tokens) {
    if (tok.startsWith('</')) {
      stack.pop();
    } else if (tok.startsWith('<')) {
      for (const attr of ['title', 'aria-label', 'placeholder', 'alt']) {
        if (new RegExp(`\\b${attr}="[^"]+"`, 'i').test(tok) && !new RegExp(`\\bdata-i18n-${attr}=`, 'i').test(tok)) {
          findings.push(`Missing data-i18n-${attr} on tag: ${tok.slice(0, 80)}`);
        }
      }
      const selfClose = tok.endsWith('/>') || /^<(meta|link|img|br|hr|input)\b/i.test(tok);
      if (!selfClose) {
        stack.push({
          hasI18n: /\bdata-i18n(?:-html)?=/.test(tok),
          ariaHidden: /\baria-hidden="true"/.test(tok),
          isLangSwitcher: /\bclass="[^"]*\blang-switcher\b/.test(tok),
          isThemeToggle: /\bid="theme-toggle"/.test(tok),
          tag: (tok.match(/^<([a-z0-9]+)/i) || [])[1] || 'unknown',
        });
      }
    } else {
      const txt = tok.replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      const inManagedScope = stack.some(
        (s) => s.hasI18n || s.ariaHidden || s.isLangSwitcher || s.isThemeToggle
      );
      if (!inManagedScope && !isAllowlistedText(txt)) {
        const parentTag = stack[stack.length - 1]?.tag || 'body';
        findings.push(`Unlocalized visible text in <${parentTag}>: ${JSON.stringify(txt)}`);
      }
    }
  }
  return findings;
}

function loadDictionary(html) {
  const match = html.match(/\/\/ I18N_DICTIONARY_START([\s\S]*?)\/\/ I18N_DICTIONARY_END/);
  if (!match) {
    throw new Error('Could not find I18N_DICTIONARY_START / I18N_DICTIONARY_END markers in index.html');
  }
  const block = match[1].trim().replace(/^const\s+I18N\s*=\s*/, '').replace(/;\s*$/, '');
  return new Function(`return (${block});`)();
}

function main() {
  const html = readFileSync(HTML_PATH, 'utf8');
  const dict = loadDictionary(html);
  const errors = [];

  // 1. Verify exact set of locales
  const actualLocales = Object.keys(dict);
  for (const loc of LOCALES) {
    if (!actualLocales.includes(loc)) errors.push(`Missing locale: ${loc}`);
  }
  for (const loc of actualLocales) {
    if (!LOCALES.includes(loc)) errors.push(`Unexpected locale: ${loc}`);
  }

  if (errors.length === 0) {
    // 2. Verify 100% key parity across all 5 locales and non-empty string values
    const baseKeys = new Set(Object.keys(dict.uk));
    for (const loc of LOCALES) {
      const keys = new Set(Object.keys(dict[loc]));
      for (const k of baseKeys) {
        if (!keys.has(k)) errors.push(`Missing key "${k}" in locale "${loc}"`);
      }
      for (const k of keys) {
        if (!baseKeys.has(k)) errors.push(`Extra key "${k}" in locale "${loc}" (missing in uk)`);
        const val = dict[loc][k];
        if (typeof val !== 'string' || val.trim().length === 0) {
          errors.push(`Empty or non-string value for "${k}" in locale "${loc}"`);
        }
      }
    }

    // 3. Verify every data-i18n* attribute in index.html exists in all 5 locales
    const attrRe = /data-i18n(?:-(?:html|title|aria-label|content|placeholder|alt))?="([^"]+)"/g;
    const htmlKeys = new Set();
    for (const m of html.matchAll(attrRe)) {
      htmlKeys.add(m[1]);
    }
    for (const k of htmlKeys) {
      for (const loc of LOCALES) {
        if (!Object.prototype.hasOwnProperty.call(dict[loc], k)) {
          errors.push(`HTML attribute references missing key "${k}" in locale "${loc}"`);
        }
      }
    }

    // 4. Verify t('...') calls in inline script exist in all 5 locales
    const callRe = /\bt\(\s*['"]([^'"]+)['"]/g;
    for (const m of html.matchAll(callRe)) {
      const k = m[1];
      for (const loc of LOCALES) {
        if (!Object.prototype.hasOwnProperty.call(dict[loc], k)) {
          errors.push(`Script t('${k}') references missing key in locale "${loc}"`);
        }
      }
    }

    // 5. Verify zero script/alphabet leaks across all 5 locales
    for (const [loc, rule] of Object.entries(SCRIPT_LEAK_RULES)) {
      for (const [k, val] of Object.entries(dict[loc])) {
        const leak = val.match(rule.re);
        if (leak) {
          errors.push(`${rule.label} leak ("${leak[0]}") in ${loc}["${k}"]: ${val}`);
        }
      }
    }

    // 6. Verify no unlocalized visible text nodes or missing data-i18n-* in index.html
    for (const finding of findUnlocalizedHtml(html)) {
      errors.push(finding);
    }

    // 7. Verify hreflang alternates
    for (const hreflang of [...LOCALES, 'x-default']) {
      const re = new RegExp(`<link[^>]+rel="alternate"[^>]+hreflang="${hreflang}"`, 'i');
      if (!re.test(html)) {
        errors.push(`Missing <link rel="alternate" hreflang="${hreflang}"> in index.html`);
      }
    }

    if (errors.length === 0) {
      console.log(`i18n check passed: ${baseKeys.size} keys x ${LOCALES.length} locales, ${htmlKeys.size} HTML bindings, 0 leaks.`);
      return;
    }
  }

  console.error('i18n check FAILED:');
  for (const err of errors) console.error(` - ${err}`);
  process.exit(1);
}

main();
