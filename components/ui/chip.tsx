import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

const tones = {
  neutral: "border-border bg-soft text-foreground",
  accent: "border-primary bg-soft text-primary",
  warn: "border-warn-line bg-warn text-foreground",
  danger: "border-destructive bg-card text-destructive",
} as const;

export type ChipTone = keyof typeof tones;

/** A small status label ("Draft", "Deactivated"). The words carry the meaning; the tone only supports them. */
export function Chip({ tone = "neutral", className, ...props }: ComponentProps<"span"> & { tone?: ChipTone }) {
  return <span className={cn("inline-flex items-center rounded-md border px-2 py-0.5 text-sm", tones[tone], className)} {...props} />;
}
