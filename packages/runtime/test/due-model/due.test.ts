// The due-index protocol's model (#247, docs/design/due-indexes.md §9): every job explored to the end, safety and
// liveness. The counts are exact: the exploration is deterministic, so a change to the model's steps or bounds shows
// here and its new counts are copied from the failure.

import { describe, expect, test } from "vitest";
import { checkDue, dueJobs, jobName } from "./model.ts";

// [job, states, transitions]
const EXPECTED: Array<[string, number, number]> = [
  ["good+good, deploy none", 28674, 101470],
  ["good+good, deploy remove", 45066, 167271],
  ["good+good, deploy add", 30895, 112443],
  ["good+leave, deploy none", 41326, 137981],
  ["good+leave, deploy remove", 62590, 224614],
  ["good+leave, deploy add", 43599, 149093],
  ["good+throw, deploy none", 62013, 206462],
  ["good+throw, deploy remove", 92806, 332882],
  ["good+throw, deploy add", 64305, 217575],
  ["good+flaky, deploy none", 69082, 238457],
  ["good+flaky, deploy remove", 100724, 370330],
  ["good+flaky, deploy add", 71458, 249844],
  ["leave+leave, deploy none", 58963, 186839],
  ["leave+leave, deploy remove", 87441, 303183],
  ["leave+leave, deploy add", 61424, 198831],
  ["leave+throw, deploy none", 90472, 280298],
  ["leave+throw, deploy remove", 131482, 446948],
  ["leave+throw, deploy add", 92975, 292322],
  ["leave+flaky, deploy none", 104035, 337922],
  ["leave+flaky, deploy remove", 147245, 518971],
  ["leave+flaky, deploy add", 106586, 350015],
  ["throw+throw, deploy none", 93402, 281248],
  ["throw+throw, deploy remove", 134034, 445513],
  ["throw+throw, deploy add", 95939, 293291],
  ["throw+flaky, deploy none", 104310, 328601],
  ["throw+flaky, deploy remove", 146590, 503369],
  ["throw+flaky, deploy add", 106853, 340657],
  ["flaky+flaky, deploy none", 120623, 402528],
  ["flaky+flaky, deploy remove", 165733, 594632],
  ["flaky+flaky, deploy add", 123180, 414599],
  ["datenow+good, deploy none", 40058, 134159],
  ["datenow+throw, deploy none", 87106, 268935],
  ["mover+good, deploy none", 24332, 86775],
  ["mover+leave, deploy none", 33532, 111497],
  ["mover+throw, deploy none", 50487, 164091],
  ["mover+flaky, deploy none", 55569, 189518],
  ["patch+good, deploy none", 67661, 233979],
  ["patch+throw, deploy none", 151230, 484928],
  ["patch+lease, deploy none", 159528, 615854],
  ["lease+good, deploy none", 75713, 282038],
  ["lease+leave, deploy none", 109277, 395103],
  ["lease+throw, deploy none", 179143, 631772],
  ["lease+lease, deploy none", 169015, 736107],
  ["good+throw, deploy none, gate", 218055, 830452],
  ["leave+flaky, deploy none, gate", 366226, 1358992],
  ["flaky+flaky, deploy none, gate", 419546, 1589472],
  ["good+good, deploy none, coalesce", 9087, 30450],
  ["good+leave, deploy none, coalesce", 10967, 35183],
  ["good+throw, deploy none, coalesce", 14917, 47155],
  ["good+flaky, deploy none, coalesce", 16453, 53659],
  ["leave+leave, deploy none, coalesce", 13084, 40276],
  ["leave+throw, deploy none, coalesce", 17855, 53635],
  ["leave+flaky, deploy none, coalesce", 20077, 62721],
  ["throw+throw, deploy none, coalesce", 18675, 55036],
  ["throw+flaky, deploy none, coalesce", 19510, 59348],
  ["flaky+flaky, deploy none, coalesce", 22213, 70864],
  ["kill+good, deploy none, multi", 43023, 130658],
  ["kill+leave, deploy none, multi", 56025, 164620],
  ["kill+flaky, deploy none, multi", 63322, 188165],
  ["kill+kill, deploy none, multi", 41552, 126117],
  ["good+throw, deploy none, multi", 29765, 86950],
  ["flaky+flaky, deploy none, multi", 54781, 165755],
  ["good+leave, deploy none, maxAttempts 1", 32336, 108592],
  ["good+leave, deploy rollback", 137338, 498837],
  ["lease+good, deploy rollback", 283338, 1201077],
  ["leave+good, deploy none, operator", 63955, 208837],
  ["flaky+flaky, deploy none, operator", 229368, 764919],
  ["lease+leave, deploy none, operator", 211362, 777809],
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
