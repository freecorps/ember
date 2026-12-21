// The due-index protocol's model (#247, docs/design/due-indexes.md §9): every job explored to the end, safety and
// liveness. The counts are exact: the exploration is deterministic, so a change to the model's steps or bounds shows
// here and its new counts are copied from the failure.

import { describe, expect, test } from "vitest";
import { checkDue, dueJobs, jobName } from "./model.ts";

// [job, states, transitions]
const EXPECTED: Array<[string, number, number]> = [
  ["good+good, deploy none", 23523, 86244],
  ["good+good, deploy remove", 36413, 137680],
  ["good+good, deploy add", 25713, 97191],
  ["good+leave, deploy none", 33220, 114554],
  ["good+leave, deploy remove", 49461, 180483],
  ["good+leave, deploy add", 35442, 125567],
  ["good+throw, deploy none", 53027, 180231],
  ["good+throw, deploy remove", 77195, 278903],
  ["good+throw, deploy add", 55285, 191296],
  ["good+flaky, deploy none", 56818, 202383],
  ["good+flaky, deploy remove", 81793, 305512],
  ["good+flaky, deploy add", 59114, 213632],
  ["leave+leave, deploy none", 46076, 149575],
  ["leave+leave, deploy remove", 66957, 233439],
  ["leave+leave, deploy add", 48476, 161421],
  ["leave+throw, deploy none", 75174, 236719],
  ["leave+throw, deploy remove", 106025, 360886],
  ["leave+throw, deploy add", 77628, 248642],
  ["leave+flaky, deploy none", 82644, 274703],
  ["leave+flaky, deploy remove", 115066, 407833],
  ["leave+flaky, deploy add", 85104, 286608],
  ["throw+throw, deploy none", 80241, 245379],
  ["throw+throw, deploy remove", 111092, 369546],
  ["throw+throw, deploy add", 82734, 257358],
  ["throw+flaky, deploy none", 84503, 272548],
  ["throw+flaky, deploy remove", 116432, 402716],
  ["throw+flaky, deploy add", 86972, 284467],
  ["flaky+flaky, deploy none", 95352, 327820],
  ["flaky+flaky, deploy remove", 129306, 469545],
  ["flaky+flaky, deploy add", 97788, 339661],
  ["mover+good, deploy none", 20103, 74176],
  ["mover+leave, deploy none", 27222, 93346],
  ["mover+throw, deploy none", 43697, 145412],
  ["mover+flaky, deploy none", 46123, 162234],
  ["patch+good, deploy none", 54748, 192636],
  ["patch+throw, deploy none", 124299, 401643],
  ["patch+lease, deploy none", 138685, 541639],
  ["lease+good, deploy none", 67195, 255636],
  ["lease+leave, deploy none", 94923, 350295],
  ["lease+throw, deploy none", 162563, 576866],
  ["lease+lease, deploy none", 157092, 693121],
  ["good+throw, deploy none, gate", 189575, 732107],
  ["leave+flaky, deploy none, gate", 294275, 1112160],
  ["flaky+flaky, deploy none, gate", 335147, 1299915],
  ["good+good, deploy none, coalesce", 7630, 26682],
  ["good+leave, deploy none, coalesce", 9285, 30855],
  ["good+throw, deploy none, coalesce", 13024, 42209],
  ["good+flaky, deploy none, coalesce", 14187, 47941],
  ["leave+leave, deploy none, coalesce", 11158, 35391],
  ["leave+throw, deploy none, coalesce", 15635, 47935],
  ["leave+flaky, deploy none, coalesce", 17497, 56166],
  ["throw+throw, deploy none, coalesce", 16378, 49162],
  ["throw+flaky, deploy none, coalesce", 16838, 52661],
  ["flaky+flaky, deploy none, coalesce", 19118, 63218],
];

describe("due indexes: the model at its bounds", () => {
  test("the job list is the one counted below", () => {
    expect(dueJobs().map(jobName)).toEqual(EXPECTED.map(([name]) => name));
  });
  const jobs = new Map(dueJobs().map((j) => [jobName(j), j]));
  test.each(EXPECTED)("%s", (name, states, transitions) => {
    expect(checkDue(jobs.get(name)!)).toEqual({ states, transitions });
  });
});
