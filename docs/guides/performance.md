# Performance and tuning

These numbers describe one machine and are for orientation only. CI does not enforce them.
Measure your own adapter before choosing production settings.

## How it was measured
Run the benchmark with `yarn workspace @time-fit/core benchmark`
([`packages/core/bench/tick-benchmark.mjs`](../../packages/core/bench/tick-benchmark.mjs)).
- Each participant has `tasks` participant-scope tasks due at the tick.
- `pageSize` is 1,000.
- The in-memory store's `maxRecords` is set to the number of decisions in the tick, so every
  claim is kept.
- Each configuration runs one untimed warm-up tick, then three timed ticks, each with a fresh
  in-memory store and engine. The tables show the median of the three timed ticks.
- The simulated-I/O run waits 1 ms before every decision-log call (`claim`, `complete`,
  `fail`), to stand in for a database round trip.

The results below are from 2026-12-08 on an Apple M2 Pro with Node 26.4.

## In-memory decision log

| Participants × tasks | Concurrency | Decisions/sec | ms per tick |
|---|---:|---:|---:|
| 1,000 × 5 | 1 | 41,923 | 119 |
| 1,000 × 5 | 8 | 49,738 | 101 |
| 10,000 × 20 | 1 | 56,955 | 3,512 |
| 10,000 × 20 | 8 | 64,896 | 3,082 |

The in-memory store is CPU-bound, so raising `concurrency` gains little.

## Simulated 1 ms decision-log I/O

| Participants × tasks | Concurrency | Decisions/sec | ms per tick |
|---|---:|---:|---:|
| 1,000 × 5 | 1 | 441 | 11,343 |
| 1,000 × 5 | 8 | 2,707 | 1,847 |
| 1,000 × 5 | 32 | 6,089 | 821 |

When each decision-log call waits on I/O, concurrency 32 was about 14 times faster than
concurrency 1.

## Tuning
- The defaults are conservative: `concurrency: 1` and `pageSize: 100`.
- For an adapter that waits on I/O, start near `concurrency: 8`, then measure. `concurrency`
  ranges from 1 to 64. It keeps each participant's decisions in order, but not the order across
  participants.
- Keep `pageSize` at least four times `concurrency`. Otherwise the last workers of each page
  sit idle while the page finishes.
- `@time-fit/storage-prisma` is tested on SQLite with 50 participants, 2 tasks each, at
  concurrency 8. All 100 decisions complete, with no claim or finalize failures.
