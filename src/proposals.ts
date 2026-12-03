// The proposals/ folder: one sub-folder per implement run, written by the
// command line or the screen, read back by the screen and by open-pr.
//
// A proposal is what a person reads before deciding anything: the result,
// the contract, the handoff, the review and the patch. Reading one is
// read-only; the only write here is saveProposal, which creates a new folder
// under proposals/ (git-ignored) and never touches a target repository.

import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** A folder name: <project>-<base commit>-<ISO time with : and . as ->. */
const FOLDER = /^(.+)-([0-9a-f]{7})-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

/** Only a plain folder name; never "..", a path or anything git or a shell would read as more. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

export class ProposalNotFound extends Error {
  constructor(id: string) {
    super(`There is no proposal called "${id}".`);
    this.name = "ProposalNotFound";
  }
}

/** Writes a new proposal folder and returns its id (the folder name). Never overwrites one. */
export async function saveProposal(
  proposalsDir: string,
  project: string,
  baseCommit: string,
  files: Record<string, string>,
  now: Date = new Date(),
): Promise<{ id: string; folder: string }> {
  const id = `${project}-${baseCommit.slice(0, 7)}-${now.toISOString().replace(/[:.]/g, "-")}`;
  if (!SAFE_ID.test(id)) throw new Error(`"${id}" is not a usable folder name for a proposal.`);
  const folder = path.join(path.resolve(proposalsDir), id);
  await mkdir(path.dirname(folder), { recursive: true });
  // Not recursive: fails if the folder already exists, so nothing is overwritten.
  await mkdir(folder);
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(folder, name), text, { flag: "wx" });
  return { id, folder };
}

/** The draft pull request a proposal became, saved by open-pr's callers once it is open. */
export interface PullRequestRecord {
  url: string;
  branch: string;
  commit: string;
  openedAt: string;
  /** Joined to a GitHub stack when the person asked (2026-11-23): its number, or why it was not joined. */
  stack?: { number: number } | { notJoined: string };
  /** Added to its plan's pull request as one more commit on the plan's branch (decision D21): `url` is that one's. */
  added?: true;
}

/** A person's OK for the files a proposal changed outside its spec (decision D10). */
export interface OutsideAcceptance {
  files: string[];
  acceptedAt: string;
}

/** The OK on record for a proposal folder, or null when there is none. */
export async function readOutsideAcceptance(folder: string): Promise<OutsideAcceptance | null> {
  const text = await readText(folder, "outside-accepted.json");
  return text === undefined ? null : (JSON.parse(text) as OutsideAcceptance);
}

/**
 * Records that a person accepted the files a proposal changed outside its
 * spec, exactly as result.json lists them. Writes only inside the proposal's
 * own folder, once: an acceptance is never overwritten.
 */
export async function acceptOutsideFiles(proposalsDir: string, id: string, now: Date = new Date()): Promise<OutsideAcceptance> {
  const folder = await folderOf(proposalsDir, id);
  const raw = await readText(folder, "result.json");
  if (raw === undefined) throw new ProposalNotFound(id);
  const outside = (JSON.parse(raw) as StoredResult).edits?.outside ?? [];
  if (outside.length === 0) throw new Error("This proposal changes no file outside its spec; there is nothing to accept.");
  if (await readOutsideAcceptance(folder)) throw new Error("These files were already accepted.");
  const record: OutsideAcceptance = { files: outside.map((o) => o.file), acceptedAt: now.toISOString() };
  await writeFile(path.join(folder, "outside-accepted.json"), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
  return record;
}

/** Records the pull request a proposal became. Fails if one is already recorded: one proposal, one pull request. */
export async function recordPullRequest(folder: string, record: Omit<PullRequestRecord, "openedAt">, now: Date = new Date()): Promise<void> {
  const full: PullRequestRecord = { ...record, openedAt: now.toISOString() };
  await writeFile(path.join(folder, "pr.json"), `${JSON.stringify(full, null, 2)}\n`, { flag: "wx" });
}

interface StoredResult {
  status?: string;
  headline?: string;
  reasons?: string[];
  goal?: string;
  repoRoot?: string;
  base?: string;
  baseCommit?: string;
  costUsd?: number;
  durationMs?: number;
  implementer?: { ok?: boolean; error?: string; toolCalls?: string[] };
  edits?: {
    files?: string[];
    created?: string[];
    refused?: Array<{ file: string; reason: string }>;
    outside?: Array<{ file: string; why: string }>;
    migration?: { name: string; project: string; startupProject: string };
    generated?: string[];
  };
  contract?: { passed?: boolean; checks?: Array<Record<string, unknown> & { passed?: boolean }> };
  tests?: Record<string, unknown>;
  /** The specs it was built on (decision D11). */
  stackedOn?: string[];
  /** The proposal a person asked to fix, that this one carries on (2026-11-23). */
  fixes?: string;
  /** The finished lesson this proposal was sent from (2026-11-28, src/lesson-proposal.ts). */
  fromLesson?: { id?: unknown; keptOnly?: unknown };
  rounds?: Array<{
    round?: number;
    asked?: string[];
    verdict?: string;
    reasons?: string[];
    kept?: boolean;
    stopped?: string;
    handoff?: string;
    refused?: Array<{ file: string; reason: string }>;
    note?: string;
    costUsd?: number;
  }>;
  review?: {
    counts?: { blocker?: number; "should-fix"?: number; nit?: number };
    issues?: unknown[];
    /** Findings the synthesizer did not raise: below the confidence bar, or the same reviewer saying it twice. */
    leftOut?: Array<{ reason?: string; finding?: unknown }>;
    reviewers?: Array<{ reviewer: string; ok: boolean; error?: string; findings?: number | unknown[] }>;
  };
}

async function folderOf(proposalsDir: string, id: string): Promise<string> {
  if (!SAFE_ID.test(id) || id.includes("..")) throw new ProposalNotFound(id);
  const folder = path.join(path.resolve(proposalsDir), id);
  try {
    if (!(await lstat(folder)).isDirectory()) throw new ProposalNotFound(id);
  } catch {
    throw new ProposalNotFound(id);
  }
  return folder;
}

async function readText(folder: string, name: string): Promise<string | undefined> {
  try {
    return await readFile(path.join(folder, name), "utf8");
  } catch {
    return undefined;
  }
}

function startedAt(id: string, fallback: Date): string {
  const m = FOLDER.exec(id);
  return m ? new Date(`${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`).toISOString() : fallback.toISOString();
}

/** The short form the list shows. */
function summary(id: string, result: StoredResult, started: string) {
  const checks = result.contract?.checks ?? [];
  return {
    id,
    project: FOLDER.exec(id)?.[1] ?? id,
    startedAt: started,
    status: result.status ?? "unknown",
    headline: result.headline ?? "",
    goal: result.goal ?? "",
    base: result.base ?? "",
    costUsd: Number(result.costUsd ?? 0),
    durationMs: Number(result.durationMs ?? 0),
    files: result.edits?.files?.length ?? 0,
    checksPassed: checks.filter((c) => c.passed).length,
    checksTotal: checks.length,
    blockers: result.review?.counts?.blocker ?? 0,
    /** The proposal this one is a fix of, or null (2026-11-23). */
    fixes: typeof result.fixes === "string" && SAFE_ID.test(result.fixes) ? result.fixes : null,
  };
}

export type ProposalSummary = ReturnType<typeof summary> & { title: string; pullRequest: boolean };

/** The spec's title, or "" when there is no spec, no title or the file cannot be read. */
function specTitle(specText: string | undefined): string {
  if (specText === undefined) return "";
  try {
    const title = (JSON.parse(specText) as { title?: unknown }).title;
    return typeof title === "string" ? title.trim().slice(0, 120) : "";
  } catch {
    return "";
  }
}

/** Every proposal folder that holds a result.json, newest first. Folders without one are skipped. */
export async function listProposals(proposalsDir: string): Promise<ProposalSummary[]> {
  let names: string[];
  try {
    names = await readdir(path.resolve(proposalsDir));
  } catch {
    return [];
  }
  const out: ProposalSummary[] = [];
  for (const id of names) {
    if (!SAFE_ID.test(id)) continue;
    const folder = path.join(path.resolve(proposalsDir), id);
    let stat;
    try {
      stat = await lstat(folder);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const raw = await readText(folder, "result.json");
    if (raw === undefined) continue;
    let parsed: StoredResult;
    try {
      parsed = JSON.parse(raw) as StoredResult;
    } catch {
      continue; // an unreadable result.json is not a proposal the screen can show
    }
    out.push({
      ...summary(id, parsed, startedAt(id, stat.mtime)),
      // The spec's short title, so the list can show a name instead of the whole goal; empty when the spec has none.
      title: specTitle(await readText(folder, "spec.json")),
      // Whether a draft pull request was opened from it, so the list does not still say "Ready to look at".
      pullRequest: (await readText(folder, "pr.json")) !== undefined,
    });
  }
  return out.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/**
 * The newest ready proposal of a spec, to build another spec on without running it again: same project, the same
 * base commit, built on nothing else (no stackedOn), and a spec `sameSpec` says is the one wanted. Undefined when none.
 */
export async function findReadyProposal(
  proposalsDir: string,
  project: string,
  baseCommit: string,
  sameSpec: (specText: string) => boolean,
): Promise<{ id: string; patch: string } | undefined> {
  let names: string[];
  try {
    names = await readdir(path.resolve(proposalsDir));
  } catch {
    return undefined;
  }
  // Folder names end in their time, so the newest sorts last.
  const mine = names.filter((n) => SAFE_ID.test(n) && FOLDER.exec(n)?.[1] === project && FOLDER.exec(n)?.[2] === baseCommit.slice(0, 7)).sort().reverse();
  for (const id of mine) {
    const folder = path.join(path.resolve(proposalsDir), id);
    let result: StoredResult & { stackedOn?: unknown };
    try {
      result = JSON.parse((await readText(folder, "result.json")) ?? "null") as StoredResult & { stackedOn?: unknown };
    } catch {
      continue;
    }
    if (!result || result.status !== "ready" || result.baseCommit !== baseCommit || result.stackedOn !== undefined) continue;
    const spec = await readText(folder, "spec.json");
    const patch = await readText(folder, "change.patch");
    if (spec === undefined || !patch || patch.trim() === "" || !sameSpec(spec)) continue;
    return { id, patch };
  }
  return undefined;
}

/** One proposal another was built on: its spec's name and its exact folder. */
export interface BuiltOnLink {
  spec: string;
  proposalId: string;
}

/**
 * A proposal's family tree (asked for by Abdulrahman, 2026-11-23): the exact proposals it was built on, bottom first,
 * all the way down, and the commit it was tested on. Saved as built-on.json next to the proposal, never changed.
 */
export interface BuiltOnRecord {
  builtOn: BuiltOnLink[];
  /** The commit it was built and tested on: the last of builtOn stacked on the plan's base. */
  testedOn: string;
  /** "recorded" when the run that made it saved it; "worked out" when DevCrew found it later and checked it file for file. */
  how: "recorded" | "worked out";
  recordedAt: string;
}

/** The family tree saved for a proposal folder, or undefined when there is none. */
export async function readBuiltOn(folder: string): Promise<BuiltOnRecord | undefined> {
  const text = await readText(folder, "built-on.json");
  if (text === undefined) return undefined;
  const record = JSON.parse(text) as BuiltOnRecord;
  if (!Array.isArray(record.builtOn) || record.builtOn.some((l) => typeof l?.spec !== "string" || !SAFE_ID.test(String(l?.proposalId)))) {
    throw new Error(`${path.join(folder, "built-on.json")} is not a family tree DevCrew wrote.`);
  }
  return record;
}

/** The file content of a family tree, for saveProposal or recordBuiltOn. */
export function builtOnFile(builtOn: readonly BuiltOnLink[], testedOn: string, how: BuiltOnRecord["how"], now: Date = new Date()): string {
  const record: BuiltOnRecord = { builtOn: builtOn.map(({ spec, proposalId }) => ({ spec, proposalId })), testedOn, how, recordedAt: now.toISOString() };
  return `${JSON.stringify(record, null, 2)}\n`;
}

/** One link of a chain to build on, with its patch. */
export interface ChainLink extends BuiltOnLink {
  patch: string;
}

/** A ready proposal to build on, and the exact proposals under it, bottom first (empty when it is built on the base alone). */
export interface ReadyChain {
  proposalId: string;
  patch: string;
  chain: ChainLink[];
}

export interface ChainDeps {
  /** Whether a proposal's spec.json is the spec of this name in the plan now. */
  sameSpec: (spec: string, specText: string) => boolean;
  /** Whether these patches, stacked on the plan's base in order, give exactly the files of `testedOn`. */
  sameFiles: (patches: readonly { name: string; patch: string }[], testedOn: string) => Promise<boolean>;
}

/**
 * The newest ready proposal of `spec` that can be built on at `baseCommit`, with the exact proposals it was built on
 * (2026-11-23). One built on the base alone needs nothing more. One built on others is used only when its chain is
 * known (its built-on.json, or worked out from the specs it names, whose own ready proposals are found the same way)
 * and the chain, rebuilt on the base, gives exactly the files it was tested on. A chain worked out and checked is
 * saved as its built-on.json, so the next time it is known. Otherwise says why none can be used.
 */
export async function findReadyChain(
  proposalsDir: string,
  project: string,
  baseCommit: string,
  spec: string,
  deps: ChainDeps,
): Promise<{ found: ReadyChain } | { why: string }> {
  const dir = path.resolve(proposalsDir);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    names = [];
  }
  // Folder names end in their time, so the newest sorts first after the reverse.
  const mine = names.filter((n) => SAFE_ID.test(n) && FOLDER.exec(n)?.[1] === project).sort().reverse();
  const memo = new Map<string, Promise<{ found: ReadyChain } | { why: string }>>();
  const results = new Map<string, Promise<(StoredResult & { stackedOn?: unknown }) | undefined>>();
  const resultOf = (id: string) => {
    if (!results.has(id)) {
      results.set(id, readText(path.join(dir, id), "result.json").then((t) => (t === undefined ? undefined : JSON.parse(t)), () => undefined));
    }
    return results.get(id)!;
  };

  const resolve = (wanted: string, path_: readonly string[]): Promise<{ found: ReadyChain } | { why: string }> => {
    if (path_.includes(wanted)) return Promise.resolve({ why: `${wanted} is built on itself through ${path_.join(" → ")}` });
    if (!memo.has(wanted)) memo.set(wanted, find(wanted, [...path_, wanted]));
    return memo.get(wanted)!;
  };

  const find = async (wanted: string, trail: readonly string[]): Promise<{ found: ReadyChain } | { why: string }> => {
    const whys: string[] = [];
    for (const id of mine) {
      const result = await resultOf(id);
      if (!result || result.status !== "ready") continue;
      const folder = path.join(dir, id);
      const specText = await readText(folder, "spec.json");
      const patch = await readText(folder, "change.patch");
      if (specText === undefined || !patch || patch.trim() === "" || !deps.sameSpec(wanted, specText)) continue;
      const parents = Array.isArray(result.stackedOn) ? (result.stackedOn as unknown[]).map(String) : [];
      if (parents.length === 0) {
        if (result.baseCommit === baseCommit) return { found: { proposalId: id, patch, chain: [] } };
        whys.push(`${id} is on another base`);
        continue;
      }
      if (typeof result.baseCommit !== "string") continue;
      const chain = await chainFor(id, parents, trail);
      if ("why" in chain) {
        whys.push(`${id}: ${chain.why}`);
        continue;
      }
      let same: boolean;
      try {
        same = await deps.sameFiles(chain.links.map((l) => ({ name: l.spec, patch: l.patch })), result.baseCommit);
      } catch (error) {
        whys.push(`${id}: its chain could not be rebuilt (${(error as Error).message.split("\n")[0]})`);
        continue;
      }
      if (!same) {
        whys.push(`${id}: its chain, rebuilt, does not give exactly the files it was tested on`);
        continue;
      }
      if (chain.how === "worked out") {
        // Worked out and checked: saved, so the next time its family tree is known.
        await writeFile(path.join(folder, "built-on.json"), builtOnFile(chain.links, result.baseCommit, "worked out"), { flag: "wx" }).catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        });
      }
      return { found: { proposalId: id, patch, chain: chain.links } };
    }
    return { why: whys.length > 0 ? `no ready proposal of ${wanted} can be built on: ${whys.join("; ")}` : `${wanted} has no ready proposal of the spec as it is now` };
  };

  /** The exact chain under a stacked proposal: its saved family tree, or one worked out from the specs it names. */
  const chainFor = async (id: string, parents: readonly string[], trail: readonly string[]): Promise<{ links: ChainLink[]; how: BuiltOnRecord["how"] } | { why: string }> => {
    const folder = path.join(dir, id);
    let saved: BuiltOnRecord | undefined;
    try {
      saved = await readBuiltOn(folder);
    } catch (error) {
      return { why: (error as Error).message };
    }
    if (saved) {
      const links: ChainLink[] = [];
      for (const [i, link] of saved.builtOn.entries()) {
        const linkFolder = path.join(dir, link.proposalId);
        const result = await resultOf(link.proposalId);
        const patch = await readText(linkFolder, "change.patch");
        const specText = await readText(linkFolder, "spec.json");
        if (!result || result.status !== "ready" || !patch) return { why: `${link.spec}'s proposal ${link.proposalId} under it is gone or not ready` };
        if (specText === undefined || !deps.sameSpec(link.spec, specText)) return { why: `${link.spec} has changed since it was built on` };
        if (i === 0 && (result.baseCommit !== baseCommit || (Array.isArray(result.stackedOn) && result.stackedOn.length > 0))) {
          return { why: `its chain starts on another base` };
        }
        links.push({ ...link, patch });
      }
      return { links, how: "recorded" };
    }
    // An older proposal, saved before family trees were kept: its chain is the union of its parents' chains, each
    // parent's newest ready proposal found the same way. The check of the files above says whether it is the right one.
    const links: ChainLink[] = [];
    for (const parent of parents) {
      const found = await resolve(parent, trail);
      if ("why" in found) return { why: found.why };
      for (const link of [...found.found.chain, { spec: parent, proposalId: found.found.proposalId, patch: found.found.patch }]) {
        const same = links.find((l) => l.spec === link.spec);
        if (same && same.proposalId !== link.proposalId) return { why: `${link.spec} would come in twice, from ${same.proposalId} and ${link.proposalId}` };
        if (!same) links.push(link);
      }
    }
    return { links, how: "worked out" };
  };

  return resolve(spec, []);
}

/** The exact chain a saved proposal was built on, with each patch, from its family tree; [] for one built on the base alone. */
export async function chainOf(proposalsDir: string, id: string): Promise<ChainLink[]> {
  const folder = await folderOf(proposalsDir, id);
  const record = await readBuiltOn(folder);
  if (!record) return [];
  const links: ChainLink[] = [];
  for (const link of record.builtOn) {
    const patch = await readText(path.join(path.resolve(proposalsDir), link.proposalId), "change.patch");
    if (!patch) throw new Error(`${id} was built on ${link.spec}'s proposal ${link.proposalId}, whose patch is gone.`);
    links.push({ ...link, patch });
  }
  return links;
}

/** One proposal, with everything the page shows. */
export async function readProposal(proposalsDir: string, id: string) {
  const folder = await folderOf(proposalsDir, id);
  const raw = await readText(folder, "result.json");
  if (raw === undefined) throw new ProposalNotFound(id);
  const result = JSON.parse(raw) as StoredResult;
  const specText = await readText(folder, "spec.json");
  const patch = await readText(folder, "change.patch");
  const handoff = (await readText(folder, "handoff.md")) ?? "";
  const pr = await readText(folder, "pr.json");
  return {
    ...summary(id, result, startedAt(id, (await lstat(folder)).mtime)),
    // The spec's short title, so the proposal's page is headed by a name and not the whole goal ("" without one).
    title: specTitle(specText),
    reasons: result.reasons ?? [],
    repoRoot: result.repoRoot ?? "",
    baseCommit: result.baseCommit ?? "",
    /**
     * The lesson it was sent from, so its page can link back, and whether that lesson kept only its review's titles (the
     * reasons were not kept); null for a proposal made on the Implement page.
     */
    fromLesson:
      typeof result.fromLesson?.id === "string" && /^[0-9a-f]{12}$/.test(result.fromLesson.id)
        ? { id: result.fromLesson.id, keptOnly: result.fromLesson.keptOnly === true }
        : null,
    implementerError: result.implementer?.ok === false ? (result.implementer.error ?? "") : undefined,
    toolCalls: result.implementer?.toolCalls ?? [],
    changedFiles: result.edits?.files ?? [],
    createdFiles: result.edits?.created ?? [],
    refused: result.edits?.refused ?? [],
    /** Files changed outside the spec, each with the implementer's reason; a person must accept them (decision D10). */
    outside: result.edits?.outside ?? [],
    outsideAccepted: await readOutsideAcceptance(folder),
    /** The EF Core migration asked for, and the files dotnet ef wrote for it (2026-11-23). */
    migration: result.edits?.migration ?? null,
    generatedFiles: result.edits?.generated ?? [],
    checks: (result.contract?.checks ?? []).map((c) => ({
      id: String(c.id ?? ""),
      file: String(c.file ?? ""),
      must: String(c.must ?? ""),
      pattern: String(c.pattern ?? ""),
      why: String(c.why ?? ""),
      passed: Boolean(c.passed),
      line: (c.match as { line?: number } | undefined)?.line,
      text: (c.match as { text?: string } | undefined)?.text,
      reason: typeof c.reason === "string" ? c.reason : undefined,
    })),
    review: result.review
      ? {
          counts: result.review.counts ?? {},
          issues: result.review.issues ?? [],
          // The findings a reviewer was not sure of: shown apart, as on the review page, never hidden. A duplicate
          // is the same finding said twice, so it is not shown again.
          unsure: (result.review.leftOut ?? []).filter((l) => l.reason === "low confidence" && l.finding).map((l) => l.finding),
          reviewers: (result.review.reviewers ?? []).map((r) => ({
            reviewer: r.reviewer,
            ok: r.ok,
            error: r.ok ? undefined : r.error,
            findings: Array.isArray(r.findings) ? r.findings.length : Number(r.findings ?? 0),
          })),
        }
      : undefined,
    handoff: handoff.replace(/^# Handoff from the implementer\s*/, "").trim(),
    spec: specText === undefined ? undefined : (JSON.parse(specText) as { goal?: string; files?: string[]; forYou?: string[]; ticket?: string }),
    patch: patch ?? null,
    /** The project's own tests (v3): the verdict and both runs, or "not run" with why. Undefined for proposals made before v3. */
    tests: result.tests as
      | {
          verdict: string;
          ok?: boolean;
          summary: string;
          image?: string;
          command?: string[];
          newFailures?: string[];
          base?: Record<string, unknown>;
          proposal?: Record<string, unknown>;
          /** Every suite's own outcome, when the project has several (v5, E3). */
          suites?: Record<string, unknown>[];
        }
      | undefined,
    pullRequest: pr === undefined ? null : (JSON.parse(pr) as PullRequestRecord),
    // A fix for a devcrew/* pull request (item 4.3) was built in DevCrew's own copy of that branch, so it applies to a
    // checkout of the branch (applyOn), not to the copy.
    /** The specs whose proposals it was built on (decision D11): it applies only after theirs. Empty for most. */
    stackedOn: result.stackedOn ?? [],
    /**
     * Its family tree (2026-11-23): the exact proposals it was built on, bottom first, each with its pull request when
     * it has one. Null for one built on other specs before family trees were kept, until DevCrew works it out.
     */
    builtOn: await builtOnView(proposalsDir, folder, (result.stackedOn ?? []).length > 0),
    /**
     * Every round the implementer had, in order: what it was asked to fix, how it came out, why the loop stopped, the
     * edits DevCrew refused (kept since 2026-11-23) and its handoff. The page's "why it is not ready" reads these.
     */
    rounds: (result.rounds ?? []).map((r) => ({
      round: Number(r.round ?? 0),
      asked: r.asked ?? [],
      verdict: r.verdict ?? "",
      reasons: r.reasons ?? [],
      kept: r.kept === true,
      stopped: r.stopped ?? null,
      refused: r.refused ?? null,
      handoff: r.handoff ?? "",
      note: r.note ?? null,
      costUsd: Number(r.costUsd ?? 0),
    })),
    applyCommand:
      // Built on other proposals, in DevCrew's own copy: it applies only on top of theirs, so no one command is given.
      patch === undefined || !result.repoRoot || (result.stackedOn ?? []).length > 0
        ? null
        : result.base?.startsWith("devcrew/")
          ? `git apply "${path.join(folder, "change.patch")}"`
          : `git -C "${result.repoRoot}" apply "${path.join(folder, "change.patch")}"`,
    applyOn: patch !== undefined && result.base?.startsWith("devcrew/") ? result.base : null,
  };
}

export type ProposalView = Awaited<ReturnType<typeof readProposal>>;

/** The family tree a proposal page shows: [] for one built on the base alone, null when it is not known yet. */
async function builtOnView(proposalsDir: string, folder: string, stacked: boolean) {
  const record = await readBuiltOn(folder).catch(() => undefined);
  if (!record) return stacked ? null : [];
  return Promise.all(
    record.builtOn.map(async (link) => {
      const pr = await readText(path.join(path.resolve(proposalsDir), link.proposalId), "pr.json");
      const parsed = pr === undefined ? null : (JSON.parse(pr) as PullRequestRecord);
      return { ...link, pullRequest: parsed && { url: parsed.url, branch: parsed.branch } };
    }),
  );
}
