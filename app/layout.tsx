import type { Metadata } from "next";
import { Source_Sans_3, Source_Serif_4 } from "next/font/google";
import { THEME_SCRIPT } from "@/lib/ui/theme-script";
import "./globals.css";

// Self-hosted by next/font: the files are fetched at build time and served from our own domain, so
// the browser never contacts Google (the CSP's font-src stays 'self').
const sourceSans = Source_Sans_3({
  variable: "--font-source-sans",
  subsets: ["latin"],
});

const sourceSerif = Source_Serif_4({
  variable: "--font-source-serif",
  subsets: ["latin"],
  weight: "600",
});

export const metadata: Metadata = {
  title: "AI Report Generator",
  description: "Structured report drafting for school psychologists",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    // suppressHydrationWarning: the script below may set data-theme on <html> before React runs.
    <html lang="en" suppressHydrationWarning className={`${sourceSans.variable} ${sourceSerif.variable} h-full antialiased`}>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
