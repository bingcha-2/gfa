type Props = {
  health: { checkedAt: string; paidTier?: string };
  member?: { status: string; createdAt?: string; joinedAt?: string | null };
};

function tierName(id: string) {
  const raw = id.toLowerCase();
  if (raw.includes("ultra")) return "Ultra";
  if (raw.includes("pro") || raw.includes("premium")) return "Pro";
  if (raw.includes("free")) return "Free";
  return id;
}

export function TierBadge({ health, member }: Props) {
  const { paidTier, checkedAt } = health;
  if (!paidTier) return null;

  const active = member?.status === "ACTIVE";
  const since = (active && member?.joinedAt) || member?.createdAt;
  const stale = since && Date.parse(checkedAt) < Date.parse(since);
  const name = tierName(paidTier);
  const label = stale ? (active ? "入组后未检测套餐" : "邀请后未检测套餐") : name;
  const title = stale ? `${name} · ${paidTier}` : paidTier;

  const highlight = !stale && name;
  const color = highlight === "Ultra"
    ? "bg-violet-500/15 text-violet-700 dark:text-violet-300"
    : highlight === "Pro"
      ? "bg-sky-500/15 text-sky-700 dark:text-sky-300"
      : "bg-muted text-muted-foreground";
  return <span title={title} className={"rounded-full px-2 py-0.5 font-medium " + color}>{label}</span>;
}
