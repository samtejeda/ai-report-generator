import Link from "next/link";
import type { ReactNode } from "react";
import { linkClass } from "@/components/ui/link-style";

/**
 * The frame of a signed-in screen: one <main>, a 16 px gutter at phone width (24 px from 640 px up),
 * a readable column, an optional "back" link above the one <h1>, and a 22 px gap between blocks.
 * The signed-in header (nav, theme button) comes from app/(app)/layout.tsx.
 */
export function Page({ title, back, children }: { title: string; back?: { href: string; label: string }; children: ReactNode }) {
  return (
    <main className="mx-auto flex w-full max-w-2xl flex-col gap-card p-4 sm:p-6">
      <div className="flex flex-col gap-1">
        {back ? (
          <Link href={back.href} className={`${linkClass} self-start`}>
            {back.label}
          </Link>
        ) : null}
        <h1 className="text-2xl">{title}</h1>
      </div>
      {children}
    </main>
  );
}
