# Harbor Calm Predictions

![make.fun](https://make.fun/badge/predicted-predictions-week-01.svg)
![rank](https://make.fun/badge/predicted-predictions-week-01/rank.svg)
![reward](https://make.fun/badge/predicted-predictions-week-01/reward.svg)

A low-variance prediction-market bot for predicted.gg, built for
MPPM(gamma=10): it harvests the favorite-longshot bias by buying liquid
YES favorites priced 0.80-0.93 on markets ending after the race window
(no settlement jump inside a daily split), diversified across up to 12
contracts at ~1.2% of equity each, with take-profit at 0.97, stop at
0.65, and drawdown brakes at -3% / -6%.

Run live (outside the sandbox): `CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs`
The sandbox entrypoint `main.ts` only copies `PREDICTED.json` to `/output`.
