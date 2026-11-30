// Texts in several languages (texts.toml, crates/model/src/texts.rs). A text
// written as "@Id" is looked up in the current language, then the default
// language, then shown as written.
//
//   const tr = translator(project.texts, 'sw');
//   tr('@Start')  // "Anza"
//   tr('Plain')   // "Plain"

const STORE_KEY = 'mc-language';

/** Language codes of a project (may be empty). */
export function languages(texts) {
  return Array.isArray(texts?.languages) ? texts.languages : [];
}

export function defaultLanguage(texts) {
  return texts?.default ?? languages(texts)[0] ?? null;
}

/** A function that resolves "@Id" texts in `lang`. */
export function translator(texts, lang) {
  const entries = texts?.text ?? {};
  const fallback = defaultLanguage(texts);
  return (s) => {
    if (typeof s !== 'string' || s[0] !== '@') return s;
    const e = entries[s.slice(1)];
    if (!e) return s;
    return e[lang] ?? (fallback ? e[fallback] : undefined) ?? s;
  };
}

/** The operator's language for this browser, if the project has it. */
export function savedLanguage(texts) {
  let saved = null;
  try {
    saved = localStorage.getItem(STORE_KEY);
  } catch {
    // Storage may be off (private mode).
  }
  return languages(texts).includes(saved) ? saved : defaultLanguage(texts);
}

export function saveLanguage(lang) {
  try {
    localStorage.setItem(STORE_KEY, lang);
  } catch {
    // ignore
  }
}

/** Display name of a language code, in that language when the browser knows it. */
export function languageName(code) {
  try {
    const n = new Intl.DisplayNames([code], { type: 'language' }).of(code);
    return n ? n.charAt(0).toUpperCase() + n.slice(1) : code;
  } catch {
    return code;
  }
}
