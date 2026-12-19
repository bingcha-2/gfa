import { AsyncLocalStorage } from "node:async_hooks";
export const execution = new AsyncLocalStorage<{
  id: string;
  leaseId: string;
}>();
export function leaseWhere(id: string, token?: string) {
  const owner = execution.getStore();
  const leaseId = token ?? (owner?.id === id ? owner.leaseId : undefined);
  return leaseId ? { leaseId, leaseUntil: { gt: new Date() } } : {leaseId:null};
}
