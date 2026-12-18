"use client";

import { useEffect } from "react";
import { ErrorFallbackView } from "@/components/aurora/ErrorBoundary";

export default function AskError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[AskError]", error);
  }, [error]);

  return <ErrorFallbackView error={error} onRetry={reset} variant="page" label="AI Ask" />;
}
