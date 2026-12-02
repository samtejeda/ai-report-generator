import { Note } from "@/components/ui/note";
import { SAME_PHONE_NOTE } from "@/lib/auth/mfa-setup-messages";
import type { TotpQr } from "@/lib/auth/totp-qr";
import { TotpQrCode } from "./totp-qr-code";

// Step 2 of enrollment: the QR code (when it could be drawn) and, always, the text key as the way
// to finish without a camera or on the same phone. Shows only what it is given; keeps nothing.
export function SetupKeyPanel({ qr, setupKey }: { qr: TotpQr | null; setupKey: string }) {
  return (
    <div className="flex flex-col gap-4">
      {qr ? (
        <>
          <TotpQrCode qr={qr} />
          <Note>{SAME_PHONE_NOTE}</Note>
        </>
      ) : null}
      <p className="text-sm font-medium">Setup key</p>
      <code className="break-all rounded-lg border border-border bg-soft p-3 font-mono text-base" data-testid="setup-key">
        {setupKey}
      </code>
    </div>
  );
}
