export function ScoreBadge({ score }: { score: number | null }) {
  if (score === null) {
    return (
      <span className="badge badge-null">
        — <small>unscored</small>
      </span>
    );
  }

  const colorClass = score >= 80 ? 'badge-green' : score >= 50 ? 'badge-amber' : 'badge-red';
  return <span className={`badge ${colorClass}`}>{Math.round(score)}</span>;
}
