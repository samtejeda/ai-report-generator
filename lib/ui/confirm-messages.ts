// The questions asked before something hard to undo (one shared dialog, components/ui/confirm-dialog.tsx).
// Every heading plus body below is the sentence the browser's own box used to show, split at the
// question mark and not reworded (a test pins that). The confirm and cancel words are NEW
// placeholders for the practice owner: the browser box only had its own OK and Cancel.
// Cancel is the safe choice: it has the focus when the dialog opens and Esc does the same.

export type ConfirmText = {
  heading: string;
  body?: string;
  confirm: string;
  cancel: string;
};

export const CONFIRM_CANCEL = "Cancel";

export const CONFIRM = {
  deleteClient: {
    heading: "Delete this client?",
    body: "It will disappear for everyone in the practice.",
    confirm: "Delete client",
    cancel: CONFIRM_CANCEL,
  },
  deactivateUser: {
    heading: "Deactivate this person?",
    body: "They are signed out and cannot sign in until you reactivate them.",
    confirm: "Deactivate",
    cancel: CONFIRM_CANCEL,
  },
  resetMfa: {
    heading: "Reset this person's authenticator?",
    body: "They are signed out everywhere and must set up a new phone at their next sign-in. Their password does not change.",
    confirm: "Reset authenticator",
    cancel: CONFIRM_CANCEL,
  },
  revokeInvitation: {
    heading: "Revoke this invitation?",
    body: "Its link stops working at once.",
    confirm: "Revoke invitation",
    cancel: CONFIRM_CANCEL,
  },
  endAssignment: {
    heading: "End this assignment?",
    body: "The person loses access to this client on their next request.",
    confirm: "End assignment",
    cancel: CONFIRM_CANCEL,
  },
  makeOwner: {
    heading: "Make this person an owner?",
    body: "Owners can do everything in the practice.",
    confirm: "Make owner",
    cancel: CONFIRM_CANCEL,
  },
  removeOwner: {
    heading: "Remove this person's owner access?",
    confirm: "Remove owner access",
    cancel: CONFIRM_CANCEL,
  },
  finalizeReport: {
    heading: "Finalize this report?",
    body: "It cannot be edited afterwards.",
    confirm: "Finalize report",
    cancel: CONFIRM_CANCEL,
  },
  clearEndpoint: {
    heading: "Clear the inference endpoint for this practice?",
    confirm: "Clear endpoint",
    cancel: CONFIRM_CANCEL,
  },
} as const satisfies Record<string, ConfirmText>;
