import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { createClient } from "@/lib/supabase/server";
import { ReadersCard, ReadersCardSkeleton } from "../ReadersCard";
import { sanitizeNextPath } from "../utils";

export const metadata: Metadata = {
  title: "Create a card",
};

async function SignupContent({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const params = await searchParams;
  const nextRaw = Array.isArray(params.next) ? params.next[0] : params.next;
  const nextPath = sanitizeNextPath(nextRaw);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (user) {
    redirect(nextPath);
  }

  return <ReadersCard mode="signup" nextPath={nextPath} />;
}

export default function SignupPage({ searchParams }: PageProps<"/signup">) {
  return (
    <Suspense fallback={<ReadersCardSkeleton />}>
      <SignupContent searchParams={searchParams} />
    </Suspense>
  );
}
