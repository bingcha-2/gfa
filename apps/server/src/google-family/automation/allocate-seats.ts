import { BadRequestException } from "@nestjs/common";

// Spread children 1-per-group across empty/preferred groups first (round-robin seat layers),
// while retaining full native multi-seat capacity and augmenting paths for migration constraints.
export function allocateSeats<C extends { id: string; motherGroupId: string | null }>(
  children: C[],
  groups: {
    groupId: string;
    accountEmail: string;
    accountId: string;
    availableSlots: number;
    occupiedCount?: number;
    activeChildCount?: number;
    memberCount?: number;
  }[],
) {
  const maxSlots = Math.max(0, ...groups.map((g) => g.availableSlots));
  const layeredSeats: Array<{ group: (typeof groups)[number]; rank: number }> = [];
  for (let round = 0; round < maxSlots; round++) {
    for (const g of groups) {
      if (round < g.availableSlots) {
        const occupied =
          g.occupiedCount ?? g.activeChildCount ?? Math.max(0, (g.memberCount ?? 1) - 1);
        layeredSeats.push({ group: g, rank: occupied + round });
      }
    }
  }
  layeredSeats.sort((a, b) => a.rank - b.rank);
  const seats = layeredSeats.map((s) => s.group);

  const owner = new Map<number, C>();
  function assign(child: C, seen: Set<number>): boolean {
    for (const busy of [false, true])
      for (const [i, g] of seats.entries()) {
        if (g.groupId === child.motherGroupId || seen.has(i) || owner.has(i) !== busy) continue;
        seen.add(i);
        const current = owner.get(i);
        if (!current || assign(current, seen)) {
          owner.set(i, child);
          return true;
        }
      }
    return false;
  }
  for (const child of children)
    if (!assign(child, new Set()))
      throw new BadRequestException("所选组的可分配空位不足，迁移时不能分回原组");
  return children.map((c) => {
    const g = seats[[...owner.entries()].find(([, x]) => x === c)![0]];
    return { ...c, groupId: g.groupId, mother: g.accountEmail, accountId: g.accountId };
  });
}
