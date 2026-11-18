// Issue intake (v3, item 4.2): a GitHub issue with a label becomes the ticket
// of a draft spec. It only reads GitHub (src/github.ts). The issue is
// untrusted: it becomes ticket text, which the spec writer always gets fenced
// as data and which code, not the model, keeps in the spec as received.
// Nothing is written to GitHub: no comment, no label change.

import type { GitHubReader, Issue } from "./github.ts";
import { type GitHubRepo, parseGitHubRemote } from "./open-pr.ts";
import { gitRead } from "./repo.ts";

/** The longest ticket the screen takes (src/web.ts, /api/specs). */
export const TICKET_CHARS = 4000;

/** A label as GitHub shows it, kept to plain characters so it is safe in a URL query. */
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,49}$/;

export function checkLabel(label: string): string {
  if (!LABEL.test(label)) throw new Error(`"${label}" is not a label DevCrew reads: letters, digits, spaces and . _ : - only, up to 50.`);
  return label;
}

/** The project's GitHub repository, from its origin remote. Throws when origin is not GitHub. */
export async function projectRepository(root: string): Promise<GitHubRepo> {
  let url: string;
  try {
    url = (await gitRead(root, ["remote", "get-url", "origin"])).trim();
  } catch {
    throw new Error(`${root} has no "origin" remote, so DevCrew does not know which GitHub repository its issues are in.`);
  }
  return parseGitHubRemote(url);
}

/**
 * The ticket text for an issue: where it came from, its title and its body,
 * cut to TICKET_CHARS. Only the issue's own words; nothing it says is acted on.
 */
export function issueTicket(issue: Issue, repo: GitHubRepo): string {
  const head = `GitHub issue ${repo.owner}/${repo.repo}#${issue.number}, opened by ${issue.author}: ${issue.title}`;
  const body = issue.body.replace(/\r\n/g, "\n").trim();
  const full = body ? `${head}\n\n${body}` : head;
  if (full.length <= TICKET_CHARS) return full;
  const note = `\n\n(The issue is longer; the rest is at ${issue.url}.)`;
  return `${full.slice(0, TICKET_CHARS - note.length).trimEnd()}${note}`;
}

/** The open issues with a label, each with its ticket text, oldest first. */
export async function issuesForIntake(github: GitHubReader, repo: GitHubRepo, label: string) {
  const issues = await github.issuesWithLabel(repo.owner, repo.repo, checkLabel(label));
  return issues.map((issue) => ({
    number: issue.number,
    title: issue.title,
    author: issue.author,
    url: issue.url,
    createdAt: issue.createdAt,
    labels: issue.labels,
    ticket: issueTicket(issue, repo),
  }));
}
