// Posting a review to a pull request: prepared, never performed.
//
// DevCrew is suggest-only. This module works out exactly what would be posted
// and with which command, and prints it. It runs nothing: there is no code
// path here that starts `gh`, and none that could approve a pull request,
// request changes, merge, push or touch CI. A person reads the review and
// runs the command if they agree with it. Pure: no I/O.

export class PostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PostError";
  }
}

export interface PullRequest {
  owner: string;
  repo: string;
  number: number;
}

/** GitHub refuses a review body longer than this many characters. */
export const GITHUB_BODY_LIMIT = 65_536;

/**
 * A GitHub pull request URL, and nothing else. The parts end up in a command
 * a person will run, so anything that is not plainly an owner, a repository
 * and a number is refused rather than cleaned up.
 */
export function parsePullRequestUrl(url: string): PullRequest {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/pull\/([1-9]\d{0,8})\/?$/.exec(
    url.trim(),
  );
  if (!match || match[2] === "." || match[2] === "..") {
    throw new PostError(
      `"${url}" is not a GitHub pull request URL. Expected https://github.com/<owner>/<repo>/pull/<number>.`,
    );
  }
  return { owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
}

/**
 * The one command that posts a review: a single comment-only review, with the
 * body read from a file. `--comment` is fixed here; there is no parameter that
 * could turn it into an approval or a request for changes.
 */
export function postCommand(pr: PullRequest, bodyFile: string): string[] {
  return [
    "gh",
    "pr",
    "review",
    String(pr.number),
    "--repo",
    `${pr.owner}/${pr.repo}`,
    "--comment",
    "--body-file",
    bodyFile.replace(/\\/g, "/"),
  ];
}

/** The command as one line that works in bash and in PowerShell. */
export const printable = (argv: string[]): string =>
  argv.map((arg) => (/^[A-Za-z0-9_./:=@-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\$`])/g, "\\$1")}"`)).join(" ");

export interface PostPlan {
  pr: PullRequest;
  argv: string[];
  /** Why the review cannot be posted as it is; undefined when it can. */
  blocked?: string;
  /** What to show the person. */
  text: string;
}

/** Everything about a post except doing it. */
export function planPost(url: string, bodyFile: string, body: string): PostPlan {
  const pr = parsePullRequestUrl(url);
  const argv = postCommand(pr, bodyFile);
  const blocked =
    body.length > GITHUB_BODY_LIMIT
      ? `The review is ${body.length.toLocaleString("en-US")} characters; GitHub accepts at most ` +
        `${GITHUB_BODY_LIMIT.toLocaleString("en-US")} in one review. Shorten ${bodyFile} before posting.`
      : undefined;
  const lines = [
    "DRY RUN: nothing was posted. DevCrew does not post reviews; you do, if you agree with this one.",
    `Pull request: ${pr.owner}/${pr.repo}#${pr.number}`,
    `Body: ${bodyFile.replace(/\\/g, "/")} (${body.length.toLocaleString("en-US")} characters), shown above.`,
    "It would be posted as ONE comment-only review: it does not approve, request changes, merge or push.",
  ];
  if (blocked) lines.push(`Cannot be posted as it is: ${blocked}`);
  else lines.push("To post it yourself, after reading it, run:", `  ${printable(argv)}`);
  return { pr, argv, blocked, text: lines.join("\n") };
}
