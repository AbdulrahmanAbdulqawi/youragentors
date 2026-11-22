// What an agent is doing, in plain words, for the person watching a job on
// the screen (asked for by Abdulrahman, 2026-11-20): each tool call as it is
// answered, and each stage of a run. Pure: no I/O.
//
// Paths and patterns come from the model, which read untrusted repository
// content, so each is cut short; the screen shows them as text, never markup.

import type { ModelTool } from "./agent.ts";

/** One line for the person. A stage is a step of the run (writing, checking, reviewing); the rest are tool calls. */
export interface ActivityLine {
  text: string;
  stage?: boolean;
  /** For a stage: the step it starts, by key (src/progress.ts), so its time can be measured and estimated. */
  step?: string;
}

export type OnActivity = (line: ActivityLine) => void;

/** A value the model gave, on one line and cut to `max` characters. */
function cut(value: unknown, max = 80): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** How many matching lines a grep answer holds, the ones it left out included. */
function grepCount(answer: string): number {
  const shown = answer.split("\n").filter((line) => /^[^\s<(][^:]*:\d+: /.test(line)).length;
  const more = Number(/\((\d+) more matching lines? not shown/.exec(answer)?.[1] ?? 0);
  return shown + more;
}

/** The reason in an edit tool's refusal: between the file and the advice that follows it. */
function refusalReason(answer: string, file: string): string {
  const start = answer.indexOf(`${file}: `);
  const rest = start >= 0 ? answer.slice(start + file.length + 2) : answer;
  const end = rest.search(/\. (Fix the edit|If the goal)/);
  return cut(end >= 0 ? rest.slice(0, end) : rest, 120);
}

/** A tool call in plain words, from what was asked and what came back. */
export function describeToolCall(name: string, args: Record<string, unknown>, answer: string): string {
  switch (name) {
    case "read_file": {
      const path = cut(args.path);
      if (answer.startsWith("Cannot read")) return `Could not read ${path}`;
      const from = typeof args.start_line === "number" ? args.start_line : undefined;
      const to = typeof args.end_line === "number" ? args.end_line : undefined;
      return `Read ${path}${from ? ` (lines ${from}–${to ?? "end"})` : ""}`;
    }
    case "grep": {
      const where = typeof args.path === "string" && args.path.trim() !== "" ? ` in ${cut(args.path, 60)}` : "";
      const pattern = `Searched the code for “${cut(args.pattern, 60)}”${where}`;
      if (answer.startsWith("The search failed") || answer.startsWith("Cannot search")) return `${pattern}: the search failed`;
      if (answer.includes("(no matches)")) return `${pattern}: no matches`;
      const n = grepCount(answer);
      return `${pattern}: ${n} matching line${n === 1 ? "" : "s"}`;
    }
    case "list_files":
      return `Looked inside ${typeof args.path === "string" && args.path.trim() !== "" ? cut(args.path) : "the top folder"}`;
    case "search":
      return `Searched the project index for “${cut(args.query, 60)}”`;
    case "edit_file":
    case "create_file": {
      const file = cut(args.file);
      const creating = name === "create_file";
      if (answer.startsWith("Applied:")) {
        const outside = answer.includes("outside the spec") ? " (outside the spec: it will need your OK)" : "";
        return `${creating ? "Created" : "Changed"} ${file}${outside}`;
      }
      return `Refused ${creating ? "a new file" : "a change to"} ${file}: ${refusalReason(answer, String(args.file ?? ""))}`;
    }
    default:
      return `Used ${cut(name, 40)}`;
  }
}

/** The tools, each reporting its call to `onActivity` once it has its answer. Unchanged without `onActivity`. */
export function reportingTools(tools: ModelTool[], onActivity: OnActivity | undefined): ModelTool[] {
  if (!onActivity) return tools;
  return tools.map((tool) => ({
    ...tool,
    run: async (args: Record<string, unknown>) => {
      const answer = await tool.run(args);
      onActivity({ text: describeToolCall(tool.name, args, answer) });
      return answer;
    },
  }));
}

/** The line for a model told to finish early (decision D12, v4 item B5). */
export function toldLine(who: string, told: "budget" | "tool limit"): ActivityLine {
  return {
    text:
      told === "budget"
        ? `The ${who} was told to finish now: its money is nearly used up.`
        : `The ${who} was told to finish now: it has used all its tool calls.`,
  };
}
