import type { ChipTone } from "@/components/ui/chip";
import type { InvitationStatus } from "@/lib/admin/invitation-view";

/** The Chip tone for an invitation's status; the word (STATUS_LABEL) is always shown beside it. */
export function invitationStatusTone(status: InvitationStatus): ChipTone {
  if (status === "accepted") return "accent";
  if (status === "expired") return "warn";
  return "neutral";
}
