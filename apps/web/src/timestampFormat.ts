import { type TimestampFormat } from "@t3tools/contracts/settings";
import { msg } from "gt-react";

import { DEFAULT_LOCALE } from "./i18n/locales";
import { getActiveLocale, m, type MessageResolver } from "./i18n/messages";

let activeEnvironmentTimeZone = "UTC";
const validatedTimeZoneCache = new Map<string, string>();

function normalizeTimeZone(timeZone: string | null | undefined): string {
  const candidate = timeZone?.trim();
  if (!candidate) return "UTC";
  const cached = validatedTimeZoneCache.get(candidate);
  if (cached !== undefined) return cached;
  let resolved = "UTC";
  try {
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    if (formatter.resolvedOptions().timeZone) {
      resolved = candidate;
    }
  } catch {}
  validatedTimeZoneCache.set(candidate, resolved);
  return resolved;
}

export function setActiveEnvironmentTimeZone(timeZone: string | null | undefined): void {
  activeEnvironmentTimeZone = normalizeTimeZone(timeZone);
}

export function getActiveEnvironmentTimeZone(): string {
  return activeEnvironmentTimeZone;
}

function getTimestampFormatOptions(
  timestampFormat: TimestampFormat,
  includeSeconds: boolean,
): Intl.DateTimeFormatOptions {
  const baseOptions: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
    ...(includeSeconds ? { second: "2-digit" } : {}),
  };

  if (timestampFormat === "locale") {
    return baseOptions;
  }

  return {
    ...baseOptions,
    hour12: timestampFormat === "12-hour",
  };
}

function activeAppLocale(): string {
  return getActiveLocale() || DEFAULT_LOCALE;
}

const WEEKDAY_INDEXES = [0, 1, 2, 3, 4, 5, 6] as const;
type WeekdayIndex = (typeof WEEKDAY_INDEXES)[number];

type LocaleWithWeekInfo = Intl.Locale & {
  readonly weekInfo?: { readonly firstDay: number };
  getWeekInfo?: () => { readonly firstDay: number };
};

function resolveWeekStartsOn(locale: string): WeekdayIndex | undefined {
  try {
    const resolved: LocaleWithWeekInfo = new Intl.Locale(locale);
    const firstDay = resolved.getWeekInfo?.().firstDay ?? resolved.weekInfo?.firstDay;
    return firstDay === undefined ? undefined : WEEKDAY_INDEXES[firstDay % 7];
  } catch {
    return undefined;
  }
}

export const weekStartsOn = resolveWeekStartsOn(DEFAULT_LOCALE);

const timestampFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getTimestampFormatter(
  timestampFormat: TimestampFormat,
  includeSeconds: boolean,
  timeZone = activeEnvironmentTimeZone,
  locale = activeAppLocale(),
): Intl.DateTimeFormat {
  const resolvedZone = normalizeTimeZone(timeZone);
  const cacheKey = `${timestampFormat}:${includeSeconds ? "seconds" : "minutes"}:${resolvedZone}:${locale}`;
  const cachedFormatter = timestampFormatterCache.get(cacheKey);
  if (cachedFormatter) {
    return cachedFormatter;
  }

  const formatter = new Intl.DateTimeFormat(locale, {
    ...getTimestampFormatOptions(timestampFormat, includeSeconds),
    timeZone: resolvedZone,
  });
  timestampFormatterCache.set(cacheKey, formatter);
  return formatter;
}

function formatTime(date: Date, timestampFormat: TimestampFormat, timeZone?: string): string {
  return getTimestampFormatter(timestampFormat, false, timeZone).format(date);
}

export function resolveHour12(timestampFormat: TimestampFormat): boolean {
  return getTimestampFormatter(timestampFormat, false).resolvedOptions().hour12 ?? false;
}

export function parseTimestampDate(isoDate: string): Date | null {
  const date = new Date(isoDate);
  return Number.isNaN(date.getTime()) ? null : date;
}

const longDateFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getLongDateFormatter(locale: string, timeZone: string): Intl.DateTimeFormat {
  const cacheKey = `${locale}:${timeZone}`;
  let formatter = longDateFormatterCache.get(cacheKey);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone,
    });
    longDateFormatterCache.set(cacheKey, formatter);
  }
  return formatter;
}

function ordinalSuffix(day: number): string {
  const lastTwo = day % 100;
  if (lastTwo >= 11 && lastTwo <= 13) return "th";
  switch (day % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

export function formatChatTimestampTooltip(
  isoDate: string,
  timestampFormat: TimestampFormat,
  resolve: MessageResolver = m,
  timeZone = activeEnvironmentTimeZone,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const resolvedZone = normalizeTimeZone(timeZone);
  const time = formatTime(date, timestampFormat, resolvedZone);
  const locale = activeAppLocale();
  if (locale !== DEFAULT_LOCALE) {
    const longDate = getLongDateFormatter(locale, resolvedZone).format(date);
    return resolve(
      msg("{time}, {date}", { time, date: longDate, $context: "message time, then its date" }),
    );
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: resolvedZone,
    day: "numeric",
    month: "long",
    year: "numeric",
  }).formatToParts(date);
  const day = Number(parts.find((entry) => entry.type === "day")?.value ?? date.getUTCDate());
  const month = parts.find((entry) => entry.type === "month")?.value ?? "";
  const year = parts.find((entry) => entry.type === "year")?.value ?? String(date.getUTCFullYear());
  return `${time}, ${day}${ordinalSuffix(day)} ${month} ${year}`;
}

export function formatFullTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
  timeZone = activeEnvironmentTimeZone,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  return new Intl.DateTimeFormat(activeAppLocale(), {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: normalizeTimeZone(timeZone),
    ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
  }).format(date);
}

export function formatShortTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
  locale?: string,
  timeZone = activeEnvironmentTimeZone,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  return getTimestampFormatter(timestampFormat, false, timeZone, locale).format(date);
}

const dateTimeFormatterCache = new Map<string, Intl.DateTimeFormat>();

export function formatDateTimeTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
  timeZone = activeEnvironmentTimeZone,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const resolvedZone = normalizeTimeZone(timeZone);
  const locale = activeAppLocale();
  const key = `${timestampFormat}:${resolvedZone}:${locale}`;
  let formatter = dateTimeFormatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: resolvedZone,
      ...(timestampFormat === "locale" ? {} : { hour12: timestampFormat === "12-hour" }),
    });
    dateTimeFormatterCache.set(key, formatter);
  }
  return formatter.format(date);
}

/** A wall-clock `H:MM` or `HH:MM` that names no date or zone, such as a daily schedule's time. */
export function formatTimeOfDay(timeOfDay: string, timestampFormat: TimestampFormat): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(timeOfDay);
  if (!match) return timeOfDay;
  // Wall-clock schedules without a calendar date format in UTC so host/env offsets cannot shift HH:MM.
  return getTimestampFormatter(timestampFormat, false, "UTC").format(
    Date.UTC(2000, 0, 1, Number(match[1]), Number(match[2])),
  );
}

const numericDateOptions: Intl.DateTimeFormatOptions = { month: "numeric", day: "numeric" };
const numericDateWithYearOptions: Intl.DateTimeFormatOptions = {
  ...numericDateOptions,
  year: "numeric",
};
const numericDateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const calendarDayFormatterCache = new Map<string, Intl.DateTimeFormat>();

interface CalendarDay {
  year: number;
  /** Days since the epoch, so differences are whole days across DST shifts. */
  index: number;
}

function calendarDay(date: Date, timeZone: string): CalendarDay {
  const resolvedZone = normalizeTimeZone(timeZone);
  let formatter = calendarDayFormatterCache.get(resolvedZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: resolvedZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });
    calendarDayFormatterCache.set(resolvedZone, formatter);
  }
  const parts = formatter.formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((entry) => entry.type === type)?.value);
  const year = part("year");
  return { year, index: Date.UTC(year, part("month") - 1, part("day")) / 86_400_000 };
}

function formatNumericDate(date: Date, sameYear: boolean, timeZone: string): string {
  const resolvedZone = normalizeTimeZone(timeZone);
  const locale = activeAppLocale();
  const key = `${sameYear ? "day" : "full"}:${resolvedZone}:${locale}`;
  let formatter = numericDateFormatterCache.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      ...(sameYear ? numericDateOptions : numericDateWithYearOptions),
      timeZone: resolvedZone,
    });
    numericDateFormatterCache.set(key, formatter);
  }
  return formatter.format(date);
}

export function formatDayAwareTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
  nowMs: number = Date.now(),
  timeZone: string = activeEnvironmentTimeZone,
  resolve: MessageResolver = m,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const resolvedZone = normalizeTimeZone(timeZone);
  const time = formatTime(date, timestampFormat, resolvedZone);

  const today = calendarDay(new Date(nowMs), resolvedZone);
  const messageDay = calendarDay(date, resolvedZone);
  const dayDiff = today.index - messageDay.index;

  if (dayDiff <= 0) return time;
  if (dayDiff === 1) return resolve(msg("yesterday at {time}", { time }));
  return `${formatNumericDate(date, messageDay.year === today.year, resolvedZone)} ${time}`;
}

/** Formats relative to the active cloud development environment's timezone (or explicit `timeZone`). */
export function formatUpcomingTimestamp(
  isoDate: string,
  timestampFormat: TimestampFormat,
  nowMs: number = Date.now(),
  timeZone: string = activeEnvironmentTimeZone,
  resolve: MessageResolver = m,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const resolvedZone = normalizeTimeZone(timeZone);
  const time = formatTime(date, timestampFormat, resolvedZone);

  const today = calendarDay(new Date(nowMs), resolvedZone);
  const targetDay = calendarDay(date, resolvedZone);
  const dayDiff = targetDay.index - today.index;

  if (dayDiff < 0) {
    return formatDayAwareTimestamp(isoDate, timestampFormat, nowMs, resolvedZone, resolve);
  }
  if (dayDiff === 0) return time;
  if (dayDiff === 1) return resolve(msg("tomorrow at {time}", { time }));
  return `${formatNumericDate(date, targetDay.year === today.year, resolvedZone)} ${time}`;
}

/** `label` is the whole phrase ("5m ago"); `value` and `suffix` split it for styled layouts. */
type RelativeTimeParts = { value: string; suffix: string | null; label: string };
export type RelativeTimeState =
  | { status: "missing" }
  | { status: "invalid" }
  | ({ status: "relative" } & RelativeTimeParts);

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function relativeTimeUnitMs(elapsedMs: number): number {
  if (elapsedMs < HOUR_MS) return MINUTE_MS;
  if (elapsedMs < DAY_MS) return HOUR_MS;
  return DAY_MS;
}

/** Elapsed time floored to formatRelativeTime precision; equal labels yield equal values. */
export function relativeTimeElapsedMs(isoDate: string, nowMs: number = Date.now()): number | null {
  const date = parseTimestampDate(isoDate);
  if (!date) return null;
  const elapsedMs = Math.max(0, nowMs - date.getTime());
  const unitMs = relativeTimeUnitMs(elapsedMs);
  return Math.floor(elapsedMs / unitMs) * unitMs;
}

export function msUntilRelativeTimeChange(
  isoDate: string,
  nowMs: number = Date.now(),
): number | null {
  const date = parseTimestampDate(isoDate);
  if (!date) return null;
  const elapsedMs = Math.max(0, nowMs - date.getTime());
  const unitMs = relativeTimeUnitMs(elapsedMs);
  const nextChangeMs = date.getTime() + (Math.floor(elapsedMs / unitMs) + 1) * unitMs;
  // Delays above 2^31-1 fire immediately; cap safely and let callers reschedule.
  return Math.min(nextChangeMs - nowMs, DAY_MS);
}

const secondsLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}s", { count, $context: "seconds, abbreviated" }));
const minutesLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}m", { count, $context: "minutes, abbreviated" }));
const hoursLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}h", { count, $context: "hours, abbreviated" }));
const daysLabel = (count: number, resolve: MessageResolver) =>
  resolve(msg("{count}d", { count, $context: "days, abbreviated" }));

function relativeElapsedLabel(elapsedMs: number, resolve: MessageResolver): string {
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return resolve(msg("just now"));
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return resolve(msg("{count}m ago", { count: minutes }));
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return resolve(msg("{count}h ago", { count: hours }));
  return resolve(msg("{count}d ago", { count: Math.floor(hours / 24) }));
}

export function formatRelativeElapsed(
  elapsedMs: number,
  resolve: MessageResolver = m,
): RelativeTimeParts {
  const label = relativeElapsedLabel(elapsedMs, resolve);
  const seconds = Math.floor(elapsedMs / 1000);
  if (seconds < 60) return { value: label, suffix: null, label };
  const ago = resolve(msg("ago", { $context: "follows an elapsed time such as 5m" }));
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { value: minutesLabel(minutes, resolve), suffix: ago, label };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { value: hoursLabel(hours, resolve), suffix: ago, label };
  const days = Math.floor(hours / 24);
  return { value: daysLabel(days, resolve), suffix: ago, label };
}

export function formatRelativeTime(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
): RelativeTimeParts | null {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? null : formatRelativeElapsed(elapsedMs, resolve);
}

export function formatRelativeTimeLabel(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
) {
  const elapsedMs = relativeTimeElapsedMs(isoDate, nowMs);
  return elapsedMs === null ? "" : relativeElapsedLabel(elapsedMs, resolve);
}

export function formatElapsedDurationLabel(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const diffMs = nowMs - date.getTime();
  if (diffMs <= 0) return resolve(msg("just now"));

  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 5) return resolve(msg("just now"));
  if (seconds < 60) return secondsLabel(seconds, resolve);

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutesLabel(minutes, resolve);

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hoursLabel(hours, resolve);

  const days = Math.floor(hours / 24);
  return daysLabel(days, resolve);
}

/** Pass nowMs to match a parent-driven render tick. */
export function formatExpiresInLabel(
  isoDate: string,
  nowMs: number = Date.now(),
  resolve: MessageResolver = m,
): string {
  const date = parseTimestampDate(isoDate);
  if (!date) return "";
  const diffMs = date.getTime() - nowMs;
  if (diffMs <= 0) return resolve(msg("Expired"));

  const totalSeconds = Math.floor(diffMs / 1000);
  if (totalSeconds < 5) return resolve(msg("Expires in a moment"));
  const expiresIn = (parts: string[]) =>
    resolve(msg("Expires in {duration}", { duration: parts.join(" ") }));
  if (totalSeconds < 60) return expiresIn([secondsLabel(totalSeconds, resolve)]);

  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds === 0
      ? expiresIn([minutesLabel(minutes, resolve)])
      : expiresIn([minutesLabel(minutes, resolve), secondsLabel(seconds, resolve)]);
  }

  if (totalSeconds < 86_400) {
    const hours = Math.floor(totalSeconds / 3600);
    const rem = totalSeconds % 3600;
    const minutes = Math.floor(rem / 60);
    const seconds = rem % 60;
    const parts = [hoursLabel(hours, resolve)];
    if (minutes > 0) parts.push(minutesLabel(minutes, resolve));
    if (seconds > 0) parts.push(secondsLabel(seconds, resolve));
    return expiresIn(parts);
  }

  const days = Math.floor(totalSeconds / 86_400);
  const remAfterDays = totalSeconds % 86_400;
  if (remAfterDays === 0) return expiresIn([daysLabel(days, resolve)]);
  const hours = Math.floor(remAfterDays / 3600);
  const rem = remAfterDays % 3600;
  const minutes = Math.floor(rem / 60);
  const seconds = rem % 60;
  const parts = [daysLabel(days, resolve)];
  if (hours > 0) parts.push(hoursLabel(hours, resolve));
  if (minutes > 0) parts.push(minutesLabel(minutes, resolve));
  if (seconds > 0) parts.push(secondsLabel(seconds, resolve));
  return expiresIn(parts);
}
