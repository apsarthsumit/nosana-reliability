# Scoring

How a host's reliability score (0 to 100) is computed. The code is in `packages/backend/src/scoring/engine.ts`.

Each tick that ran at least one canary, the engine looks at every host with canary runs in the last 7 days and recomputes its score from two windows, the last 24 hours and the last 7 days.

## Formula

The score is a weighted average of up to three terms:

| Term | Weight |
| --- | --- |
| Success rate, last 24 hours | 0.5 |
| Success rate, last 7 days | 0.3 |
| Speed | 0.2 |

$$\text{score} = 100 \times \frac{\sum \text{weight}_i \times \text{term}_i}{\sum \text{weight}_i}$$

If a term is missing, for example a host with no runs in the last 24 hours, its weight is left out of both sums, so the remaining terms share the score. If every term is missing the score is 0.

### Success rate

Raw rates are pulled toward 0.5 by adding 3 imaginary runs, 1.5 successes and 1.5 failures. One success in one run therefore does not score 100%.

$$\text{rate} = \frac{\text{successes} + 1.5}{\text{runs} + 3}$$

This is applied separately to the 24 hour and 7 day windows. A run counts as a success only if the canary finished with status `success`.

### Speed

Speed uses the average duration of the host's successful runs in the last 7 days, compared with the canary deadline `D` (`CANARY_DEADLINE_SECONDS`):

- at or under `0.25 * D`: 1.0
- at or over `D`: 0.0
- in between, a straight line from 1.0 down to 0.0:

$$\text{speed} = \frac{D - \text{avg}}{D - 0.25D}$$

## Worked examples

Both use a 90 second deadline, so the speed range is 22,500 ms to 90,000 ms.

### A host with a full history

8 successes in 10 runs over 24 hours, 40 in 50 over 7 days, average duration 35,000 ms.

- 24h rate: (8 + 1.5) / (10 + 3) = 0.7308, times 0.5 = 0.3654
- 7d rate: (40 + 1.5) / (50 + 3) = 0.7830, times 0.3 = 0.2349
- speed: (90,000 - 35,000) / 67,500 = 0.8148, times 0.2 = 0.1630
- total weight 1.0, so the score is (0.3654 + 0.2349 + 0.1630) * 100 = **76.33**

### A host with nothing in the last 24 hours

No 24h runs. 5 successes in 5 runs over 7 days, average duration 15,000 ms.

- 24h rate: missing, so its 0.5 weight is dropped
- 7d rate: (5 + 1.5) / (5 + 3) = 0.8125, times 0.3 = 0.2438
- speed: 15,000 is under 22,500, so 1.0, times 0.2 = 0.2
- total weight 0.5, so the score is (0.2438 + 0.2) / 0.5 * 100 = **88.75**

## Limits

- Hosts with few runs still swing a lot, even with the smoothing.
- A canary runs `echo canary-ok` in Alpine. It says nothing about GPU speed, memory, disk or network.
- A failed or timed-out canary is not always the host's fault. See [ARCHITECTURE.md](ARCHITECTURE.md) for when a timeout is charged to a host.
