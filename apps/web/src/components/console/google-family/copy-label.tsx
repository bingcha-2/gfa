"use client";

import { Copy } from "lucide-react";
import { toast } from "sonner";

export function CopyLabel({ label, value }: { label: string; value: string }) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`${label}已复制`);
    } catch {
      toast.error("复制失败，请检查浏览器剪贴板权限");
    }
  }

  return <button type="button" title={`复制${label}`} aria-label={`复制${label} ${value}`}
    className="relative inline-flex min-h-6 max-w-full cursor-pointer items-center gap-1.5 rounded-sm text-left align-middle hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-ring"
    onClick={copy}>
    <span className="min-w-0 break-all">{value}</span>
    <Copy aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
  </button>;
}
