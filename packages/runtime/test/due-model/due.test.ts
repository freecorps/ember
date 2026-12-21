// The due-index protocol's model (#247, docs/design/due-indexes.md §9): every job explored to the end, safety and
// liveness. The counts are exact: the exploration is deterministic, so a change to the model's steps or bounds shows
// here and its new counts are copied from the failure.

import { describe, expect, test } from "vitest";
import { checkDue, dueJobs, jobName } from "./model.ts";

// [job, states, transitions]
const EXPECTED: Array<[string, number, number]> = [
  ["good+good, deploy none", 24908, 90459],
  ["good+good, deploy remove", 38071, 143379],
  ["good+good, deploy add", 27129, 101432],
  ["good+leave, deploy none", 36167, 123389],
  ["good+leave, deploy remove", 52642, 190892],
  ["good+leave, deploy add", 38440, 134501],
  ["good+throw, deploy none", 54355, 184829],
  ["good+throw, deploy remove", 78896, 285664],
  ["good+throw, deploy add", 56625, 195910],
  ["good+flaky, deploy none", 61122, 215721],
  ["good+flaky, deploy remove", 86376, 320951],
  ["good+flaky, deploy add", 63476, 227076],
  ["leave+leave, deploy none", 51580, 165695],
  ["leave+leave, deploy remove", 72673, 251695],
  ["leave+leave, deploy add", 54041, 177687],
  ["leave+throw, deploy none", 78479, 246317],
  ["leave+throw, deploy remove", 109583, 372247],
  ["leave+throw, deploy add", 80960, 258309],
  ["leave+flaky, deploy none", 91032, 299503],
  ["leave+flaky, deploy remove", 123666, 435412],
  ["leave+flaky, deploy add", 93561, 311564],
  ["throw+throw, deploy none", 80241, 245379],
  ["throw+throw, deploy remove", 111092, 369546],
  ["throw+throw, deploy add", 82734, 257358],
  ["throw+flaky, deploy none", 90320, 289420],
  ["throw+flaky, deploy remove", 122502, 421987],
  ["throw+flaky, deploy add", 92819, 301412],
  ["flaky+flaky, deploy none", 105260, 358538],
  ["flaky+flaky, deploy remove", 139426, 503185],
  ["flaky+flaky, deploy add", 107773, 370545],
  ["datenow+good, deploy none", 35449, 121016],
  ["datenow+throw, deploy none", 77645, 242258],
  ["mover+good, deploy none", 20794, 76630],
  ["mover+leave, deploy none", 28846, 98504],
  ["mover+throw, deploy none", 43697, 145412],
  ["mover+flaky, deploy none", 48523, 169906],
  ["patch+good, deploy none", 59305, 208369],
  ["patch+throw, deploy none", 130591, 422583],
  ["patch+lease, deploy none", 143696, 558425],
  ["lease+good, deploy none", 68902, 259944],
  ["lease+leave, deploy none", 99284, 361985],
  ["lease+throw, deploy none", 162563, 576866],
  ["lease+lease, deploy none", 157092, 693121],
  ["good+throw, deploy none, gate", 193892, 749060],
  ["leave+flaky, deploy none, gate", 323833, 1212031],
  ["flaky+flaky, deploy none, gate", 369667, 1421090],
  ["good+good, deploy none, coalesce", 7766, 26911],
  ["good+leave, deploy none, coalesce", 9614, 31591],
  ["good+throw, deploy none, coalesce", 13087, 42310],
  ["good+flaky, deploy none, coalesce", 14579, 48787],
  ["leave+leave, deploy none, coalesce", 11680, 36608],
  ["leave+throw, deploy none, coalesce", 15947, 48640],
  ["leave+flaky, deploy none, coalesce", 18125, 57639],
  ["throw+throw, deploy none, coalesce", 16378, 49162],
  ["throw+flaky, deploy none, coalesce", 17187, 53481],
  ["flaky+flaky, deploy none, coalesce", 19832, 64909],
  ["kill+good, deploy none, multi", 43023, 130658],
  ["kill+leave, deploy none, multi", 55206, 162373],
  ["kill+flaky, deploy none, multi", 62425, 185793],
  ["kill+kill, deploy none, multi", 41552, 126117],
  ["good+throw, deploy none, multi", 29405, 85887],
  ["flaky+flaky, deploy none, multi", 53731, 162510],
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
