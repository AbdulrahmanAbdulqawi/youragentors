// The project's way, layer 1 (item W1): how a project writes code, counted from its files. Pure: no I/O.
//
// Plain code, no model. The files are the ones the index reads anyway; their text is data and only ever counted.
// Each habit comes with its share ("2 spaces, in 97% of indented lines"), and a habit that most of the code does not
// follow is "mixed": a split project has no single right answer, so nothing is suggested or checked for it.

/** A habit counts when at least this share of the code follows it (decision W-D6: 80%). */
export const HABIT_THRESHOLD = 0.8;

/** Below these counts there is too little to tell, and the habit is left out rather than guessed. */
export const MIN_COUNTS = {
  indentedLines: 20,
  strings: 10,
  statements: 10,
  files: 3,
  testFiles: 2,
  lines: 50,
} as const;

/** A language needs at least this many files to be measured at all. */
export const MIN_LANGUAGE_FILES = 3;

export type Language =
  | "csharp"
  | "typescript"
  | "javascript"
  | "python"
  | "dart"
  | "java"
  | "kotlin"
  | "go"
  | "rust"
  | "ruby"
  | "php"
  | "swift";

const EXTENSIONS: Record<string, Language> = {
  ".cs": "csharp",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".py": "python",
  ".dart": "dart",
  ".java": "java",
  ".kt": "kotlin",
  ".go": "go",
  ".rs": "rust",
  ".rb": "ruby",
  ".php": "php",
  ".swift": "swift",
};

export const LANGUAGE_NAMES: Record<Language, string> = {
  csharp: "C#",
  typescript: "TypeScript",
  javascript: "JavaScript",
  python: "Python",
  dart: "Dart",
  java: "Java",
  kotlin: "Kotlin",
  go: "Go",
  rust: "Rust",
  ruby: "Ruby",
  php: "PHP",
  swift: "Swift",
};

/** What starts a line comment, per language; quotes and semicolons are not counted after it. */
const LINE_COMMENT: Record<Language, string> = {
  csharp: "//",
  typescript: "//",
  javascript: "//",
  python: "#",
  dart: "//",
  java: "//",
  kotlin: "//",
  go: "//",
  rust: "//",
  ruby: "#",
  php: "//",
  swift: "//",
};

/** Languages where the choice of quote for a string is a habit (in the others it means something). */
const QUOTE_LANGUAGES = new Set<Language>(["typescript", "javascript", "python", "dart"]);
/** Languages where ending a statement with a semicolon is optional, so whether one does is a habit. */
const SEMICOLON_LANGUAGES = new Set<Language>(["typescript", "javascript"]);

export function languageOf(path: string): Language | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return undefined;
  if (/\.d\.[cm]?ts$/.test(name)) return undefined; // type declarations follow their generator, not the team
  return EXTENSIONS[name.slice(dot)];
}

export type Indentation = "tabs" | "2 spaces" | "3 spaces" | "4 spaces" | "8 spaces";
export type NameCase = "PascalCase" | "camelCase" | "kebab-case" | "snake_case";
export type TestPlace = "beside the code" | "in a test folder";

export interface Habit<V extends string> {
  /** What most of the code does, or "mixed" when no value reaches the threshold. */
  value: V | "mixed";
  /** The most common value, even when it is not enough to count. */
  top: V;
  /** The top value's share of what was counted, 0 to 1. */
  share: number;
  /** How many lines, strings, statements or files were counted. */
  counted: number;
}

export interface LanguageHabits {
  language: Language;
  /** Files of this language that were measured. */
  files: number;
  indentation?: Habit<Indentation>;
  lineEndings?: Habit<"LF" | "CRLF">;
  finalNewline?: Habit<"yes" | "no">;
  quotes?: Habit<"single" | "double">;
  semicolons?: Habit<"yes" | "no">;
  fileNames?: Habit<NameCase>;
  /** The 95th percentile of non-blank line lengths, in characters. */
  lineLength?: { p95: number; lines: number };
  tests?: { files: number; place: Habit<TestPlace>; naming?: Habit<string> };
}

export interface MeasuredFile {
  path: string;
  text: string;
}

/** A tally of values with weights, turned into a habit. */
function habitOf<V extends string>(tally: Map<V, number>, min: number, threshold: number): Habit<V> | undefined {
  let counted = 0;
  let top: V | undefined;
  let best = 0;
  for (const [value, n] of tally) {
    counted += n;
    if (n > best) {
      best = n;
      top = value;
    }
  }
  if (top === undefined || counted < min) return undefined;
  const share = best / counted;
  return { value: share >= threshold ? top : "mixed", top, share, counted };
}

const add = <V extends string>(tally: Map<V, number>, value: V, n = 1): void => {
  tally.set(value, (tally.get(value) ?? 0) + n);
};

/** One line's code with its strings and line comment taken out, and the strings it holds by quote. */
interface ScannedLine {
  code: string;
  single: number;
  double: number;
  /** A quote that does not close on this line: an apostrophe in text, or a string that goes on. */
  open: boolean;
}

function closeOf(line: string, from: number, quote: string): number {
  for (let j = from; j < line.length; j++) {
    if (line[j] === "\\") {
      j++;
      continue;
    }
    if (line[j] === quote) return j;
  }
  return -1;
}

export function scanLine(line: string, comment: string): ScannedLine {
  let code = "";
  let single = 0;
  let double = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (line.startsWith(comment, i)) break;
    if (c === "'" || c === '"' || c === "`") {
      const triple = c !== "`" && line.startsWith(c.repeat(3), i);
      const end = triple ? line.indexOf(c.repeat(3), i + 3) : closeOf(line, i + 1, c);
      if (end < 0) return { code: code + line.slice(i), single, double, open: true };
      // A Python docstring's triple quotes are not the habit for strings; nor is a template literal.
      if (!triple && c === "'") single++;
      if (!triple && c === '"') double++;
      code += `${c}${c}`;
      i = triple ? end + 2 : end;
      continue;
    }
    code += c;
  }
  return { code, single, double, open: false };
}

const BLOCK_COMMENT_LINE = /^(\/\*|\*|\*\/)/;
const STATEMENT_START = /^(?:export\s+)?(?:const|let|var)\s|^return\b|^throw\s|^break\b|^continue\b|^import\s.*\bfrom\s*['"]|^import\s+['"]/;
const CONTINUES = /(?:[{([,=+\-*/%&|?:<>!.]|=>)$/;

function balanced(code: string): boolean {
  let round = 0;
  let square = 0;
  let curly = 0;
  for (const c of code) {
    if (c === "(") round++;
    else if (c === ")") round--;
    else if (c === "[") square++;
    else if (c === "]") square--;
    else if (c === "{") curly++;
    else if (c === "}") curly--;
  }
  return round === 0 && square === 0 && curly === 0;
}

/** Whether a whole statement on one line ends with a semicolon; undefined when the line is not one. */
export function semicolonOf(trimmed: string, scanned: ScannedLine): boolean | undefined {
  if (scanned.open || !STATEMENT_START.test(trimmed)) return undefined;
  const code = scanned.code.trimEnd();
  if (code.endsWith(";")) return true;
  if (CONTINUES.test(code) || !balanced(code)) return undefined; // the statement goes on below
  return false;
}

/** How one file is indented, and how many of its lines are. */
function fileIndentation(lines: readonly string[]): { style: Indentation | undefined; indented: number } {
  let tabs = 0;
  let spaces = 0;
  let previous: number | undefined = 0;
  const steps = new Map<number, number>();
  for (const line of lines) {
    if (line.trim() === "") continue;
    const lead = /^[ \t]*/.exec(line)![0];
    if (lead === "") {
      previous = 0;
      continue;
    }
    if (lead.startsWith("\t")) {
      tabs++;
      previous = undefined;
      continue;
    }
    if (!/^ +$/.test(lead)) continue;
    spaces++;
    const width = lead.length;
    if (previous !== undefined) {
      const step = Math.abs(width - previous);
      if (step === 2 || step === 3 || step === 4 || step === 8) steps.set(step, (steps.get(step) ?? 0) + 1);
    }
    previous = width;
  }
  const indented = tabs + spaces;
  if (indented === 0) return { style: undefined, indented };
  if (tabs > spaces) return { style: "tabs", indented };
  let unit: number | undefined;
  let best = 0;
  for (const [step, n] of [...steps].sort((a, b) => a[0] - b[0])) {
    if (n > best) {
      best = n;
      unit = step;
    }
  }
  return { style: unit === undefined ? undefined : (`${unit} spaces` as Indentation), indented };
}

/** The case a file is named in, from its name before the first dot; undefined when one word says nothing. */
export function nameCaseOf(path: string): NameCase | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name.startsWith(".") || name.startsWith("_")) return undefined;
  const stem = name.includes(".") ? name.slice(0, name.indexOf(".")) : name;
  if (/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(stem)) return "kebab-case";
  if (/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(stem)) return "snake_case";
  if (/^[A-Z][A-Za-z0-9]*$/.test(stem) && /[a-z]/.test(stem)) return "PascalCase";
  if (/^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(stem)) return "camelCase";
  return undefined;
}

const TEST_FOLDER = /^(?:tests?|__tests__|specs?)$|[.\-_](?:unit|integration|functional|e2e)?tests?$/i;

/** A test file's naming pattern ("*.test.ts", "*Tests.cs", "test_*.py"), or undefined when it has none. */
export function testPatternOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  let m = /\.(test|spec)\.([cm]?[jt]sx?)$/.exec(name);
  if (m) return `*.${m[1]}.${m[2]}`;
  if (/^test_.+\.py$/.test(name)) return "test_*.py";
  m = /_test\.(py|dart|go)$/.exec(name);
  if (m) return `*_test.${m[1]}`;
  m = /[a-z0-9](Tests?)\.(cs|java|kt)$/.exec(name);
  if (m) return `*${m[1]}.${m[2]}`;
  return undefined;
}

function inTestFolder(path: string): boolean {
  return path.split("/").slice(0, -1).some((segment) => TEST_FOLDER.test(segment));
}

function percentile95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(0.95 * (sorted.length - 1))] ?? 0;
}

/** Measures one language's files. */
function measureLanguage(language: Language, files: readonly MeasuredFile[], threshold: number): LanguageHabits {
  const indentation = new Map<Indentation, number>();
  const endings = new Map<"LF" | "CRLF", number>();
  const finalNewline = new Map<"yes" | "no", number>();
  const quotes = new Map<"single" | "double", number>();
  const semicolons = new Map<"yes" | "no", number>();
  const names = new Map<NameCase, number>();
  const places = new Map<TestPlace, number>();
  const patterns = new Map<string, number>();
  const lengths: number[] = [];
  let testFiles = 0;
  const comment = LINE_COMMENT[language];

  for (const { path, text } of files) {
    const newlines = (text.match(/\n/g) ?? []).length;
    if (newlines > 0) add(endings, (text.match(/\r\n/g) ?? []).length * 2 > newlines ? "CRLF" : "LF");
    if (text.length > 0) add(finalNewline, text.endsWith("\n") ? "yes" : "no");
    const lines = text.replace(/\r\n?/g, "\n").split("\n");

    const { style, indented } = fileIndentation(lines);
    if (style) add(indentation, style, indented);

    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      lengths.push(line.length);
      if (BLOCK_COMMENT_LINE.test(trimmed) || trimmed.startsWith(comment)) continue;
      const scanned = scanLine(trimmed, comment);
      if (QUOTE_LANGUAGES.has(language)) {
        if (scanned.single > 0) add(quotes, "single", scanned.single);
        if (scanned.double > 0) add(quotes, "double", scanned.double);
      }
      if (SEMICOLON_LANGUAGES.has(language)) {
        const ends = semicolonOf(trimmed, scanned);
        if (ends !== undefined) add(semicolons, ends ? "yes" : "no");
      }
    }

    const nameCase = nameCaseOf(path);
    if (nameCase) add(names, nameCase);
    const pattern = testPatternOf(path);
    if (pattern || inTestFolder(path)) {
      testFiles++;
      add(places, inTestFolder(path) ? "in a test folder" : "beside the code");
      if (pattern) add(patterns, pattern);
    }
  }

  const result: LanguageHabits = { language, files: files.length };
  const indent = habitOf(indentation, MIN_COUNTS.indentedLines, threshold);
  if (indent) result.indentation = indent;
  const ending = habitOf(endings, MIN_COUNTS.files, threshold);
  if (ending) result.lineEndings = ending;
  const final = habitOf(finalNewline, MIN_COUNTS.files, threshold);
  if (final) result.finalNewline = final;
  const quote = habitOf(quotes, MIN_COUNTS.strings, threshold);
  if (quote) result.quotes = quote;
  const semicolon = habitOf(semicolons, MIN_COUNTS.statements, threshold);
  if (semicolon) result.semicolons = semicolon;
  const name = habitOf(names, MIN_COUNTS.files, threshold);
  if (name) result.fileNames = name;
  if (lengths.length >= MIN_COUNTS.lines) result.lineLength = { p95: percentile95(lengths), lines: lengths.length };
  const place = habitOf(places, MIN_COUNTS.testFiles, threshold);
  if (place) {
    const naming = habitOf(patterns, MIN_COUNTS.testFiles, threshold);
    result.tests = { files: testFiles, place, ...(naming ? { naming } : {}) };
  }
  return result;
}

/**
 * The habits of each language with at least MIN_LANGUAGE_FILES files, most files first. Files of no known language
 * are not measured. Never throws on what a file holds.
 */
export function measureHabits(files: readonly MeasuredFile[], threshold = HABIT_THRESHOLD): LanguageHabits[] {
  const byLanguage = new Map<Language, MeasuredFile[]>();
  for (const file of files) {
    const language = languageOf(file.path);
    if (!language) continue;
    const list = byLanguage.get(language) ?? [];
    list.push(file);
    byLanguage.set(language, list);
  }
  return [...byLanguage]
    .filter(([, list]) => list.length >= MIN_LANGUAGE_FILES)
    .map(([language, list]) => measureLanguage(language, list, threshold))
    .sort((a, b) => b.files - a.files || a.language.localeCompare(b.language));
}

const pct = (share: number): string => `${Math.round(share * 100)}%`;
const said = <V extends string>(habit: Habit<V> | undefined, words: (v: V) => string): string | undefined =>
  habit === undefined ? undefined : habit.value === "mixed" ? `mixed ${words(habit.top)} (${pct(habit.share)})` : `${words(habit.value)} ${pct(habit.share)}`;

/** One line per language, for the index's log: "TypeScript (40 files): 2 spaces 98%, single quotes 95%, …". */
export function describeHabits(all: readonly LanguageHabits[]): string[] {
  return all.map((h) => {
    const parts = [
      said(h.indentation, (v) => v),
      said(h.quotes, (v) => `${v} quotes`),
      said(h.semicolons, (v) => (v === "yes" ? "semicolons" : "no semicolons")),
      said(h.fileNames, (v) => `${v} names`),
      said(h.lineEndings, (v) => v),
      h.lineLength ? `lines to ${h.lineLength.p95}` : undefined,
      h.tests ? said(h.tests.place, (v) => `tests ${v}`) : undefined,
      h.tests?.naming ? said(h.tests.naming, (v) => `named ${v}`) : undefined,
    ].filter((p): p is string => p !== undefined);
    return `${LANGUAGE_NAMES[h.language]} (${h.files} files): ${parts.join(", ") || "too little to tell"}`;
  });
}
