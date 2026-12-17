---
name: run-evals
description: Run the WeatherAgent eval suite against live Claude and Open-Meteo, and interpret the results.
disable-model-invocation: true
---

# Run evals

Every run makes real Claude calls. A full suite is 28 cases × 3 runs.

1. Confirm the scope with the user before starting: one case (`--case <id>`), one category
   (`--only tool-selection|arguments|faithfulness|errors|scope`) or all. Default to `--runs 1`.
   Use `--runs 3` only when checking flakiness.
2. Run in the background: `npm run eval -- --runs 1 [filters]`. It needs `ANTHROPIC_API_KEY` in `.env`.
3. Read the output:
   - `PASS` = every run passed. `FAIL` = none did. `FLAKY` = some did; report it as a reliability issue, not a pass.
   - Exit code 1 = at least one run failed. Exit code 2 = bad filter or a crash.
4. For each failure, read the printed reply excerpt before changing anything:
   - **faithfulness**: the reply stated a number not found in the tool results. Check whether the number is real
     (a unit conversion, a range like "10-13", a date) before blaming the prompt. The checker is a heuristic.
   - **tool-selection / arguments**: usually a `SYSTEM_PROMPT` routing line or a tool `description`.
   - **errors**: a tool returned something other than an `is_error` result, or the reply didn't explain the problem.
5. Report pass counts per category and the exact failing case ids. Don't edit cases to make them pass
   without telling the user.
