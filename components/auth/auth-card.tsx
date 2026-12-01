import type { ReactNode } from "react";
import { Card } from "@/components/ui/card";
import { ThemeToggle } from "@/components/ui/theme-toggle";

// The same field styling now lives in components/ui/field.tsx; forms still import it from here until
// their screen is restyled.
export { fieldClass } from "@/components/ui/field";

// The card for the screens that stand alone (sign in, password, invitation, authenticator, account).
// The theme toggle sits top right inside the card: these are the first screens a visitor sees and
// they have no page header. `themeToggle={false}` for a page that already has one in its header.
export function AuthCard({ title, children, themeToggle = true }: { title: string; children: ReactNode; themeToggle?: boolean }) {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-col justify-center p-4">
      <Card className="flex flex-col gap-card">
        <div className="flex items-start justify-between gap-3">
          <h1 className="text-2xl">{title}</h1>
          {themeToggle ? <ThemeToggle /> : null}
        </div>
        {children}
      </Card>
    </main>
  );
}
