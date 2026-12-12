'use client';

import { useEffect } from 'react';

export default function ErrorBoundary({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Dashboard Error:', error);
  }, [error]);

  return (
    <div className="notice-error" role="alert">
      <h2>Something went wrong</h2>
      <p style={{ margin: '0.5rem 0 1rem 0' }}>
        {error.message || 'An unexpected error occurred while rendering the dashboard.'}
      </p>
      <button
        type="button"
        className="btn btn-primary"
        onClick={() => reset()}
      >
        Retry
      </button>
    </div>
  );
}
