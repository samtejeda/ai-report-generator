import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/**
 * "Something is running" panel: a polite live region with a quiet pulsing dot and the caller's
 * words. No progress bar (the length is not known), and the pulse stops under reduced motion.
 */
export function WorkingState({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <div role="status" className={cn("flex items-start gap-3 rounded-lg border border-border bg-soft px-4 py-3", className)} {...props}>
      <span aria-hidden="true" className="mt-2 size-2 shrink-0 rounded-full bg-primary motion-safe:animate-pulse" />
      <div className="flex flex-col gap-1">{children}</div>
    </div>
  );
}
