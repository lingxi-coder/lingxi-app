import { tr } from '../i18n/locale';
import { useI18n } from '../i18n/useI18n';
import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';

import { useT } from '../theme/ThemeContext';
import { Icon } from './Icon';

export const EXPLICIT_HIGHLIGHT_MAX_CHARS = 100_000;
export const AUTO_HIGHLIGHT_MAX_CHARS = 20_000;

type Highlighter = typeof import('highlight.js/lib/core').default;
let hljs: Highlighter | undefined;
let commonReady = false;
const loading = new Map<string, Promise<void>>();

// Named languages and auto-detection share the same split modules.
const commonGrammars = {
  'xml': () => import('highlight.js/lib/languages/xml'),
  'bash': () => import('highlight.js/lib/languages/bash'),
  'c': () => import('highlight.js/lib/languages/c'),
  'cpp': () => import('highlight.js/lib/languages/cpp'),
  'csharp': () => import('highlight.js/lib/languages/csharp'),
  'css': () => import('highlight.js/lib/languages/css'),
  'markdown': () => import('highlight.js/lib/languages/markdown'),
  'diff': () => import('highlight.js/lib/languages/diff'),
  'ruby': () => import('highlight.js/lib/languages/ruby'),
  'go': () => import('highlight.js/lib/languages/go'),
  'graphql': () => import('highlight.js/lib/languages/graphql'),
  'ini': () => import('highlight.js/lib/languages/ini'),
  'java': () => import('highlight.js/lib/languages/java'),
  'javascript': () => import('highlight.js/lib/languages/javascript'),
  'json': () => import('highlight.js/lib/languages/json'),
  'kotlin': () => import('highlight.js/lib/languages/kotlin'),
  'less': () => import('highlight.js/lib/languages/less'),
  'lua': () => import('highlight.js/lib/languages/lua'),
  'makefile': () => import('highlight.js/lib/languages/makefile'),
  'perl': () => import('highlight.js/lib/languages/perl'),
  'objectivec': () => import('highlight.js/lib/languages/objectivec'),
  'php': () => import('highlight.js/lib/languages/php'),
  'php-template': () => import('highlight.js/lib/languages/php-template'),
  'plaintext': () => import('highlight.js/lib/languages/plaintext'),
  'python': () => import('highlight.js/lib/languages/python'),
  'python-repl': () => import('highlight.js/lib/languages/python-repl'),
  'r': () => import('highlight.js/lib/languages/r'),
  'rust': () => import('highlight.js/lib/languages/rust'),
  'scss': () => import('highlight.js/lib/languages/scss'),
  'shell': () => import('highlight.js/lib/languages/shell'),
  'sql': () => import('highlight.js/lib/languages/sql'),
  'swift': () => import('highlight.js/lib/languages/swift'),
  'yaml': () => import('highlight.js/lib/languages/yaml'),
  'typescript': () => import('highlight.js/lib/languages/typescript'),
  'vbnet': () => import('highlight.js/lib/languages/vbnet'),
  'wasm': () => import('highlight.js/lib/languages/wasm'),
};

const detectionLanguages = Object.keys(commonGrammars);
const grammars = {
  ...commonGrammars,
  scala: () => import('highlight.js/lib/languages/scala'),
  dockerfile: () => import('highlight.js/lib/languages/dockerfile'),
};

function grammarKey(language?: string) {
  const name = normalizedLanguage(language);
  if (!name) return 'auto';
  return Object.prototype.hasOwnProperty.call(grammars, name) ? name as keyof typeof grammars : undefined;
}

function available(key: ReturnType<typeof grammarKey>) {
  return key === 'auto' ? commonReady : !key || !!hljs?.getLanguage(key);
}

export function loadCodeHighlighter(language?: string): Promise<void> {
  const key = grammarKey(language);
  if (!key || available(key)) return Promise.resolve();
  const pending = loading.get(key);
  if (pending) return pending;
  const task = (key === 'auto'
    ? Promise.all(detectionLanguages.map(loadCodeHighlighter)).then(() => { commonReady = true; })
    : Promise.all([import('highlight.js/lib/core'), grammars[key]()]).then(([core, grammar]) => {
      hljs ??= core.default;
      if (!hljs.getLanguage(key)) hljs.registerLanguage(key, grammar.default);
    })).finally(() => loading.delete(key));
  loading.set(key, task);
  return task;
}

export function useCodeHighlighter(enabled: boolean, language?: string) {
  const key = grammarKey(language);
  const [, refresh] = useState(0);
  const ready = enabled && available(key);
  useEffect(() => {
    if (!enabled || ready) return;
    let active = true;
    void loadCodeHighlighter(language).then(() => {
      if (active) refresh(n => n + 1);
    }, () => { /* Retain the plain text. A later mount can retry. */ });
    return () => { active = false; };
  }, [enabled, language, ready]);
  return ready;
}

const LANGUAGE_ALIASES: Readonly<Record<string, string>> = {
  'atom': 'xml',
  'c#': 'csharp',
  'c++': 'cpp',
  'cc': 'cpp',
  'cjs': 'javascript',
  'console': 'shell',
  'cs': 'csharp',
  'cts': 'typescript',
  'cxx': 'cpp',
  'gemspec': 'ruby',
  'golang': 'go',
  'gql': 'graphql',
  'gyp': 'python',
  'h': 'c',
  'h++': 'cpp',
  'hh': 'cpp',
  'hpp': 'cpp',
  'html': 'xml',
  'hxx': 'cpp',
  'ipython': 'python',
  'irb': 'ruby',
  'js': 'javascript',
  'json5': 'json',
  'jsonc': 'json',
  'jsp': 'java',
  'jsx': 'javascript',
  'kt': 'kotlin',
  'ktm': 'kotlin',
  'kts': 'kotlin',
  'ktx': 'kotlin',
  'mak': 'makefile',
  'make': 'makefile',
  'md': 'markdown',
  'mjs': 'javascript',
  'mk': 'makefile',
  'mkd': 'markdown',
  'mkdown': 'markdown',
  'mm': 'objectivec',
  'mts': 'typescript',
  'obj-c': 'objectivec',
  'obj-c++': 'objectivec',
  'objc': 'objectivec',
  'objective-c++': 'objectivec',
  'patch': 'diff',
  'pl': 'perl',
  'plist': 'xml',
  'pluto': 'lua',
  'pm': 'perl',
  'podspec': 'ruby',
  'py': 'python',
  'pycon': 'python-repl',
  'rb': 'ruby',
  'rs': 'rust',
  'rss': 'xml',
  'sh': 'bash',
  'shellsession': 'shell',
  'svg': 'xml',
  'text': 'plaintext',
  'thor': 'ruby',
  'toml': 'ini',
  'ts': 'typescript',
  'tsx': 'typescript',
  'txt': 'plaintext',
  'vb': 'vbnet',
  'wsf': 'xml',
  'xhtml': 'xml',
  'xjb': 'xml',
  'xsd': 'xml',
  'xsl': 'xml',
  'yml': 'yaml',
  'zsh': 'bash',
};

const LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  bash: 'Shell',
  cpp: 'C++',
  csharp: 'C#',
  graphql: 'GraphQL',
  javascript: 'JavaScript',
  json: 'JSON',
  objectivec: 'Objective-C',
  'php-template': 'PHP',
  plaintext: 'Text',
  'python-repl': 'Python REPL',
  typescript: 'TypeScript',
  wasm: 'WebAssembly',
  xml: 'HTML / XML',
  yaml: 'YAML',
};

type HighlightedCode = {
  html?: string;
  language?: string;
  label: string;
};

function normalizedLanguage(language?: string): string | undefined {
  const normalized = language?.trim().toLowerCase().replace(/^language-/, '');
  if (!normalized) return undefined;
  return Object.prototype.hasOwnProperty.call(LANGUAGE_ALIASES, normalized) ? LANGUAGE_ALIASES[normalized] : normalized;
}

function languageLabel(language?: string): string {
  if (!language) return 'Code';
  return LANGUAGE_LABELS[language] ?? language.toUpperCase();
}

export function canHighlightCode(code: string, language?: string) {
  const normalized = normalizedLanguage(language);
  return code.length > 0 && normalized !== 'plaintext' &&
    code.length <= (normalized ? EXPLICIT_HIGHLIGHT_MAX_CHARS : AUTO_HIGHLIGHT_MAX_CHARS);
}

export function highlightCodeForDisplay(code: string, language: string | undefined, closed: boolean): HighlightedCode {
  const normalized = normalizedLanguage(language);
  const fallback = { language: normalized ?? language, label: languageLabel(normalized ?? language) };
  if (!closed || !hljs || !canHighlightCode(code, language)) return fallback;

  try {
    if (normalized) {
      if (!hljs.getLanguage(normalized)) return fallback;
      const highlighted = hljs.highlight(code, { language: normalized, ignoreIllegals: true });
      return { html: highlighted.value, language: normalized, label: languageLabel(normalized) };
    }
    const highlighted = hljs.highlightAuto(code, detectionLanguages);
    return {
      html: highlighted.value,
      language: highlighted.language,
      label: languageLabel(highlighted.language),
    };
  } catch {
    return fallback;
  }
}

export function syntaxVariables(syntax: ReturnType<typeof useT>['syntax']) {
  return {
    '--syntax-keyword': syntax.keyword,
    '--syntax-type': syntax.type_name,
    '--syntax-function': syntax.function,
    '--syntax-string': syntax.string_lit,
    '--syntax-number': syntax.number,
    '--syntax-comment': syntax.comment,
    '--syntax-punctuation': syntax.punctuation,
    '--syntax-operator': syntax.operator,
    '--syntax-variable': syntax.variable,
    '--syntax-constant': syntax.constant,
    '--syntax-attribute': syntax.attribute,
  };
}

export interface CodeBlockProps {
  id?: string;
  codeId?: string;
  code: string;
  language?: string;
  closed?: boolean;
  copyText?: string;
  variant?: 'message' | 'tool';
  preview?: ReactNode;
}

type CopyState = 'idle' | 'copied' | 'error';

export const CodeBlock = memo(function CodeBlock({
  id,
  codeId,
  code,
  language,
  closed = true,
  copyText = code,
  variant = 'message',
  preview,
}: CodeBlockProps) {
  const t = useT();
  useI18n();
  const ready = useCodeHighlighter(closed && preview == null && canHighlightCode(code, language), language);
  const highlighted = useMemo(
    () => highlightCodeForDisplay(code, language, ready),
    [ready, code, language],
  );
  const [copyState, setCopyState] = useState<CopyState>('idle');
  const resetTimer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => () => {
    if (resetTimer.current !== undefined) clearTimeout(resetTimer.current);
  }, []);

  const setTemporaryCopyState = (state: Exclude<CopyState, 'idle'>) => {
    if (resetTimer.current !== undefined) clearTimeout(resetTimer.current);
    setCopyState(state);
    resetTimer.current = setTimeout(() => setCopyState('idle'), state === 'copied' ? 1_500 : 2_000);
  };

  const copy = async () => {
    try {
      if (window.lingxi?.copyText) await window.lingxi.copyText(copyText);
      else if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(copyText);
      else throw new Error(tr("desktop_ui_clipboard_unavailable"));
      setTemporaryCopyState('copied');
    } catch {
      setTemporaryCopyState('error');
    }
  };

  const variables = {
    '--code-bg': t.windowBg,
    '--code-toolbar-bg': t.surface,
    '--code-border': t.border,
    '--code-text': t.syntax.plain,
    '--code-muted': t.text3,
    '--code-hover': t.surfaceHover,
    '--code-focus': t.accent,
    '--code-success': t.ok,
    '--code-error': t.danger,
    ...syntaxVariables(t.syntax),
  } as CSSProperties;
  // Syntax highlighting is cached independently of translated toolbar labels.
  const displayLanguage = !highlighted.language ? tr('drawer_tab_code')
    : normalizedLanguage(highlighted.language) === 'plaintext' ? tr('desktop_ui_plain_text') : highlighted.label;
  const copyLabel = copyState === 'copied' ? tr("chat_message_copied") : copyState === 'error' ? tr("desktop_ui_copy_failed") : tr("terminal_copy_button");

  return (
    <div id={id} className={`code-card code-card-${variant}`} style={variables}>
      <div className="code-card-toolbar">
        <span className="code-card-language mono">{displayLanguage}</span>
        <button
          type="button"
          className="code-card-copy"
          aria-label={tr("chat_copy_code")}
          data-state={copyState}
          onClick={() => { void copy(); }}
        >
          <Icon
            name={copyState === 'copied' ? 'check' : copyState === 'error' ? 'x' : 'copy'}
            size={13}
            stroke={copyState === 'idle' ? 1.7 : 2.2}
          />
          <span aria-live="polite">{copyLabel}</span>
        </button>
      </div>
      <div className="code-card-scroll" id={preview ? codeId : undefined}>
        {preview ?? <pre className="mono-code">
          {highlighted.html !== undefined ? (
            <code
              className="hljs"
              id={codeId}
              data-language={highlighted.language}
              dangerouslySetInnerHTML={{ __html: highlighted.html }}
            />
          ) : (
            <code id={codeId} data-language={highlighted.language}>{code}</code>
          )}
        </pre>}
      </div>
    </div>
  );
});
