# Reliability Scoring Engine

This document details the mathematical model, formula implementation, worked numeric examples, and known limitations of the host reliability scoring engine in `packages/backend/src/scoring/engine.ts`.

## Scoring Formula

Host scores range from `0` to `100`. The engine evaluates metrics over two rolling time windows: 24 hours (`nowMs - 86,400,000`) and 7 days (`nowMs - 604,800,000`). Only hosts with canary runs in the last 7 days are recomputed.

The total score is calculated as a weighted average of up to three component terms:

$$\text{Final Score} = \left( \frac{\text{Weighted Sum}}{\text{Total Weight}} \right) \times 100$$

Where component weights are assigned as:
- **24-Hour Success Rate**: Weight = `0.5`
- **7-Day Success Rate**: Weight = `0.3`
- **Speed Score**: Weight = `0.2`

If any component metric is `null` (for example, no runs exist in the 24-hour window), its assigned weight is omitted from `Total Weight`, redistributing its influence proportionally among the available metrics. If `Total Weight === 0`, the function returns `0`.

### 1. Bayesian Success Rate Smoothing

To prevent small sample sizes (such as 1 success out of 1 run) from skewing scores to 100%, success rates are smoothed toward a prior expectation of `0.5` using 3 pseudo-runs (1.5 successes, 1.5 failures):

$$\text{Smoothed Rate}_{24h} = \frac{\text{Successes}_{24h} + 1.5}{\text{Runs}_{24h} + 3}$$

$$\text{Smoothed Rate}_{7d} = \frac{\text{Successes}_{7d} + 1.5}{\text{Runs}_{7d} + 3}$$

### 2. Speed Score Component

The speed score evaluates the average execution duration (`avgDurationMs`) of successful runs within the 7-day window relative to the canary deadline (`deadlineMs`):

- $\text{minThreshold} = 0.25 \times \text{deadlineMs}$
- $\text{maxThreshold} = \text{deadlineMs}$

Rules:
- If $\text{avgDurationMs} \le \text{minThreshold}$, $\text{Speed Score} = 1.0$.
- If $\text{avgDurationMs} \ge \text{maxThreshold}$, $\text{Speed Score} = 0.0$.
- Otherwise:
  $$\text{Speed Score} = \frac{\text{maxThreshold} - \text{avgDurationMs}}{\text{maxThreshold} - \text{minThreshold}}$$

Clamped to the range $[0.0, 1.0]$.

## Worked Numeric Examples

### Example 1: Full History Host

Consider a host with the following performance metrics and a deadline of 90,000 ms (90 seconds):
- **24-Hour Window**: 8 successes out of 10 runs (`runs24h` = 10, `successRate24h` = 0.8)
- **7-Day Window**: 40 successes out of 50 runs (`runs7d` = 50, `successRate7d` = 0.8)
- **Average Duration**: `avgDurationMs` = 35,000 ms
- **Canary Deadline**: `deadlineMs` = 90,000 ms

#### Step 1: Calculate 24h Component
- $\text{Successes}_{24h} = 0.8 \times 10 = 8$
- $\text{Smoothed Rate}_{24h} = \frac{8 + 1.5}{10 + 3} = \frac{9.5}{13} \approx 0.730769$
- $\text{Weighted Value}_{24h} = 0.730769 \times 0.5 \approx 0.365385$
- $\text{Weight}_{24h} = 0.5$

#### Step 2: Calculate 7d Component
- $\text{Successes}_{7d} = 0.8 \times 50 = 40$
- $\text{Smoothed Rate}_{7d} = \frac{40 + 1.5}{50 + 3} = \frac{41.5}{53} \approx 0.783019$
- $\text{Weighted Value}_{7d} = 0.783019 \times 0.3 \approx 0.234906$
- $\text{Weight}_{7d} = 0.3$

#### Step 3: Calculate Speed Component
- $\text{minThreshold} = 0.25 \times 90,000 = 22,500\text{ ms}$
- $\text{maxThreshold} = 90,000\text{ ms}$
- $\text{Speed Score} = \frac{90,000 - 35,000}{90,000 - 22,500} = \frac{55,000}{67,500} \approx 0.814815$
- $\text{Weighted Value}_{\text{speed}} = 0.814815 \times 0.2 \approx 0.162963$
- $\text{Weight}_{\text{speed}} = 0.2$

#### Step 4: Final Score Computation
- $\text{Total Weight} = 0.5 + 0.3 + 0.2 = 1.0$
- $\text{Weighted Sum} = 0.365385 + 0.234906 + 0.162963 = 0.763254$
- $\text{Reliability Score} = \left( \frac{0.763254}{1.0} \right) \times 100 = 76.33$

---

### Example 2: Host with Omitted Metric (Null 24h Window)

Consider a host that was offline during the past 24 hours, but has 7-day activity:
- **24-Hour Window**: No runs (`successRate24h` = `null`, `runs24h` = 0)
- **7-Day Window**: 5 successes out of 5 runs (`runs7d` = 5, `successRate7d` = 1.0)
- **Average Duration**: `avgDurationMs` = 15,000 ms
- **Canary Deadline**: `deadlineMs` = 90,000 ms

#### Step 1: 24h Component
- Metric is `null`. Weight added = `0`.

#### Step 2: Calculate 7d Component
- $\text{Successes}_{7d} = 1.0 \times 5 = 5$
- $\text{Smoothed Rate}_{7d} = \frac{5 + 1.5}{5 + 3} = \frac{6.5}{8} = 0.8125$
- $\text{Weighted Value}_{7d} = 0.8125 \times 0.3 = 0.24375$
- $\text{Weight}_{7d} = 0.3$

#### Step 3: Calculate Speed Component
- $\text{minThreshold} = 0.25 \times 90,000 = 22,500\text{ ms}$
- Because $15,000 \le 22,500$, $\text{Speed Score} = 1.0$.
- $\text{Weighted Value}_{\text{speed}} = 1.0 \times 0.2 = 0.20$
- $\text{Weight}_{\text{speed}} = 0.2$

#### Step 4: Final Score Computation
- $\text{Total Weight} = 0.3 + 0.2 = 0.5$
- $\text{Weighted Sum} = 0.24375 + 0.20 = 0.44375$
- $\text{Reliability Score} = \left( \frac{0.44375}{0.5} \right) \times 100 = 88.75$

## Known Scoring Limitations

1. **Small Sample Size Sensitivity**: Although Bayesian smoothing pulls low-count hosts toward 0.5, small sample sizes can still distort scores compared to hosts with long histories.
2. **Non-Representative Workload**: Canary jobs run minimal shell commands (`echo canary-ok` inside Alpine Linux). They do not test heavy GPU compute, high memory allocation, sustained I/O, or network bandwidth.
3. **Absence of Hardware Benchmarking**: Scores measure basic node responsiveness and queue performance. The engine does not benchmark specific GPU hardware capabilities or floating-point performance.
