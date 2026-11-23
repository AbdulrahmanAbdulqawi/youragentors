// The implementer's proposed edits: read from its reply, checked by code and
// applied in memory. Nothing here writes a file or changes a repository; the
// new contents are handed on to be built into a change somewhere DevCrew owns.
//
// The model read untrusted content before it wrote these edits, so each edit
// is checked as if it were hostile. A refused edit is listed with its reason;
// it is never applied, and never dropped silently.

import { z } from "zod";
import { skippedByName } from "./repo.ts";
import { checkRepoPath, lookUpFile, readBlobText } from "./review-tools.ts";
import { extractJson } from "./reviewer.ts";
import { allowsFile } from "./spec.ts";

export interface ImplementerReply {
  /** The edits as the model wrote them; each is checked by checkEdits. */
  edits: unknown[];
  /** What was done, what was not, and what the implementer is unsure of. */
  handoff: string;
}

export class ReplyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplyError";
  }
}

/**
 * Reads the implementer's reply. Throws ReplyError when it is not the JSON
 * object asked for, so a cut-off or garbled reply is never applied in part.
 * An empty edit list is a valid answer, as long as the handoff says why.
 */
export function parseImplementerReply(text: string): ImplementerReply {
  let json: unknown;
  try {
    json = extractJson(text);
  } catch (error) {
    throw new ReplyError(
      `The implementer's reply is not the JSON object asked for (${(error as Error).message}). ` +
        "If it stops part-way, the output limit cut it off: split the ticket into smaller ones. Nothing was applied.",
    );
  }
  const { edits, handoff } = (json ?? {}) as { edits?: unknown; handoff?: unknown };
  if (!Array.isArray(edits)) throw new ReplyError('The implementer\'s reply has no "edits" list. Nothing was applied.');
  if (typeof handoff !== "string" || handoff.trim() === "") {
    throw new ReplyError('The implementer\'s reply has no "handoff" note. Nothing was applied.');
  }
  return { edits, handoff: handoff.trim() };
}

/**
 * Reads the implementer's final reply when it had edit tools (v4 item B2):
 * the handoff, in plain words. A reply that is a JSON object is read as the
 * one-JSON reply, which still works: its edits are applied after the ones made
 * with tools. Throws ReplyError for a JSON reply that cannot be read (the
 * output limit cut it off) and for an empty reply.
 */
export function readFinalReply(text: string): ImplementerReply {
  const trimmed = text.trim();
  if (trimmed === "") throw new ReplyError("The implementer's final reply is empty: it has no handoff note. Nothing was applied.");
  if (!/^(\{|```)/.test(trimmed)) return { edits: [], handoff: trimmed };
  let json: unknown;
  try {
    json = extractJson(trimmed);
  } catch (error) {
    throw new ReplyError(
      `The implementer's reply is not the JSON object asked for (${(error as Error).message}). ` +
        "If it stops part-way, the output limit cut it off: split the ticket into smaller ones. Nothing was applied.",
    );
  }
  const { edits, handoff } = (json ?? {}) as { edits?: unknown; handoff?: unknown };
  if (edits !== undefined && !Array.isArray(edits)) throw new ReplyError('The implementer\'s reply has an "edits" value that is not a list. Nothing was applied.');
  if (typeof handoff !== "string" || handoff.trim() === "") {
    throw new ReplyError('The implementer\'s reply has no "handoff" note. Nothing was applied.');
  }
  return { edits: edits ?? [], handoff: handoff.trim() };
}

/** Why a file outside the spec is needed (v4 item B4, decision D10): one sentence for the person who accepts it. */
const whyOutside = z.string().max(500).optional();
const changeSchema = z
  .object({ file: z.string().min(1), find: z.string().min(1), replace: z.string(), why_outside: whyOutside })
  .strict();
const createSchema = z.object({ file: z.string().min(1), content: z.string(), why_outside: whyOutside }).strict();

/** The reason an edit to a file the spec does not name is refused when it gives no why_outside. */
export const OUTSIDE_SPEC = "the spec does not allow this file";

/** Folders whose files configure CI, at any depth. Compared in lower case. */
const CI_FOLDERS = new Set([".github", ".gitlab", ".circleci", ".buildkite"]);
/** Files that configure CI, at any depth. Compared in lower case. */
const CI_FILES = new Set([
  ".gitlab-ci.yml",
  "azure-pipelines.yml",
  "jenkinsfile",
  "bitbucket-pipelines.yml",
  ".travis.yml",
  ".drone.yml",
]);

/**
 * Why an implementer may never edit a path, or undefined when it may. Case is
 * ignored: on Windows and macOS `.GitHub/` is the same folder as `.github/`.
 */
export function forbiddenFile(path: string): string | undefined {
  const parts = path.toLowerCase().split("/");
  const name = parts.at(-1)!;
  if (parts.slice(0, -1).some((part) => CI_FOLDERS.has(part)) || CI_FILES.has(name)) {
    return "it is CI configuration, which DevCrew never changes";
  }
  if (name.startsWith(".env")) return "it is an environment file, which may hold secrets";
  const skipped = skippedByName(path);
  if (skipped === "generated") return "it is generated code; change its source instead";
  if (skipped === "extension") return "it is a binary, lock or media file";
  return undefined;
}

/** A file as it is at the base commit. */
export type BaseFile = { text: string } | { missing: true } | { refused: string };
export type ReadBase = (path: string) => Promise<BaseFile>;

/**
 * Reads files at the base commit from git's object store. Read-only. A file
 * that is not UTF-8 is refused: git hands its text over decoded as UTF-8, so
 * writing it back would silently change bytes on lines no edit touched.
 */
export const baseFileReader =
  (repoRoot: string, baseCommit: string): ReadBase =>
  async (path) => {
    const found = await lookUpFile(repoRoot, baseCommit, path);
    if (!("sha" in found)) return found;
    const blob = await readBlobText(repoRoot, found.sha);
    if ("text" in blob && blob.text.includes("�")) {
      return { refused: "it is not UTF-8 text, so it cannot be edited without changing other lines" };
    }
    return blob;
  };

export interface AcceptedEdit {
  /** Position in the reply's edit list, from 0. */
  index: number;
  /** The path, normalised. */
  file: string;
  kind: "change" | "create";
}

export interface RefusedEdit {
  index: number;
  /** The path as the model wrote it. */
  file: string;
  reason: string;
}

export interface CheckedEdits {
  handoff: string;
  accepted: AcceptedEdit[];
  refused: RefusedEdit[];
  /** The full new text of every file an accepted edit touched, in the order they were first touched. */
  files: Map<string, string>;
  /** Which of those files are new. */
  created: Set<string>;
  /**
   * Files the spec does not name that an edit changed or created anyway, each
   * with the implementer's reason (decision D10). A person must accept them
   * before the change can become a pull request.
   */
  outside: Array<{ file: string; why: string }>;
  /**
   * Set when the implementer stopped before it finished (v4 item B5): why, as
   * a reason the proposal is not ready, e.g. "stopped at the budget: …". The
   * edits it made are kept, built and shown.
   */
  unfinished?: string;
  /**
   * The EF Core migration the implementer asked for (2026-11-23, decided by Abdulrahman: "allow it to do so"): DevCrew
   * runs `dotnet ef migrations add` for it in the .NET test box after the edits. Never written by the model.
   */
  migration?: MigrationRequest;
  /** Files `dotnet ef` wrote for that migration and DevCrew put into the change: the migration, its Designer, the snapshot. */
  generated?: string[];
}

/** A migration as the implementer asks for it: its name, the project that holds the DbContext, and the startup project. */
export interface MigrationRequest {
  name: string;
  project: string;
  startupProject: string;
}

/** A migration's name: a C# class name, as `dotnet ef` makes one from it. */
export const MIGRATION_NAME = /^[A-Z][A-Za-z0-9]{2,80}$/;

/** Whether a path lies in a migrations folder, where only `dotnet ef` writes when migrations are offered. */
export const inMigrationsFolder = (path: string): boolean => /(^|\/)migrations\//i.test(path);

/** Whether a spec offers migrations: it allows a migrations folder. */
export const specOffersMigrations = (allowed: readonly string[]): boolean => allowed.some((entry) => /(^|\/)migrations(\/|$)/i.test(entry));

/** Overlapping occurrences too: "aa" occurs twice in "aaa". */
function occurrences(text: string, find: string): number {
  let count = 0;
  for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + 1)) count++;
  return count;
}

/** True when every line break is CRLF. Such a file is edited with LF breaks, as the model read it, and written back with CRLF. */
const isCrlf = (text: string): boolean => text.includes("\r\n") && !text.replace(/\r\n/g, "").includes("\n");
const toLf = (text: string): string => text.replace(/\r\n/g, "\n");

/** What one edit came to: applied, or refused with the reason. */
export type EditOutcome =
  | { ok: true; file: string; kind: "change" | "create"; lines: number; outside?: true }
  | { ok: false; file: string; reason: string };

/**
 * Edits applied in memory, one at a time, as they arrive: from the
 * implementer's edit tools while it works (v4 item B2), or from the list in
 * a one-JSON reply. Each edit is checked the moment it is made; a later edit
 * to the same file sees what the earlier ones made of it. Nothing here
 * writes a file: the target repository is only read, through `readBase`.
 */
export class EditSession {
  readonly #allowed: readonly string[];
  readonly #readBase: ReadBase;
  readonly #accepted: AcceptedEdit[] = [];
  readonly #refused: RefusedEdit[] = [];
  /** New texts, with LF breaks for a CRLF file: as the model sees it. */
  readonly #files = new Map<string, string>();
  readonly #created = new Set<string>();
  readonly #crlf = new Set<string>();
  /** Files outside the spec, with the reason the first edit to each gave. */
  readonly #outside = new Map<string, string>();
  #count = 0;
  /** Whether the spec offers migrations: then a migrations folder is written by `dotnet ef` only, never by an edit. */
  readonly #migrations: boolean;
  #migration: MigrationRequest | undefined;

  constructor(allowed: readonly string[], readBase: ReadBase) {
    this.#allowed = allowed;
    this.#readBase = readBase;
    this.#migrations = specOffersMigrations(allowed);
  }

  /**
   * Records the migration the implementer asks for (2026-11-23), or says why not: a plain name, and two project files
   * of the repository, the first with its migrations folder allowed by the spec. Asking again replaces it.
   */
  async requestMigration(args: { name: string; project: string; startupProject: string }): Promise<string> {
    if (!this.#migrations) return "Refused: this spec does not allow a migrations folder, so it cannot have a migration.";
    if (!MIGRATION_NAME.test(args.name)) return "Refused: the name must be a C# class name, like AddWhatsAppTemplateSends (letters and digits, starting with a capital).";
    const projects: string[] = [];
    for (const raw of [args.project, args.startupProject]) {
      const checked = checkRepoPath(raw);
      if ("refused" in checked) return `Refused: ${raw.slice(0, 200)}: ${checked.refused}.`;
      if (!/\.csproj$/i.test(checked.path)) return `Refused: ${checked.path} is not a .csproj file.`;
      const base = await this.#readBase(checked.path);
      if (!("text" in base)) return `Refused: there is no project file ${checked.path} in the repository.`;
      projects.push(checked.path);
    }
    const [project, startupProject] = projects as [string, string];
    const dir = project.includes("/") ? project.slice(0, project.lastIndexOf("/") + 1) : "";
    if (!allowsFile(this.#allowed, `${dir}Migrations/${args.name}.cs`)) {
      return `Refused: the spec does not allow ${dir}Migrations/, where the migration would be written.`;
    }
    this.#migration = { name: args.name, project, startupProject };
    return `Recorded: after your edits, DevCrew runs dotnet ef migrations add ${args.name} --project ${project} --startup-project ${startupProject} in the test box, and adds the files it writes to the change. Do not write migration files yourself.`;
  }

  /** How many edits were accepted so far. */
  get applied(): number {
    return this.#accepted.length;
  }

  /** A file as the edits so far left it, as the model sees it (LF breaks); undefined when no edit touched it. */
  edited(path: string): string | undefined {
    return this.#files.get(path);
  }

  /** Checks one edit as the model wrote it, and applies it when it passes. */
  async apply(raw: unknown): Promise<EditOutcome> {
    const index = this.#count++;
    const written = (raw as { file?: unknown } | null)?.file;
    const refuse = (reason: string): EditOutcome => {
      const file = typeof written === "string" ? written : "(no file)";
      this.#refused.push({ index, file, reason });
      return { ok: false, file, reason };
    };

    const change = changeSchema.safeParse(raw);
    const create = createSchema.safeParse(raw);
    const edit = change.success
      ? ({ kind: "change", ...change.data } as const)
      : create.success
        ? ({ kind: "create", ...create.data } as const)
        : undefined;
    if (!edit) {
      return refuse('malformed: an edit is either {"file", "find", "replace"} or {"file", "content"}, with text values');
    }
    const checked = checkRepoPath(edit.file);
    if ("refused" in checked) return refuse(checked.refused);
    const path = checked.path;
    const forbidden = forbiddenFile(path);
    if (forbidden) return refuse(forbidden);
    // Where migrations are offered, a migrations folder is written by dotnet ef alone (2026-11-23).
    if (this.#migrations && inMigrationsFolder(path)) return refuse(MIGRATIONS_BY_TOOL);
    // A file the spec does not name is allowed only with a reason, and only
    // after the forbidden files above are refused: a reason never opens those.
    const inSpec = allowsFile(this.#allowed, path);
    const outside = inSpec ? undefined : edit.why_outside?.trim() || undefined;
    if (!inSpec && !outside) return refuse(OUTSIDE_SPEC);

    // The file as earlier edits left it, or as it is at the base.
    const touched = this.#files.has(path);
    let current: string | undefined = this.#files.get(path);
    if (!touched) {
      const base = await this.#readBase(path);
      if ("refused" in base) return refuse(`it cannot be edited: ${base.refused}`);
      if ("text" in base) {
        if (isCrlf(base.text)) this.#crlf.add(path);
        current = this.#crlf.has(path) ? toLf(base.text) : base.text;
      }
    }

    if (edit.kind === "create") {
      if (current !== undefined) {
        return refuse(
          this.#created.has(path)
            ? "an earlier edit already created this file"
            : "the file already exists; change it with find and replace",
        );
      }
      return this.#accept(index, path, "create", edit.content, outside);
    }

    if (current === undefined) return refuse("there is no such file at the base; create it with content instead");
    const lf = this.#crlf.has(path);
    const find = lf ? toLf(edit.find) : edit.find;
    const replace = lf ? toLf(edit.replace) : edit.replace;
    const count = occurrences(current, find);
    if (count !== 1) {
      const after = touched ? " as the earlier edits left it" : "";
      return refuse(
        count === 0
          ? `its find text does not occur in the file${after}`
          : `its find text occurs ${count} times in the file${after}; it must occur exactly once`,
      );
    }
    if (find === replace) return refuse("it changes nothing: find and replace are the same");
    const at = current.indexOf(find);
    return this.#accept(index, path, "change", current.slice(0, at) + replace + current.slice(at + find.length), outside);
  }

  #accept(index: number, path: string, kind: "change" | "create", text: string, outside?: string): EditOutcome {
    if (outside && !this.#outside.has(path)) this.#outside.set(path, outside);
    this.#files.set(path, text);
    if (kind === "create") this.#created.add(path);
    this.#accepted.push({ index, file: path, kind });
    const lines = text.split("\n").length;
    return this.#outside.has(path) ? { ok: true, file: path, kind, lines, outside: true } : { ok: true, file: path, kind, lines };
  }

  /** The edits so far, with the handoff; a CRLF file gets its CRLF breaks back. */
  result(handoff: string): CheckedEdits {
    const files = new Map<string, string>();
    for (const [path, text] of this.#files) files.set(path, this.#crlf.has(path) ? text.replace(/\n/g, "\r\n") : text);
    return {
      handoff,
      accepted: [...this.#accepted],
      refused: [...this.#refused],
      files,
      created: new Set(this.#created),
      outside: [...this.#outside].map(([file, why]) => ({ file, why })),
      ...(this.#migration ? { migration: { ...this.#migration } } : {}),
    };
  }
}

/** Why an edit in a migrations folder is refused when the spec offers migrations. */
export const MIGRATIONS_BY_TOOL = "migration files are made by dotnet ef, not written by hand: ask for one with add_migration";

/**
 * Checks each edit and applies the ones that pass, in order, in memory. A
 * later edit to the same file sees what the earlier ones made of it.
 * Every edit ends up either accepted or refused with its reason.
 */
export async function checkEdits(
  reply: ImplementerReply,
  allowed: readonly string[],
  readBase: ReadBase,
): Promise<CheckedEdits> {
  const session = new EditSession(allowed, readBase);
  for (const raw of reply.edits) await session.apply(raw);
  return session.result(reply.handoff);
}
