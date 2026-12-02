import type { ChipTone } from "@/components/ui/chip";

/**
 * The Chip tone for a report's status. The word is always shown; the tone only supports it:
 * finalized is the quiet accent (done), error is danger, generating is amber (still running),
 * everything else (draft, generated) is neutral.
 */
export function reportStatusTone(status: string): ChipTone {
  if (status === "finalized") return "accent";
  if (status === "error") return "danger";
  if (status === "generating") return "warn";
  return "neutral";
}
