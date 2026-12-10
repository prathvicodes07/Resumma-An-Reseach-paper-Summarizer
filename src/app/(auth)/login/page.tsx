import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { createClient } from "@/lib/supabase/server";
import { ReadersCard, ReadersCardSkeleton } from "../ReadersCard";
import { sanitizeNextPath } from "../utils";

export const metadata: Metadata = {
  title: "Sign in",
};

async function LoginContent({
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

  return <ReadersCard mode="login" nextPath={nextPath} />;
}

export default function LoginPage({ searchParams }: PageProps<"/login">) {
  return (
    <Suspense fallback={<ReadersCardSkeleton />}>
      <LoginContent searchParams={searchParams} />
    </Suspense>
  );
}
