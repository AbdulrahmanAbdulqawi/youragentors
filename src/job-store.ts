// The screen's jobs, kept on disk so a restart loses nothing (asked for by Abdulrahman, 2026-11-22: "make plans
// survive restarts"). A drafted spec, a plan with its approvals and answers, a plan run's results: each job is one
// JSON file under DevCrew's git-ignored .cache/jobs/, written whole (beside it, then renamed) whenever it changes.
// When the screen starts, the jobs of the last JOB_DAYS days come back; one that was still running when DevCrew
// stopped comes back as failed, saying so, since nothing carried it on.

import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/** DevCrew's own folder for the screen's jobs, under its git-ignored .cache/. */
export const JOBS_DIR = path.join(".cache", "jobs");

/** Jobs older than this are not loaded again: what they made (proposals, reviews) is kept elsewhere. */
export const JOB_DAYS = 30;

/** A job id as the screen makes them: twelve hex characters. Nothing else becomes a file name. */
const JOB_ID = /^[0-9a-f]{12}$/;

/** What every stored job has; the rest of a job is kept as it is. */
export interface StoredJob {
  id: string;
  state: "running" | "done" | "failed";
  message: string;
  startedAt: string;
  /** It was running when DevCrew stopped (2026-11-22): it may carry on from its saved steps (src/checkpoint.ts). */
  cutOff?: boolean;
}

/** Writes a job's whole state. Beside the file first, then renamed, so a crash never leaves half a job. */
export async function saveJob(dir: string, job: StoredJob): Promise<void> {
  if (!JOB_ID.test(job.id)) throw new Error(`"${job.id}" is not a job id`);
  const file = path.join(dir, `${job.id}.json`);
  // One save of a file at a time: two at once (a plan run ending while its plan page saves) wrote the same .tmp file,
  // and one of them failed (2026-11-23). Each waits for the one before it, failed or not, and writes the job as it is then.
  const before = saving.get(file) ?? Promise.resolve();
  const mine = before.catch(() => {}).then(async () => {
    await mkdir(dir, { recursive: true });
    const temporary = `${file}.tmp`;
    await writeFile(temporary, JSON.stringify(job));
    await rename(temporary, file);
  });
  saving.set(file, mine);
  try {
    await mine;
  } finally {
    if (saving.get(file) === mine) saving.delete(file);
  }
}

/** The save in progress for each job file, so saves of one file wait for each other. */
const saving = new Map<string, Promise<void>>();

/**
 * The jobs kept on disk, newest first, from the last `days` days. A job that was running when DevCrew stopped is
 * failed now, with why. A file that is not a job is left out, never thrown on: one bad file loses one job, not all.
 */
export async function loadJobs<T extends StoredJob>(dir: string, now: Date = new Date(), days = JOB_DAYS): Promise<T[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const oldest = now.getTime() - days * 24 * 60 * 60 * 1000;
  const jobs: T[] = [];
  for (const name of names) {
    const id = name.replace(/\.json$/, "");
    if (!name.endsWith(".json") || !JOB_ID.test(id)) continue;
    let job: T;
    try {
      job = JSON.parse(await readFile(path.join(dir, name), "utf8")) as T;
    } catch {
      continue;
    }
    if (job?.id !== id || Number.isNaN(Date.parse(job.startedAt)) || Date.parse(job.startedAt) < oldest) continue;
    if (job.state === "running") {
      job.state = "failed";
      job.cutOff = true;
      job.message = "DevCrew was stopped while this was running, so it did not finish.";
    }
    jobs.push(job);
  }
  return jobs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}
