import { PrismaClient } from '@prisma/client';
import { config } from '../config';

// How long a query waits for another connection's lock before failing.
// Prisma's default is 5 s, which a dashboard query over a large database
// can outlast.
const BUSY_TIMEOUT_SECONDS = 30;

/** The database URL with SQLite's busy timeout (Prisma's socket_timeout). */
export function sqliteUrl(url: string = config.database.url): string {
  if (!url.startsWith('file:') || /[?&]socket_timeout=/.test(url)) {
    return url;
  }
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}socket_timeout=${BUSY_TIMEOUT_SECONDS}`;
}

export function createPrismaClient(): PrismaClient {
  return new PrismaClient({ datasourceUrl: sqliteUrl() });
}

/**
 * Switches the database to write-ahead logging, which is kept in the file.
 * In the default rollback journal a writer cannot commit, or spill a large
 * transaction to disk, while anyone is reading, so a slow dashboard query
 * stalls the tracker; with WAL readers and the writer never wait for each
 * other. Returns the journal mode now in use.
 */
export async function enableWal(prisma: PrismaClient): Promise<string> {
  const rows = await prisma.$queryRawUnsafe<Array<{ journal_mode: string }>>(
    'PRAGMA journal_mode = WAL'
  );
  return rows[0]?.journal_mode ?? 'unknown';
}

/**
 * Whether an error means Prisma's connection is stuck. When a transaction
 * times out waiting for a lock part way through, Prisma 5 leaves it open:
 * the connection keeps the write lock, locking every other reader and
 * writer out, and each later query on it fails with SQLite error 1. Only a
 * new process clears that.
 */
export function isStuckConnection(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /Operations timed out after|Error code 1: SQL error or missing database/.test(
    text
  );
}
