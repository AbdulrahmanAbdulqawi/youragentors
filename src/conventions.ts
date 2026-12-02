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

/** How some lines are indented (a file's, or a change's new lines), and how many of them are. */
export function fileIndentation(lines: readonly string[]): { style: Indentation | undefined; indented: number } {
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

// ---------------------------------------------------------------------------------------------------------------------
// The project's way, layer 2 (item W2): the rules a project set itself, and its areas. Still pure: files are read
// through the `read` the caller passes, and only a few plain values are taken from them.

export interface SettingsFile {
  path: string;
  /** The tool it configures, in plain words. */
  tool: string;
}

export type SettingHabit = "indentation" | "quotes" | "semicolons" | "lineEndings" | "finalNewline" | "lineLength" | "strict";

/** A value a tool's settings file sets for one language. It wins over the measured habit. */
export interface SettingValue {
  language: Language;
  habit: SettingHabit;
  value: string;
  /** Where it is set: "path:line". */
  from: string;
}

/** A setting the code does not follow (or follows in less than the threshold), said so rather than hidden. */
export interface Disagreement {
  language: Language;
  habit: SettingHabit;
  setting: string;
  from: string;
  /** What the code does: the habit's value ("mixed" included), or the measured line length. */
  code: string;
  share: number;
}

export type AreaKind = "node" | "dotnet" | "dart" | "python" | "go" | "rust" | "java" | "ruby" | "php";

/** A folder with a project file of its own: a part of the project with its own tools and habits. */
export interface Area {
  /** The folder, "." for the root. */
  path: string;
  kind: AreaKind;
  file: string;
}

/** What the index stores in `repos.conventions`: layers 1 and 2, at one commit. */
export interface ProjectProfile {
  commit: string | null;
  habits: LanguageHabits[];
  settings: { files: SettingsFile[]; values: SettingValue[]; disagreements: Disagreement[] };
  /** Files written for people and agents (CLAUDE.md, CONTRIBUTING.md, …): listed only; their text is data for W3. */
  rulesFiles: string[];
  areas: Area[];
}

const SETTINGS_FILES: ReadonlyArray<[RegExp, string]> = [
  [/(^|\/)\.editorconfig$/, "EditorConfig"],
  [/(^|\/)(\.prettierrc(\.(json|ya?ml|js|cjs|mjs|toml))?|prettier\.config\.[cm]?js)$/, "Prettier"],
  [/(^|\/)(\.eslintrc(\.(json|ya?ml|js|cjs))?|eslint\.config\.[cm]?[jt]s)$/, "ESLint"],
  [/(^|\/)biome\.jsonc?$/, "Biome"],
  [/(^|\/)tsconfig(\.[^/]+)?\.json$/, "TypeScript"],
  [/(^|\/)stylecop\.json$/i, "StyleCop"],
  [/(^|\/)Directory\.Build\.props$/i, ".NET build settings"],
  [/(^|\/)\.globalconfig$|\.ruleset$/i, ".NET analyzers"],
  [/(^|\/)analysis_options\.yaml$/, "Dart analyzer"],
  [/(^|\/)(ruff\.toml|\.ruff\.toml|\.flake8|\.pylintrc)$/, "Python linters"],
  [/(^|\/)\.rubocop\.yml$/, "RuboCop"],
  [/(^|\/)\.?rustfmt\.toml$/, "rustfmt"],
  [/(^|\/)\.golangci\.ya?ml$/, "golangci-lint"],
  [/(^|\/)\.stylelintrc(\.[a-z]+)?$/, "Stylelint"],
  [/(^|\/)\.clang-format$/, "clang-format"],
];

const RULES_FILE =
  /(^|\/)(CLAUDE|AGENTS?|GEMINI|CONTRIBUTING|CONVENTIONS|CODING[_-]?(STANDARDS|GUIDELINES)|STYLE[_-]?GUIDE)\.md$|(^|\/)\.(cursorrules|windsurfrules|clinerules)$|(^|\/)\.cursor\/rules\/[^/]+\.mdc?$|(^|\/)\.github\/(copilot-instructions\.md|instructions\/[^/]+\.instructions\.md)$|(^|\/)docs?\/(adr|adrs|decisions)\/[^/]+\.md$/i;

const AREA_FILES: ReadonlyArray<[RegExp, AreaKind]> = [
  [/(^|\/)package\.json$/, "node"],
  [/\.(cs|fs|vb)proj$/i, "dotnet"],
  [/(^|\/)pubspec\.yaml$/, "dart"],
  [/(^|\/)(pyproject\.toml|setup\.py)$/, "python"],
  [/(^|\/)go\.mod$/, "go"],
  [/(^|\/)Cargo\.toml$/, "rust"],
  [/(^|\/)(pom\.xml|build\.gradle(\.kts)?)$/, "java"],
  [/(^|\/)Gemfile$/, "ruby"],
  [/(^|\/)composer\.json$/, "php"],
];

/** At most this many rules files and areas are listed, so a monorepo's profile stays small. */
export const MAX_RULES_FILES = 40;
export const MAX_AREAS = 100;

const depth = (path: string): number => path.split("/").length;
const byDepthThenPath = (a: string, b: string): number => depth(a) - depth(b) || a.localeCompare(b);
const folderOf = (file: string): string => (file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".");

/** A file name each language's files have, to ask an EditorConfig section whether it covers that language. */
const SAMPLE_NAME: Record<Language, string> = {
  csharp: "x.cs",
  typescript: "x.ts",
  javascript: "x.js",
  python: "x.py",
  dart: "x.dart",
  java: "X.java",
  kotlin: "x.kt",
  go: "x.go",
  rust: "x.rs",
  ruby: "x.rb",
  php: "x.php",
  swift: "x.swift",
};

/** An EditorConfig section glob as a regular expression over a file name (or a path, when it has a slash). */
export function editorConfigGlob(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      out += ".*";
      i++;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end < 0) {
        out += "\\{";
        continue;
      }
      out += `(?:${glob.slice(i + 1, end).split(",").map((part) => part.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")).join("|")})`;
      i = end;
    } else out += c.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

interface ConfigLine {
  key: string;
  value: string;
  line: number;
}

/** The sections of an EditorConfig file, in order: later ones win, as EditorConfig says. */
function editorConfigSections(text: string): { glob: RegExp; props: ConfigLine[] }[] {
  const sections: { glob: RegExp; props: ConfigLine[] }[] = [];
  text.replace(/\r\n?/g, "\n").split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) return;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) {
      sections.push({ glob: editorConfigGlob(header[1]!.replace(/^\//, "")), props: [] });
      return;
    }
    const kv = /^([A-Za-z_]+)\s*[=:]\s*(.*)$/.exec(line);
    if (kv && sections.length > 0) sections.at(-1)!.props.push({ key: kv[1]!.toLowerCase(), value: kv[2]!.trim().toLowerCase(), line: i + 1 });
  });
  return sections;
}

const SPACE_WIDTHS = new Set(["2", "3", "4", "8"]);

/** The values the root .editorconfig sets for each measured language. */
export function editorConfigValues(path: string, text: string, languages: readonly Language[]): SettingValue[] {
  const sections = editorConfigSections(text);
  const values: SettingValue[] = [];
  for (const language of languages) {
    const props = new Map<string, ConfigLine>();
    for (const section of sections) {
      if (section.glob.test(SAMPLE_NAME[language])) for (const p of section.props) props.set(p.key, p);
    }
    const at = (p: ConfigLine): string => `${path}:${p.line}`;
    const style = props.get("indent_style");
    const size = props.get("indent_size");
    if (style?.value === "tab") values.push({ language, habit: "indentation", value: "tabs", from: at(style) });
    else if (style?.value === "space" && size && SPACE_WIDTHS.has(size.value)) {
      values.push({ language, habit: "indentation", value: `${size.value} spaces`, from: at(size) });
    }
    const eol = props.get("end_of_line");
    if (eol?.value === "lf" || eol?.value === "crlf") values.push({ language, habit: "lineEndings", value: eol.value.toUpperCase(), from: at(eol) });
    const final = props.get("insert_final_newline");
    if (final?.value === "true" || final?.value === "false") {
      values.push({ language, habit: "finalNewline", value: final.value === "true" ? "yes" : "no", from: at(final) });
    }
    const max = props.get("max_line_length");
    if (max && /^\d{2,3}$/.test(max.value)) values.push({ language, habit: "lineLength", value: max.value, from: at(max) });
    const quote = props.get("quote_type");
    if (QUOTE_LANGUAGES.has(language) && (quote?.value === "single" || quote?.value === "double")) {
      values.push({ language, habit: "quotes", value: quote.value, from: at(quote) });
    }
  }
  return values;
}

/** JSON with comments and trailing commas (tsconfig.json, .prettierrc), as JSON. Strings are left whole. */
export function stripJsonComments(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      const end = closeOf(text, i + 1, '"');
      if (end < 0) return out + text.slice(i);
      out += text.slice(i, end + 1);
      i = end;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 1;
    } else out += c;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

const lineOfKey = (text: string, key: string): number => {
  const index = text.split("\n").findIndex((line) => new RegExp(`(^|["'\\s])${key}["']?\\s*:`).test(line));
  return index < 0 ? 1 : index + 1;
};

/** The values a Prettier file sets, for the measured languages Prettier formats. JSON or simple YAML. */
export function prettierValues(path: string, text: string, languages: readonly Language[]): SettingValue[] {
  let options: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(text));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) options = parsed as Record<string, unknown>;
  } catch {
    options = {};
    for (const line of text.split("\n")) {
      const kv = /^([A-Za-z]+)\s*:\s*['"]?([^'"#\s]+)['"]?\s*(#.*)?$/.exec(line.trim());
      if (kv) options[kv[1]!] = kv[2] === "true" ? true : kv[2] === "false" ? false : /^\d+$/.test(kv[2]!) ? Number(kv[2]) : kv[2];
    }
  }
  if (!options) return [];
  const values: SettingValue[] = [];
  const from = (key: string): string => `${path}:${lineOfKey(text, key)}`;
  for (const language of languages.filter((l) => l === "typescript" || l === "javascript")) {
    if (options.useTabs === true) values.push({ language, habit: "indentation", value: "tabs", from: from("useTabs") });
    else if (typeof options.tabWidth === "number" && SPACE_WIDTHS.has(String(options.tabWidth))) {
      values.push({ language, habit: "indentation", value: `${options.tabWidth} spaces`, from: from("tabWidth") });
    }
    if (typeof options.singleQuote === "boolean") values.push({ language, habit: "quotes", value: options.singleQuote ? "single" : "double", from: from("singleQuote") });
    if (typeof options.semi === "boolean") values.push({ language, habit: "semicolons", value: options.semi ? "yes" : "no", from: from("semi") });
    if (typeof options.printWidth === "number" && options.printWidth >= 40 && options.printWidth <= 400) {
      values.push({ language, habit: "lineLength", value: String(options.printWidth), from: from("printWidth") });
    }
    if (options.endOfLine === "lf" || options.endOfLine === "crlf") values.push({ language, habit: "lineEndings", value: options.endOfLine.toUpperCase(), from: from("endOfLine") });
  }
  return values;
}

/** Whether the root tsconfig.json turns `strict` on or off; nothing when it does not say, or cannot be read. */
export function tsconfigValues(path: string, text: string): SettingValue[] {
  try {
    const parsed = JSON.parse(stripJsonComments(text)) as { compilerOptions?: { strict?: unknown } };
    const strict = parsed?.compilerOptions?.strict;
    if (typeof strict !== "boolean") return [];
    return [{ language: "typescript", habit: "strict", value: strict ? "on" : "off", from: `${path}:${lineOfKey(text, "strict")}` }];
  } catch {
    return [];
  }
}

const pctOf = (share: number): string => `${Math.round(share * 100)}%`;

/** The settings the code does not follow. Tools win, and the person is told where code and tool part ways. */
export function disagreementsOf(values: readonly SettingValue[], habits: readonly LanguageHabits[]): Disagreement[] {
  const out: Disagreement[] = [];
  for (const v of values) {
    const h = habits.find((x) => x.language === v.language);
    if (!h) continue;
    if (v.habit === "lineLength") {
      if (h.lineLength && h.lineLength.p95 > Number(v.value)) {
        out.push({ language: v.language, habit: v.habit, setting: v.value, from: v.from, code: `${h.lineLength.p95} (95% of lines)`, share: 0.95 });
      }
      continue;
    }
    if (v.habit === "strict") continue;
    const habit = h[v.habit] as Habit<string> | undefined;
    if (!habit || habit.value === v.value) continue;
    const code = habit.value === "mixed" ? `mixed: ${habit.top} ${pctOf(habit.share)}` : habit.value;
    out.push({ language: v.language, habit: v.habit, setting: v.value, from: v.from, code, share: habit.share });
  }
  return out;
}

/**
 * Layers 1 and 2 at one commit: the habits measured from `measured` (the texts the index read), the settings and
 * rules files and areas found among `paths`, and the values the root .editorconfig, Prettier file and tsconfig.json
 * set. `read` gives a tracked file's text, or undefined. Never throws on what a file holds.
 */
export async function buildProfile(
  commit: string | undefined,
  paths: readonly string[],
  measured: readonly MeasuredFile[],
  read: (path: string) => Promise<string | undefined>,
): Promise<ProjectProfile> {
  const habits = measureHabits(measured);
  const languages = habits.map((h) => h.language);
  const files: SettingsFile[] = [];
  for (const path of paths) {
    const found = SETTINGS_FILES.find(([pattern]) => pattern.test(path));
    if (found) files.push({ path, tool: found[1] });
  }
  files.sort((a, b) => byDepthThenPath(a.path, b.path));

  const values: SettingValue[] = [];
  if (paths.includes(".editorconfig")) {
    const text = await read(".editorconfig");
    if (text !== undefined) values.push(...editorConfigValues(".editorconfig", text, languages));
  }
  // A tool's own file wins over EditorConfig for what both set, so Prettier's values come after and replace.
  const prettier = [".prettierrc", ".prettierrc.json", ".prettierrc.yaml", ".prettierrc.yml"].find((p) => paths.includes(p));
  if (prettier) {
    const text = await read(prettier);
    if (text !== undefined) {
      for (const v of prettierValues(prettier, text, languages)) {
        const same = values.findIndex((x) => x.language === v.language && x.habit === v.habit);
        if (same >= 0) values.splice(same, 1);
        values.push(v);
      }
    }
  }
  if (paths.includes("tsconfig.json") && languages.includes("typescript")) {
    const text = await read("tsconfig.json");
    if (text !== undefined) values.push(...tsconfigValues("tsconfig.json", text));
  }

  const rulesFiles = paths.filter((p) => RULES_FILE.test(p)).sort(byDepthThenPath).slice(0, MAX_RULES_FILES);
  const seen = new Set<string>();
  const areas: Area[] = [];
  for (const path of [...paths].sort(byDepthThenPath)) {
    const found = AREA_FILES.find(([pattern]) => pattern.test(path));
    if (!found) continue;
    const area: Area = { path: folderOf(path), kind: found[1], file: path };
    const key = `${area.path} ${area.kind}`;
    if (seen.has(key) || areas.length >= MAX_AREAS) continue;
    seen.add(key);
    areas.push(area);
  }

  return {
    commit: commit ?? null,
    habits,
    settings: { files, values, disagreements: disagreementsOf(values, habits) },
    rulesFiles,
    areas,
  };
}

/** One line for the index's log. */
export function describeProfile(profile: ProjectProfile): string {
  const parts = [
    describeHabits(profile.habits).join("; ") || "no language with enough files to measure",
    `settings: ${profile.settings.files.map((f) => f.path).join(", ") || "none"}`,
    `rules files: ${profile.rulesFiles.join(", ") || "none"}`,
    `areas: ${profile.areas.length}`,
  ];
  const d = profile.settings.disagreements.length;
  if (d > 0) parts.push(`${d} setting${d === 1 ? "" : "s"} the code does not follow`);
  return parts.join(" | ");
}

// ---------------------------------------------------------------------------------------------------------------------
// Item W7 (and W8): how some lines are written, counted the same way as the habits, for checking a change's added lines.

export interface LineStyle {
  indentedWithTabs: number;
  indentedWithSpaces: number;
  single: number;
  double: number;
  withSemicolon: number;
  withoutSemicolon: number;
}

/** Counts how `lines` of one language are indented, quoted and ended, as measureHabits counts a project. Pure. */
export function lineStyle(lines: readonly string[], language: Language): LineStyle {
  const style: LineStyle = { indentedWithTabs: 0, indentedWithSpaces: 0, single: 0, double: 0, withSemicolon: 0, withoutSemicolon: 0 };
  const comment = LINE_COMMENT[language];
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (line.startsWith("\t")) style.indentedWithTabs++;
    else if (line.startsWith(" ")) style.indentedWithSpaces++;
    if (BLOCK_COMMENT_LINE.test(trimmed) || trimmed.startsWith(comment)) continue;
    const scanned = scanLine(trimmed, comment);
    if (QUOTE_LANGUAGES.has(language)) {
      style.single += scanned.single;
      style.double += scanned.double;
    }
    if (SEMICOLON_LANGUAGES.has(language)) {
      const ends = semicolonOf(trimmed, scanned);
      if (ends === true) style.withSemicolon++;
      if (ends === false) style.withoutSemicolon++;
    }
  }
  return style;
}

/** The lines a unified diff adds, per file: the "+" lines, not the "+++" headers. Pure. */
export function addedLinesByFile(patch: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let file: string | undefined;
  for (const line of patch.split("\n")) {
    const header = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
    if (header) {
      file = header[1] === "/dev/null" ? undefined : header[1];
      continue;
    }
    if (file && line.startsWith("+")) out.set(file, [...(out.get(file) ?? []), line.slice(1)]);
  }
  return out;
}
