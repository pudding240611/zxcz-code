let activeEnvironmentTimeZone = "UTC";
let activeEnvironmentLocale = "en";

function normalizeTimeZone(timeZone: string | null | undefined): string {
  const candidate = timeZone?.trim();
  if (!candidate) return "UTC";
  try {
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: candidate });
    return formatter.resolvedOptions().timeZone ? candidate : "UTC";
  } catch {
    return "UTC";
  }
}

export function setMobileEnvironmentTimeZone(timeZone: string | null | undefined): void {
  activeEnvironmentTimeZone = normalizeTimeZone(timeZone);
}

export function getMobileEnvironmentTimeZone(): string {
  return activeEnvironmentTimeZone;
}

export function setMobileEnvironmentLocale(locale: string | null | undefined): void {
  activeEnvironmentLocale = locale?.trim() || "en";
}

function buildFormatters(timeZone: string, locale: string) {
  return {
    timeZone,
    locale,
    time: new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone }),
    date: new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", timeZone }),
    dateWithYear: new Intl.DateTimeFormat(locale, {
      month: "numeric",
      day: "numeric",
      year: "numeric",
      timeZone,
    }),
    year: new Intl.DateTimeFormat(locale, { year: "numeric", timeZone }),
  };
}

let formatters: ReturnType<typeof buildFormatters> | null = null;
function currentFormatters() {
  if (
    !formatters ||
    formatters.timeZone !== activeEnvironmentTimeZone ||
    formatters.locale !== activeEnvironmentLocale
  ) {
    formatters = buildFormatters(activeEnvironmentTimeZone, activeEnvironmentLocale);
  }
  return formatters;
}

/** Time only for today's messages; older ones lead with the day and month. */
export function formatMessageTimestamp(
  input: string,
  nowMs: number = Date.now(),
  timeFormatter?: Intl.DateTimeFormat,
): string {
  const timestamp = Date.parse(input);
  if (Number.isNaN(timestamp)) return "";
  const f = currentFormatters();
  const time = (timeFormatter ?? f.time).format(timestamp);
  const dateWithYear = f.dateWithYear.format(timestamp);
  if (dateWithYear === f.dateWithYear.format(nowMs)) return time;
  const sameYear = f.year.format(timestamp) === f.year.format(nowMs);
  return `${sameYear ? f.date.format(timestamp) : dateWithYear} ${time}`;
}

/** `is24Hour` overrides the locale's hour cycle with the system clock preference when known. */
export function createMessageTimeFormatter(is24Hour: boolean | undefined, locale?: string) {
  let cached: { timeZone: string; locale: string; formatter: Intl.DateTimeFormat } | null = null;
  return (input: string, nowMs?: number): string => {
    const { timeZone, locale: envLocale } = currentFormatters();
    const resolvedLocale = locale ?? envLocale;
    if (cached?.timeZone !== timeZone || cached.locale !== resolvedLocale) {
      cached = {
        timeZone,
        locale: resolvedLocale,
        formatter: new Intl.DateTimeFormat(resolvedLocale, {
          hour: "numeric",
          minute: "2-digit",
          timeZone,
          ...(is24Hour === undefined ? {} : { hourCycle: is24Hour ? "h23" : "h12" }),
        }),
      };
    }
    return formatMessageTimestamp(input, nowMs, cached.formatter);
  };
}
