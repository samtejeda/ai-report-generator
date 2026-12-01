import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

const tones = {
  /** Neutral information. */
  info: "border-border bg-soft",
  /** A prompt to check something (the review prompts): soft accent edge. */
  review: "border-primary bg-soft",
  /** A warning the person should read before going on (amber). */
  warn: "border-warn-line bg-warn",
  /** Something went wrong. */
  danger: "border-destructive bg-card",
} as const;

export type NoteTone = keyof typeof tones;

/**
 * A boxed message. The tone is never the only signal: pass a `title` or write the meaning in the
 * text. Use role="alert" for an error that just appeared and role="note" for a standing prompt.
 */
export function Note({ tone = "info", title, className, children, ...props }: Omit<ComponentProps<"div">, "title"> & { tone?: NoteTone; title?: ReactNode }) {
  return (
    <div className={cn("flex flex-col gap-1 rounded-lg border px-4 py-3 text-base", tones[tone], className)} {...props}>
      {title ? <p className={cn("font-semibold", tone === "danger" && "text-destructive")}>{title}</p> : null}
      {children}
    </div>
  );
}
