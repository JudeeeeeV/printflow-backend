import { BadRequestException } from '@nestjs/common';
import { isISO8601 } from 'class-validator';
import { DEFAULT_SHOP_TIMEZONE } from '../shops/shop-availability';

export interface AnalyticsDateQuery {
  dateFrom?: unknown;
  dateTo?: unknown;
  startDate?: unknown;
  endDate?: unknown;
}

const DAY_MS = 86_400_000;
const calendarDate = /^\d{4}-\d{2}-\d{2}$/;
// PrintFlow reports contemporary shop dates in Manila standard time.
const MANILA_OFFSET = '+08:00';

const formatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: DEFAULT_SHOP_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function manilaDay(timestamp: string): string {
  const parts = formatter.formatToParts(new Date(timestamp));
  return ['year', 'month', 'day']
    .map((key) =>
      parts
        .find((part) => part.type === key)
        ?.value.padStart(key === 'year' ? 4 : 2, '0'),
    )
    .join('-');
}

function readDay(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !calendarDate.test(value) ||
    !isISO8601(value, { strict: true }) ||
    value.startsWith('0000')
  ) {
    throw new BadRequestException(
      'Enter valid start and end dates in YYYY-MM-DD format.',
    );
  }
  return value;
}

function readLegacyDate(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    !isISO8601(value, { strict: true, strictSeparator: true }) ||
    !Number.isFinite(Date.parse(value)) ||
    (!calendarDate.test(value) && !/(?:Z|[+-]\d{2}:?\d{2})$/.test(value))
  ) {
    throw new BadRequestException('Enter valid ISO 8601 date bounds.');
  }
  return value;
}

export function resolveAnalyticsRange({
  dateFrom,
  dateTo,
  startDate,
  endDate,
}: AnalyticsDateQuery) {
  if (dateFrom !== undefined || dateTo !== undefined) {
    if (startDate !== undefined || endDate !== undefined) {
      throw new BadRequestException('Use one reporting date format at a time.');
    }
    const from = readDay(dateFrom);
    const to = readDay(dateTo);
    if (from > to)
      throw new BadRequestException(
        'End date must be on or after the start date.',
      );
    return {
      start: new Date(from + 'T00:00:00' + MANILA_OFFSET).toISOString(),
      endBefore: new Date(
        Date.parse(to + 'T00:00:00' + MANILA_OFFSET) + DAY_MS,
      ).toISOString(),
    };
  }

  const start = readLegacyDate(startDate);
  const end = readLegacyDate(endDate);
  if (start && end && Date.parse(start) > Date.parse(end)) {
    throw new BadRequestException(
      'End date must be on or after the start date.',
    );
  }
  return { start, end };
}
