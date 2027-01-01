-- Every scheduled run writes down that it ran, whether or not it found anything to do.
--
-- The console dates a worker from the trace it left: profile-sync from a metric snapshot, invitation-expiry from
-- an expired-invitation audit row, and the rest from nothing at all. On 1 January 2027 the workers screen showed
-- «بلا تشغيل مسجّل» for four of six queues while the queues themselves reported forty to a hundred completed runs
-- apiece and no failures. Both were true: the handlers ran, found nothing due, and returned - and a run that
-- leaves no side effect is a run no screen can see.
--
-- A side effect is not the same fact as a run. This table is the run: one row per execution, written by the
-- handler itself, including the executions that decided there was nothing to do. The queue's own record is not
-- this record - Redis holds that one and a flush takes it away, while the question "did this run last night"
-- has to survive the cache.
--
-- `ok` and `error` are tied together by a check constraint rather than left to the writer: a failed run without a
-- reason is a row a screen can only draw as a mystery, and a successful run carrying an error says two things at
-- once. `summary` is the handler's own return value as JSON - the counts it read and wrote - so the row answers
-- "did it run" and "did it do anything" from one read.
CREATE TABLE "worker_run_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"worker" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"ok" boolean NOT NULL,
	"summary" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	CONSTRAINT "worker_run_log_ok_error_ck" CHECK ((("ok" and "error" is null) or ((not "ok") and "error" is not null)))
);
--> statement-breakpoint
CREATE INDEX "worker_run_log_worker_finished_idx" ON "worker_run_log" USING btree ("worker","finished_at");
