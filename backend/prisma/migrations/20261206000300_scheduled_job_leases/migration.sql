CREATE TABLE "scheduled_job_leases" (
  "name" TEXT PRIMARY KEY,
  "owner" TEXT NOT NULL,
  "lease_until" TIMESTAMPTZ NOT NULL
);
