/**
 * Cron expression for running every `minutes` minutes. Only intervals that
 * divide an hour or a day evenly are accepted, so runs stay evenly spaced.
 */
export function pollCronExpression(minutes: number): string {
  if (minutes > 0 && minutes < 60 && 60 % minutes === 0) {
    return `*/${minutes} * * * *`;
  }
  const hours = minutes / 60;
  if (Number.isInteger(hours) && hours > 0 && 24 % hours === 0) {
    return `0 */${hours} * * *`;
  }
  throw new Error(
    `POLL_INTERVAL_MINUTES must divide 60, or be a whole number of hours dividing 24 (got ${minutes})`
  );
}
