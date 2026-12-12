export function pct(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) {
    return '—';
  }
  return `${(val * 100).toFixed(1)}%`;
}

export function seconds(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) {
    return '—';
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

export function relativeTime(ms: number | null | undefined, now = Date.now()): string {
  if (ms === null || ms === undefined || Number.isNaN(ms) || ms <= 0) {
    return '—';
  }
  const diffMs = now - ms;
  if (diffMs < 0) return 'just now';
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function shortenId(id: string): string {
  if (!id) return '';
  if (id.length <= 10) return id;
  return `${id.slice(0, 8)}…`;
}
