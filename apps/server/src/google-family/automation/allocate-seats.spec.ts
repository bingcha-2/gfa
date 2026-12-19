import { it, expect } from "vitest";
import { allocateSeats } from "./allocate-seats";
const groups = ["a", "b"].map((groupId) => ({
  groupId,
  accountEmail: groupId,
  accountId: groupId,
  availableSlots: 1,
}));
it("reassigns a flexible child to fit one constrained by its source", () => {
  const rows = allocateSeats(
    [
      { id: "x", motherGroupId: null },
      { id: "y", motherGroupId: "b" },
    ],
    groups,
  );
  expect(rows.map((x) => x.groupId)).toEqual(["b", "a"]);
});
it("rejects partial allocation", () => {
  expect(() => allocateSeats([{ id: "x", motherGroupId: "a" }], groups.slice(0, 1))).toThrow("不足");
});
it("prefers empty groups 1-to-1 first while still allowing multiple children per group without hard cap", () => {
  const multi = [
    { groupId: "g1", accountEmail: "m1@example.org", accountId: "a1", availableSlots: 5, occupiedCount: 0 },
    { groupId: "g2", accountEmail: "m2@example.org", accountId: "a2", availableSlots: 5, occupiedCount: 0 },
  ];
  const spread = allocateSeats(
    [
      { id: "c1", motherGroupId: null },
      { id: "c2", motherGroupId: null },
    ],
    multi,
  );
  expect(spread.map((r) => r.groupId)).toEqual(["g1", "g2"]);

  const overflow = allocateSeats(
    [
      { id: "c1", motherGroupId: null },
      { id: "c2", motherGroupId: null },
      { id: "c3", motherGroupId: null },
    ],
    [multi[0]],
  );
  expect(overflow.map((r) => r.groupId)).toEqual(["g1", "g1", "g1"]);
});
