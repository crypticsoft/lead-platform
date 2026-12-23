# Watch lead flow (the monitor)

Run on a schedule you are given (hourly is typical).

1. Call `monitor.check` and `handoff.list`. With no alerts, say nothing.
2. `source_silent` or `volume_drop`: check `doctor.run`, then ask the person to look at the form or ad platform.
3. `deliveries_parked`: `job.retry` once when the cause is fixed. Do not retry in a loop.
4. `uploads_failed`: read `outcome.report` and report the reason.

Report what was observed and when. Do not guess a cause you have not checked.
