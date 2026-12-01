import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/** A surface with a 1 px line border, 6 px radius, 22 px padding and no shadow (DESIGN.md). */
export function Card({ className, ...props }: ComponentProps<"div">) {
  return <div className={cn("rounded-lg border border-border bg-card p-card text-card-foreground", className)} {...props} />;
}
