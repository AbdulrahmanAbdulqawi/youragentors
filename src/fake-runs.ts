// For tests: a stand-in for the runs table. A run logged at its end (logRun) is one row; a long run (startRun, then
// updateRun as it spends, 2026-11-22) is one row too, changed in place, so a test reads every run's last state the
// same way: [kind, repo, durationMs, inputTokens, outputTokens, costUsd, ok, detail].

export function fakeRuns() {
  const runs: unknown[][] = [];
  /** Answers the run log's queries; undefined for any other, which the test's own stand-in then answers. */
  const answer = (sql: string, params: unknown[] = []): { rows: unknown[]; rowCount: number } | undefined => {
    if (sql.includes("INSERT INTO runs") && sql.includes("RETURNING id")) {
      runs.push([params[0], params[1], 0, 0, 0, 0, false, params[2]]);
      return { rows: [{ id: runs.length }], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO runs")) {
      runs.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (sql.trimStart().startsWith("UPDATE runs SET duration_ms")) {
      const row = runs[Number(params[0]) - 1];
      if (!row) return { rows: [], rowCount: 0 };
      [row[2], row[3], row[4], row[5]] = [params[1], params[2], params[3], params[4]];
      if (params[5] !== null && params[5] !== undefined) row[6] = params[5];
      if (params[6] !== null && params[6] !== undefined) row[7] = params[6];
      return { rows: [], rowCount: 1 };
    }
    return undefined;
  };
  return { runs, answer };
}
