// The spec an implementer works from: the ticket, what done means, and the
// only files the change may touch. A person writes or approves it before any
// code is written; the implementer never writes or changes one.
//
// The ticket inside a spec is untrusted (it may come from a client or an
// issue). The rest is Abdulrahman's, and code enforces it: the allowed files
// when edits are checked, the code checks when the proposal is validated.

import { readFile } from "node:fs/promises";
import { z } from "zod";
import { checkRepoPath } from "./review-tools.ts";

/** A check code can make on one file of the proposed change. */
export interface CodeCheck {
  id: string;
  /** A repository path, not a pattern. */
  file: string;
  /** A regular expression, compiled with the `m` flag so ^ and $ match lines. */
  pattern: string;
  must: "match" | "not match";
  why: string;
}

export interface Spec {
  /** The request as it was received. Untrusted. */
  ticket: string;
  /** A short title for the pull request, at most 72 characters. Optional: without it, the goal's first sentence is cut. */
  title?: string;
  /** One or two sentences in Abdulrahman's words. */
  goal: string;
  /** The only files the change may touch: paths, or globs using * and **. */
  files: string[];
  /** The validation contract: at least one check code can make. */
  checks: CodeCheck[];
  /** Checks only a person can make, one sentence each. */
  forYou: string[];
  /**
   * Questions the spec writer or planner could not settle from the code, each answered by a person before the spec
   * can run. A spec with an unanswered one is refused (parseSpec), so nothing is built on a guess.
   */
  decisions?: Decision[];
}

/** One open question and, once a person has decided, its answer. */
export interface Decision {
  question: string;
  /** What the choice changes, in one sentence. */
  why?: string;
  /** The choices the spec writer saw; a person may also write their own answer. */
  options?: string[];
  /** The person's answer; empty while the question is still open. */
  answer: string;
}

export class SpecError extends Error {
  readonly problems: string[];
  constructor(source: string, problems: string[]) {
    super(`${source} is not a valid spec:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "SpecError";
    this.problems = problems;
  }
}

/** The flags every code check is compiled with. */
export const CHECK_FLAGS = "m";

const text = (what: string) => z.string().trim().min(1, `${what} is empty`);

/** A repository path, normalised; refused when it is unsafe. */
const repoPath = (glob: boolean) =>
  z.string().transform((value, ctx) => {
    const checked = checkRepoPath(value);
    if ("refused" in checked) {
      ctx.addIssue({ code: "custom", message: `"${value}": ${checked.refused}` });
      return z.NEVER;
    }
    const path = checked.path;
    if (!glob && path.includes("*")) {
      ctx.addIssue({ code: "custom", message: `"${value}": a check names one file, not a pattern` });
      return z.NEVER;
    }
    if (/[?[\]{}!]/.test(path)) {
      ctx.addIssue({ code: "custom", message: `"${value}": only * and ** are supported in file patterns` });
      return z.NEVER;
    }
    if (/^[*/]+$/.test(path)) {
      ctx.addIssue({
        code: "custom",
        message: `"${value}" allows every file; name the files or folders the change may touch`,
      });
      return z.NEVER;
    }
    return path;
  });

const pattern = z.string().min(1, "the pattern is empty").superRefine((value, ctx) => {
  try {
    new RegExp(value, CHECK_FLAGS);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: `the pattern does not compile: ${(error as Error).message}` });
  }
});

const checkSchema = z
  .object({
    id: text("the id"),
    file: repoPath(false),
    pattern,
    must: z.enum(["match", "not match"], { error: 'must is "match" or "not match"' }),
    why: text("why"),
  })
  .strict();

const decisionSchema = z
  .object({
    question: text("a question"),
    why: z.string().trim().optional(),
    options: z.array(text("an option")).max(5, "a question has at most five options").optional(),
    answer: z.string().trim().max(2000, "an answer is longer than 2,000 characters").default(""),
  })
  .strict();

const specSchema = z
  .object({
    ticket: text("the ticket"),
    title: z.string().trim().min(1, "the title is empty: leave it out instead").max(72, "the title is longer than 72 characters").optional(),
    goal: text("the goal"),
    files: z.array(repoPath(true)).min(1, "list at least one file the change may touch"),
    checks: z
      .array(checkSchema)
      .min(1, "add at least one code check: the contract is what says the change is done")
      .superRefine((checks, ctx) => {
        const seen = new Set<string>();
        for (const check of checks) {
          if (seen.has(check.id)) ctx.addIssue({ code: "custom", message: `the id "${check.id}" is used twice` });
          seen.add(check.id);
        }
      }),
    forYou: z.array(text("a check for you")).default([]),
    decisions: z.array(decisionSchema).max(6, "at most six questions").default([]),
  })
  .strict();

/** A file pattern as a regular expression: `*` within one folder, `**` at any depth. */
function patternToRegExp(pattern: string): RegExp {
  const body = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000") // "**/": zero or more folders
    .replace(/\*\*/g, "\u0001") // "**" elsewhere: anything
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*");
  return new RegExp(`^${body}$`);
}

/**
 * Whether the spec's `files` allow a path. A pattern with no `*` names a
 * file, or a folder whose files are all allowed. Paths are compared exactly,
 * as git compares them.
 */
export function allowsFile(files: readonly string[], path: string): boolean {
  return files.some((entry) => {
    const pattern = entry.replace(/\/+$/, "");
    if (pattern.includes("*")) return patternToRegExp(pattern).test(path);
    return path === pattern || path.startsWith(`${pattern}/`);
  });
}

/** `checks[1].pattern` rather than `checks.1.pattern`. */
const where = (path: PropertyKey[]): string =>
  path.reduce<string>((out, part) => (typeof part === "number" ? `${out}[${part}]` : out ? `${out}.${String(part)}` : String(part)), "");

/**
 * The key `implement-spec` writes at the top of a draft. A spec that still
 * has it is refused, so a drafted spec cannot be implemented before a person
 * has read it and deleted that line.
 */
export const DRAFT_KEY = "draft";
export const DRAFT_NOTE =
  "This spec was drafted by implement-spec. Read it, fix the goal, files and checks, then delete this line.";

/**
 * Checks a parsed JSON value. Throws SpecError listing every problem. A question still unanswered is a problem,
 * unless `open` allows it: only a draft, which a person has not approved yet, may have one.
 */
export function parseSpec(json: unknown, source: string, options: { open?: boolean } = {}): Spec {
  const problems: string[] = [];
  let body = json;
  if (typeof json === "object" && json !== null && DRAFT_KEY in json) {
    problems.push(
      `it is still a draft from implement-spec: read it, edit it, and delete the "${DRAFT_KEY}" line before implementing it`,
    );
    const { [DRAFT_KEY]: _, ...rest } = json as Record<string, unknown>;
    body = rest;
  }
  const result = specSchema.safeParse(body);
  if (!result.success) {
    problems.push(
      ...result.error.issues.map((issue) => (issue.path.length > 0 ? `${where(issue.path)}: ${issue.message}` : issue.message)),
    );
  }
  if (result.success && !options.open) {
    result.data.decisions.forEach((d, i) => {
      if (d.answer === "") problems.push(`decisions[${i}]: answer this question before the spec can run: ${d.question}`);
    });
  }
  if (problems.length > 0 || !result.success) throw new SpecError(source, problems);
  return result.data;
}

/** Reads and checks a spec file. Throws SpecError with every problem it has. */
export async function loadSpec(file: string): Promise<Spec> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    throw new SpecError(file, [`it cannot be read: ${(error as Error).message}`]);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new SpecError(file, [`it is not valid JSON: ${(error as Error).message}`]);
  }
  return parseSpec(json, file);
}
