export type RosterState = "ACTIVE" | "PENDING" | "REMOVED" | "ABSENT";
type Flow = {
  stage: string | null;
  move: boolean;
  replace: boolean;
  inviteOnly?: boolean;
  pendingSource?: boolean;
  save: (stage: string) => Promise<void>;
  roster: (source: boolean) => Promise<RosterState>;
  remove: () => Promise<void>;
  invite: () => Promise<void>;
  accept: () => Promise<void | boolean>;
  commit: () => Promise<void>;
};

// Persist intent before each irreversible action. On recovery an observed
// postcondition advances the workflow without repeating the remote action.
export async function runFamilyFlow(f: Flow) {
  const stage = f.stage || "check";
  const pastExit = ["invite", "accept", "verify", "commit"].includes(stage);
  if (!pastExit && (f.move || f.replace)) {
    if (f.move && (await f.roster(false)) !== "ABSENT")
      throw Error("目标组已有成员或邀请，请核实");
    const before = await f.roster(true);
    if (
      (before === "ACTIVE" && !f.pendingSource) ||
      (before === "PENDING" && f.pendingSource)
    ) {
      await f.save("remove");
      await f.remove();
      if ((await f.roster(true)) !== "REMOVED") throw Error("原组尚未确认退出");
    } else if (before !== "REMOVED" || stage !== "remove")
      throw Error("原组身份变化，请核实");
  }
  if (!pastExit) await f.save("invite");
  let state = await f.roster(false);
  if (state === "ABSENT" || state === "REMOVED") {
    if (["accept", "verify", "commit"].includes(stage))
      throw Error("原邀请已不可见，请核对后重新发起");
    if (pastExit) await f.save("invite");
    await f.invite();
    state = await f.roster(false);
  }
  if (f.inviteOnly && state === "PENDING") {
    await f.save("commit");
    await f.commit();
    return;
  }
  if (state === "PENDING") {
    if (["verify", "commit"].includes(stage))
      throw Error("已接受邀请，等待目标组同步，请稍后再核实");
    await f.save("accept");
    const proven = await f.accept();
    await f.save("verify");
    state = proven ? "ACTIVE" : await f.roster(false);
  }
  if (state !== "ACTIVE") throw Error("目标母号尚未确认成员身份");
  await f.save("commit");
  await f.commit();
}
