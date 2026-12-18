"use client";

import { useEffect } from "react";
import { ErrorFallbackView } from "@/components/aurora/ErrorBoundary";

export default function SkillsError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[SkillsError]", error);
  }, [error]);

  return <ErrorFallbackView error={error} onRetry={reset} variant="page" label="Skills" />;
}
