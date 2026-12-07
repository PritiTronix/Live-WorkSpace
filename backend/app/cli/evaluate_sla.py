"""
Standalone bounded SLA alert evaluation management command.

Usage:
    python -m backend.app.cli.evaluate_sla --batch-size 200 --max-batches 50
    python -m backend.app.cli.evaluate_sla --org-id <organization_id>

Recommended Production Execution Interval:
    Every 60 seconds via an external scheduler/cron worker (e.g., systemd timer,
    Kubernetes CronJob, or platform scheduled task). No in-app scheduler is active;
    zero-traffic automatic alerts remain pending until an external runner is wired.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import sys
from typing import Optional

from backend.app.database import AsyncSessionLocal, engine
from backend.app.services.sla_alerts import run_bounded_sla_evaluation

logger = logging.getLogger("cli.evaluate_sla")


async def _run(batch_size: int, max_batches: int, org_id: Optional[str]) -> int:
    try:
        summary = await run_bounded_sla_evaluation(
            session_factory=AsyncSessionLocal,
            organization_id=org_id,
            batch_size=batch_size,
            max_batches=max_batches,
        )
        print(json.dumps(summary, indent=2))
        return 1 if summary.get("errors", 0) > 0 else 0
    finally:
        await engine.dispose()


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run bounded SLA warning/urgent/breach evaluation.")
    parser.add_argument("--batch-size", type=int, default=200, help="Tickets per keyset batch (1-500)")
    parser.add_argument("--max-batches", type=int, default=50, help="Maximum batches per run")
    parser.add_argument("--org-id", type=str, default=None, help="Optional single organization ID filter")
    args = parser.parse_args(argv)
    return asyncio.run(_run(args.batch_size, args.max_batches, args.org_id))


if __name__ == "__main__":
    sys.exit(main())
