"use client";

import { useEffect } from "react";
import { ErrorFallbackView } from "@/components/aurora/ErrorBoundary";
import { isChunkLoadError, recoverFromChunkError } from "@/lib/build-update";

export default function StudioError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    if (isChunkLoadError(error)) {
      void recoverFromChunkError(error, { forceEvenIfWriting: true });
    }
    console.error("[StudioError]", error);
  }, [error]);

  return <ErrorFallbackView error={error} onRetry={reset} variant="page" label="Studio" />;
}
