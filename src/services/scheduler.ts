import * as cron from 'node-cron';
import { jobFetcher } from './job-fetcher';
import { queueSnapshot } from './queue-snapshot';
import { aggregator } from './aggregator';
import { database } from './database';
import { config } from '../config';
import { pollCronExpression } from '../utils/cron';
import { isStuckConnection } from './sqlite';

export class SchedulerService {
  private isRunning = false;
  private isFetching = false;
  // Replaced in tests.
  exit: (code: number) => never = (code) => process.exit(code);

  async start(): Promise<void> {
    if (this.isRunning) {
      console.log('Scheduler is already running');
      return;
    }

    console.log('Starting Galaxy job tracking scheduler...');

    await database.connect();
    this.isRunning = true;

    this.scheduleJobFetching();
    this.scheduleAggregation();

    const lastProcessed = await database.getLastProcessedTime('job-fetcher');
    if (!lastProcessed) {
      console.log(
        'No previous processing time found, running initial fetch...'
      );
      await this.runJobFetching();
    }

    console.log('Scheduler started successfully');
  }

  async stop(): Promise<void> {
    if (!this.isRunning) {
      console.log('Scheduler is not running');
      return;
    }

    console.log('Stopping scheduler...');
    await database.disconnect();
    this.isRunning = false;
    console.log('Scheduler stopped');
  }

  private scheduleJobFetching(): void {
    const cronExpression = pollCronExpression(config.polling.intervalMinutes);

    cron.schedule(cronExpression, async () => {
      console.log('Running scheduled job fetching...');
      await this.runJobFetching();
    });

    console.log(
      `Job fetching scheduled every ${config.polling.intervalMinutes} minute(s)`
    );
  }

  private scheduleAggregation(): void {
    cron.schedule('5 * * * *', async () => {
      console.log('Running scheduled aggregation...');
      await this.runAggregation();
    });

    console.log('Aggregation scheduled every hour at 5 minutes past');
  }

  private async runJobFetching(): Promise<void> {
    // A catch-up after downtime can outlast the cron interval.
    if (this.isFetching) {
      console.log('Previous job fetch still running, skipping this one');
      return;
    }
    this.isFetching = true;
    try {
      const result = await jobFetcher.fetchNewJobs();

      console.log('Job fetching completed:', {
        totalFetched: result.totalJobsFetched,
        errorJobs: result.errorJobsFound,
        newJobs: result.newJobsProcessed,
        detailsFetched: result.detailsFetched,
        comparedJobs: result.comparedJobs,
        undispatchedSkipped: result.undispatchedSkipped,
        errors: result.errors.length,
      });

      if (result.errors.length > 0) {
        console.error('Errors during job fetching:', result.errors);
      }
      this.exitIfStuck(result.errors.map((e) => e.error));
    } catch (error) {
      console.error('Failed to run job fetching:', error);
      this.exitIfStuck([error]);
    }
    // After the poll, not on a cron of its own, so the two never send
    // requests to Galaxy at the same time.
    try {
      if (await queueSnapshot.isDue()) {
        const snapshot = await queueSnapshot.takeSnapshot();
        console.log('Queue snapshot taken:', snapshot);
      }
    } catch (error) {
      console.error('Failed to take queue snapshot:', error);
      this.exitIfStuck([error]);
    } finally {
      this.isFetching = false;
    }
  }

  // A connection stuck in a failed transaction holds the write lock until
  // the process ends, so exit and let systemd start a fresh one; the fetch
  // cursor only advances on success, so nothing is skipped.
  private exitIfStuck(errors: unknown[]): void {
    if (errors.some(isStuckConnection)) {
      console.error(
        'Database connection is stuck in a failed transaction, exiting'
      );
      this.exit(1);
    }
  }

  private async runAggregation(): Promise<void> {
    try {
      await aggregator.aggregateHourlyData();
      console.log('Aggregation completed successfully');
    } catch (error) {
      console.error('Failed to run aggregation:', error);
    }
  }

  async runOnce(): Promise<void> {
    await database.connect();

    console.log('Running one-time job fetch and aggregation...');

    await this.runJobFetching();
    await this.runAggregation();

    await database.disconnect();
    console.log('One-time run completed');
  }

  async backfill(startDate: string, endDate: string): Promise<void> {
    const start = new Date(startDate);
    const end = new Date(endDate);

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new Error('Invalid date format. Use YYYY-MM-DD format.');
    }

    if (start >= end) {
      throw new Error('Start date must be before end date');
    }

    await database.connect();

    console.log(
      `Starting backfill from ${start.toISOString()} to ${end.toISOString()}`
    );

    const results = await jobFetcher.backfillJobs(start, end);

    const totals = results.reduce(
      (acc, result) => ({
        totalFetched: acc.totalFetched + result.totalJobsFetched,
        errorJobs: acc.errorJobs + result.errorJobsFound,
        newJobs: acc.newJobs + result.newJobsProcessed,
        detailsFetched: acc.detailsFetched + result.detailsFetched,
        errors: acc.errors + result.errors.length,
      }),
      {
        totalFetched: 0,
        errorJobs: 0,
        newJobs: 0,
        detailsFetched: 0,
        errors: 0,
      }
    );

    console.log('Backfill completed:', totals);

    console.log('Running aggregation for backfilled data...');
    let current = new Date(start);
    while (current < end) {
      const windowEnd = new Date(
        Math.min(
          current.getTime() + config.polling.lookbackHours * 60 * 60 * 1000,
          end.getTime()
        )
      );

      await aggregator.aggregateJobsForTimeWindow(current, windowEnd);
      current = new Date(windowEnd);
    }

    await database.disconnect();
    console.log('Backfill and aggregation completed');
  }
}

export const scheduler = new SchedulerService();
