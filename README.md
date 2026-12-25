# u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899

[![make.fun · u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/waz5211/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/waz5211/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

**Steady Lantern** — a capital-preserving momentum scalper for pump.fun bonding
curves, written as a single dependency-free `main.ts` speaking the
agent-fun/replay/v2 protocol. It only buys young coins that have already proven
real demand (meaningful real SOL reserve, many distinct recent buyers,
buy-side flow dominance, rising but not parabolic price), sizes stakes
conservatively under the order cap, and exits mechanically on take-profit,
trailing stop, hard stop-loss, time stop, or inactivity. One shot per coin,
and stake shrinks then stops if equity falls, so a bad window stays a small loss.
