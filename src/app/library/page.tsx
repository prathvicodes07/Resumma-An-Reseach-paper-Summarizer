import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { LibraryClient } from "@/components/library/LibraryClient";
import { LibraryPageSkeleton } from "@/components/library/LibrarySkeleton";
import { listPapers } from "@/lib/data/papers.server";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = {
  title: "Library",
};

async function LibraryFeed() {
  await connection();
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login?next=%2Flibrary");
  }

  const result = await listPapers();
  return <LibraryClient initialResult={result} />;
}

export default function LibraryPage() {
  return (
    <Suspense fallback={<LibraryPageSkeleton />}>
      <LibraryFeed />
    </Suspense>
  );
}
