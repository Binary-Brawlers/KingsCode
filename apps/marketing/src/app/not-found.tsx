import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Page not found — KingsCode",
  description: "The page you are looking for does not exist on kingscode.dev.",
};

export default function NotFound() {
  return (
    <main
      id="main-content"
      className="mx-auto flex min-h-screen max-w-xl flex-col items-center justify-center px-6 py-24 text-center"
    >
      <p className="font-mono text-sm uppercase tracking-widest opacity-70">404</p>
      <h1 className="mt-3 text-4xl font-semibold tracking-tight">Page not found</h1>
      <p className="mt-4 text-base opacity-80">
        This page does not exist on KingsCode. Head back to the workspace overview or explore
        KingsCode Cloud.
      </p>
      <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
        <Link href="/" className="button primary">
          Back to KingsCode
        </Link>
        <Link href="/cloud" className="button secondary">
          Explore KingsCode Cloud
        </Link>
      </div>
    </main>
  );
}
