import {
  CHATGPT_USAGE_URL,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  filterLimitPresentations,
  hasUsageLimitSources,
  nextQuotaSourceRefill,
  quotaSourceOptions,
  quotaSourceSummary,
  type LimitAccount,
  type LimitPool,
  type LimitPoolMember,
  type LimitPoolWindow,
  paceRemainingPercent,
  remainingPercent,
  type ResetCreditChoice,
} from "@t3tools/shared/usageLimits";
import { T, Var, useGT, useLocale, useMessages } from "gt-react";
import type { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { AlertTriangleIcon, ExternalLinkIcon, TicketIcon } from "lucide-react";
import {
  createContext,
  Fragment,
  type ReactNode,
  type RefObject,
  use,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { ensureLocalApi } from "../../localApi";
import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatFullTimestamp, formatUpcomingTimestamp } from "../../timestampFormat";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { OpenAI } from "../Icons";
import { Alert, AlertTitle } from "../ui/alert";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { LocalUsageEstimate } from "./LocalUsageEstimate";
import { ProviderReportedCheck } from "./ProviderReportedCheck";
import { UsageVerificationActions } from "./UsageVerificationActions";
import {
  LimitWindows,
  PaceIcon,
  ResetCreditDialog,
  ResetCredits,
  usePaceMark,
  useResetCredit,
} from "./UsageLimits";
import {
  collectExternalUsageLinks,
  collectLimitNoticeRows,
  collectLocalUsageEstimates,
  cursorUsageWindowDetails,
  formatDuration,
  formatQuotaBalancePair,
  formatResetsIn,
  isUnlimitedHttpBalanceWindow,
  latestAntigravityQuotaCheck,
  linkedQuotaSourceLabels,
  linkedQuotaSourceTitle,
  limitsNotice,
  providerReportedQuotaTitle,
  quotaLinkIssueLabel,
  quotaWindowLabel,
  resetCreditChoices,
} from "@t3tools/shared/usageLimitsCopy";

function accountInitials(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  return `${local[0] ?? ""}${domain[0] ?? ""}`.toUpperCase() || "?";
}

function accountHue(email: string): number {
  let hash = 0;
  for (let index = 0; index < email.length; index += 1) {
    hash = (hash * 31 + email.charCodeAt(index)) | 0;
  }
  return Math.abs(hash) % 360;
}

function AccountChip({ email }: { readonly email: string }) {
  const hue = accountHue(email);
  const gt = useGT();
  return (
    <span
      role="img"
      aria-label={gt("Account {initials}", { initials: accountInitials(email) })}
      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full text-3xs leading-none font-semibold"
      style={{ backgroundColor: `oklch(0.85 0.08 ${hue})`, color: `oklch(0.35 0.1 ${hue})` }}
    >
      {accountInitials(email)}
    </span>
  );
}

function AccountAvatar({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.email) {
    return <AccountChip email={account.email} />;
  }
  return (
    <ProviderInstanceIcon
      driverKind={account.driver}
      displayName={
        account.displayName ?? providerClients.get(account.driver)?.label ?? String(account.driver)
      }
      accentColor={account.accentColor}
      showBadge={Boolean(account.displayName)}
      indicatorBackground="var(--popover)"
      className={cn("size-5", className)}
      iconClassName="size-4 text-foreground/80"
    />
  );
}

function AccountName({
  account,
  className,
}: {
  readonly account: LimitAccount;
  readonly className?: string;
}) {
  if (account.displayName) return <span className={className}>{account.displayName}</span>;
  if (account.email) {
    return (
      <span className={cn("inline-flex min-w-0 items-center", className)}>
        <AccountChip email={account.email} />
      </span>
    );
  }
  return (
    <span className={className}>
      {providerClients.get(account.driver)?.label ?? String(account.driver)}
    </span>
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 text-foreground tabular-nums">{children}</span>
    </div>
  );
}

function SegmentPopover({
  account,
  window,
  reset,
  now,
  redeem,
  onRedeem,
}: {
  readonly account: LimitAccount;
  readonly window: LimitPoolMember["window"];
  readonly reset: LimitPoolWindow["resets"][number] | undefined;
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
  readonly onRedeem: (choice: ResetCreditChoice) => void;
}) {
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m, "in");
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const choices =
    redeem && account.redeem && account.limits.resetCredits?.availableCount
      ? resetCreditChoices(account.limits.resetCredits, account.redeem.input, now, true, m)
      : [];
  return (
    <div className="flex w-72 max-w-[calc(100vw-3rem)] flex-col gap-2.5 text-xs">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          <AccountAvatar account={account} />
          <span className="truncate">
            {account.displayName ?? providerClients.get(account.driver)?.label ?? account.driver}
          </span>
        </span>
        {account.email ? (
          <RedactedSensitiveText
            value={account.email}
            ariaLabel={gt("Toggle account email visibility")}
            revealTooltip={gt("Click to reveal email")}
            hideTooltip={gt("Click to hide email")}
            className="w-fit"
          />
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        {account.plan ? (
          <Row label={gt("Plan", { $context: "subscription plan" })}>{account.plan}</Row>
        ) : null}
        {where ? (
          <Row
            label={
              account.environments.length > 0
                ? gt("Signed in")
                : gt("Via", { $context: "signed in through a source" })
            }
          >
            {where}
          </Row>
        ) : null}
      </div>
      <div className="flex flex-col gap-1 border-t border-border/60 pt-2.5">
        <Row label={gt("Left", { $context: "remaining usage" })}>{remaining}%</Row>
        {account.driver === "antigravity" ? (
          <ProviderReportedCheck checkedAt={account.limits.checkedAt} />
        ) : null}
        {window.resetsAt ? (
          <Row label={gt("Resets", { $context: "when the usage window resets" })}>
            {formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m)}
            {resetsIn ? ` · ${resetsIn}` : ""}
          </Row>
        ) : null}
        {timeLeft !== null ? (
          <Row label={gt("Even pace")}>{gt("{timeLeft}% left by now", { timeLeft })}</Row>
        ) : null}
        {reset && reset.restoresPercent > 0 ? (
          <Row label={gt("Restores", { $context: "a reset credit restores part of the pool" })}>
            {gt("+{percent}% of pool", { percent: reset.restoresPercent })}
          </Row>
        ) : null}
      </div>
      {choices.length > 0 && redeem ? (
        <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5 text-muted-foreground">
          {choices.map((choice) => (
            <span key={choice.key} className="flex items-center gap-3">
              <span className="tabular-nums">{choice.summary}</span>
              {choice.availableCount > 0 ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={redeem.busy || !redeem.canManageProviders}
                  className="ms-auto"
                  onClick={() => onRedeem(choice)}
                >
                  {redeem.busy ? gt("Using…") : choice.actionLabel}
                </Button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Every segment on the page shares one popover, so hovering or clicking another
 * segment moves it instead of opening a second one. The payload is the segment
 * it currently describes.
 */
type SegmentPayload = Omit<Parameters<typeof SegmentPopover>[0], "now" | "onRedeem">;
const SegmentPopoverContext = createContext<ReturnType<
  typeof PopoverCreateHandle<SegmentPayload>
> | null>(null);

function ActiveSegmentPopover({
  handle,
  actions,
  payload,
  pools,
  now,
}: {
  readonly handle: ReturnType<typeof PopoverCreateHandle<SegmentPayload>>;
  readonly actions: RefObject<PopoverPrimitive.Root.Actions | null>;
  readonly payload: SegmentPayload;
  readonly pools: readonly LimitPool[];
  readonly now: number;
}) {
  const available = pools.some((pool) =>
    displayLimitWindows(pool).some((window) =>
      window.members.some(
        (member) =>
          member.account.key === payload.account.key &&
          member.window.id === payload.window.id &&
          member.window.kind === payload.window.kind &&
          Boolean(member.account.redeem) === Boolean(payload.redeem),
      ),
    ),
  );
  // The trigger is gone, so the popup has nothing to anchor to: an exit transition would
  // slide it to the viewport origin. Unmount it outright, which also clears Base UI's
  // active-trigger bookkeeping so the segment can open again when it comes back.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover handle and unmounts the Base UI popup before paint when its trigger is gone
  useLayoutEffect(() => {
    if (available) return;
    handle.close();
    actions.current?.unmount();
  }, [available, handle, actions]);
  return (
    <PopoverPopup side="top" sideOffset={6}>
      <SegmentPopover
        {...payload}
        now={now}
        onRedeem={(choice) => {
          handle.close();
          payload.redeem?.confirm(choice);
        }}
      />
    </PopoverPopup>
  );
}

function quotaLevelClasses(remaining: number): {
  readonly text: string;
  readonly fill: string;
} {
  if (remaining <= 15) {
    return { text: "text-error", fill: "bg-error" };
  }
  if (remaining <= 35) {
    return { text: "text-warning", fill: "bg-warning" };
  }
  return { text: "text-success", fill: "bg-success" };
}

function AccountWindowRow({
  account,
  window,
  reset,
  redeem,
  now,
  label,
  description,
}: SegmentPayload & {
  readonly now: number;
  readonly label: string;
  readonly description?: string | undefined;
}) {
  const popover = use(SegmentPopoverContext) ?? undefined;
  const payload: SegmentPayload = { account, window, reset, redeem };
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const [barRef, paceMark] = usePaceMark(timeLeft);
  const m = useMessages();
  const resetsIn = formatResetsIn(window, now, m);
  const refillIn = formatResetsIn(window, now, m, "refill");
  const credits = account.limits.resetCredits?.availableCount ?? 0;
  const gt = useGT();
  const level = quotaLevelClasses(remaining);
  const rowLabel = [
    gt("{name}: {remaining}% left", {
      name: `${account.displayName ?? account.email ?? account.driver} ${label}`,
      remaining,
    }),
    resetsIn,
    timeLeft === null ? null : gt("{timeLeft}% of the window left", { timeLeft }),
    credits
      ? gt(
          "{count, plural, one {{count} reset credit banked} other {{count} reset credits banked}}",
          { count: credits },
        )
      : null,
  ]
    .filter(Boolean)
    .join(", ");

  return (
    <PopoverTrigger
      handle={popover}
      payload={payload}
      openOnHover
      render={
        <button
          type="button"
          aria-label={rowLabel}
          className="group flex w-full cursor-pointer flex-col gap-1.5 rounded-lg p-1.5 -m-1.5 text-start outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[popup-open]:bg-muted/60"
        />
      }
    >
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground/90">{label}</span>
        <span className={cn("shrink-0 font-semibold tabular-nums", level.text)}>
          {gt("{remaining}% left", { remaining })}
        </span>
      </div>
      <div
        ref={barRef}
        aria-hidden
        className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div
          className={cn("h-full rounded-full transition-[width]", level.fill)}
          style={{ width: `${remaining}%` }}
        />
        {paceMark ? (
          <span
            className="absolute inset-y-0 w-0.5 -translate-x-1/2 rounded-full bg-foreground/85"
            style={paceMark.tick}
          />
        ) : null}
      </div>
      {refillIn || description ? (
        <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
          <span className="min-w-0 truncate">{description ?? ""}</span>
          {refillIn ? <span className="shrink-0">{refillIn}</span> : null}
        </div>
      ) : null}
    </PopoverTrigger>
  );
}

function AccountLimitCardBody({
  account,
  pool,
  windows,
  now,
  redeem,
}: {
  readonly account: LimitAccount;
  readonly pool: LimitPool;
  readonly windows: readonly LimitPoolWindow[];
  readonly now: number;
  readonly redeem: ReturnType<typeof useResetCredit> | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const driverLabel = providerClients.get(account.driver)?.label ?? String(account.driver);
  const title = account.displayName ?? account.email ?? driverLabel;
  const where =
    account.environments.length > 0
      ? account.environments.map((environment) => environment.label).join(", ")
      : account.sourceLabel;
  const credits = account.limits.resetCredits?.availableCount ?? 0;

  return (
    <article className="flex min-w-0 flex-col gap-3 rounded-xl border border-border/60 bg-card/50 p-3.5 transition-colors hover:border-border">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <AccountAvatar account={account} />
          <div className="min-w-0">
            <h3 className="truncate text-sm font-medium text-foreground">{title}</h3>
            {where && where !== title ? (
              <p className="truncate text-2xs text-muted-foreground">{where}</p>
            ) : null}
          </div>
        </div>
        {account.plan || credits > 0 ? (
          <div className="flex shrink-0 items-center gap-1">
            {account.plan ? <Badge variant="secondary">{account.plan}</Badge> : null}
            {credits > 0 ? (
              <Badge variant="outline">
                <TicketIcon aria-hidden />
                {credits}
              </Badge>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex flex-col gap-3">
        {windows.map((poolWindow) => {
          const column = poolWindow.columns.find((entry) => entry.account.key === account.key);
          const reset = poolWindow.resets.find((entry) => entry.member.account.key === account.key);
          const details =
            pool.driver === "cursor" ? cursorUsageWindowDetails(poolWindow.id, pool, m) : undefined;
          const windowLabel = details?.label ?? quotaWindowLabel(pool.driver, poolWindow, m);

          if (column?.window) {
            return (
              <AccountWindowRow
                key={`${poolWindow.kind}:${poolWindow.id}`}
                account={account}
                window={column.window}
                reset={reset}
                redeem={redeem}
                now={now}
                label={windowLabel}
                description={details?.description}
              />
            );
          }

          if (poolWindow.kind === "monthly" && account.limits.zeroSpendCap) {
            return (
              <div
                key={`${poolWindow.kind}:${poolWindow.id}`}
                className="flex items-center justify-between gap-2 rounded-md border border-dashed border-border px-2 py-1 text-xs text-muted-foreground"
              >
                <span className="truncate">{windowLabel}</span>
                <span className="shrink-0">{gt("$0 cap")}</span>
              </div>
            );
          }

          return null;
        })}
      </div>

      {redeem && (redeem.busy || redeem.status) ? (
        <span role="status" className="text-xs text-muted-foreground">
          <AccountName account={account} className="font-medium text-foreground" />{" "}
          {redeem.busy ? gt("Using reset credit…") : redeem.status}
        </span>
      ) : null}
    </article>
  );
}

function RedeemableAccountLimitCard({
  redeemAt,
  ...props
}: Omit<Parameters<typeof AccountLimitCardBody>[0], "redeem"> & {
  readonly redeemAt: NonNullable<LimitAccount["redeem"]>;
}) {
  const redeem = useResetCredit(redeemAt.environmentId);
  return (
    <>
      <AccountLimitCardBody {...props} redeem={redeem} />
      <ResetCreditDialog
        open={redeem.confirming}
        onOpenChange={redeem.setConfirming}
        choice={redeem.choice}
        onConfirm={() => void redeem.redeem()}
        disabled={!redeem.canManageProviders}
      />
    </>
  );
}

function AccountLimitCard(props: Omit<Parameters<typeof AccountLimitCardBody>[0], "redeem">) {
  return props.account.redeem ? (
    <RedeemableAccountLimitCard {...props} redeemAt={props.account.redeem} />
  ) : (
    <AccountLimitCardBody {...props} redeem={null} />
  );
}

function PoolSection({
  pool,
  now,
  linkedSources,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly linkedSources: readonly string[];
}) {
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const windows = displayLimitWindows(pool);
  const m = useMessages();
  const latestCheck = latestAntigravityQuotaCheck(pool);
  const native = pool.accounts.filter(({ environments }) => environments.length > 0);
  const showReported =
    (pool.driver === "antigravity" || pool.driver === "codex") && native.length > 0;
  const reportedTitle = showReported ? providerReportedQuotaTitle(label, m) : null;
  const entirelyNative = native.length === pool.accounts.length && linkedSources.length === 0;
  const visibleAccounts = pool.accounts.filter((account) =>
    windows.some(
      (window) =>
        window.columns.some(
          (column) => column.account.key === account.key && column.window !== undefined,
        ) ||
        (window.kind === "monthly" && account.limits.zeroSpendCap),
    ),
  );
  const cardAccounts = visibleAccounts.length > 0 ? visibleAccounts : pool.accounts;
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex flex-col gap-1">
          <h2 className="flex items-center gap-2 text-sm font-medium text-foreground">
            <ProviderInstanceIcon
              driverKind={pool.driver}
              displayName={label}
              indicatorBackground="var(--background)"
              className="size-5"
              iconClassName="size-4 text-foreground/80"
            />
            {entirelyNative ? (reportedTitle ?? label) : label}
          </h2>
          {latestCheck ? (
            <ProviderReportedCheck checkedAt={latestCheck} multiple={pool.accounts.length > 1} />
          ) : null}
          {!entirelyNative && (reportedTitle || linkedSources.length > 0) ? (
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
              {reportedTitle ? <span>{reportedTitle}</span> : null}
              {linkedSources.map((source) => (
                <span key={source}>{linkedQuotaSourceTitle(source, m)}</span>
              ))}
            </div>
          ) : null}
        </div>
        {pool.accounts.length > 1 && windows.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            {windows.map((window) => {
              const nextRefill = window.resets.find(
                (reset) => reset.at > now && reset.restoresPercent > 0,
              );
              const details =
                pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, m) : undefined;
              const windowLabel = details?.label ?? quotaWindowLabel(pool.driver, window, m);
              return (
                <div
                  key={`${window.kind}:${window.id}`}
                  className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1 text-xs tabular-nums"
                >
                  <span className="text-muted-foreground">{windowLabel}</span>
                  <span className="font-semibold text-foreground">{window.remainingPercent}%</span>
                  <span className="inline-flex items-center gap-1 text-muted-foreground">
                    <T context="remaining usage percentage">left</T>
                    {window.pace ? <PaceIcon pace={window.pace} /> : null}
                  </span>
                  {nextRefill ? (
                    <span className="text-muted-foreground">
                      <T context="usage limit refill">
                        <span className="font-medium text-foreground">
                          ↻ +<Var>{nextRefill.restoresPercent}</Var>%
                        </span>{" "}
                        in <Var>{formatDuration(nextRefill.at - now, m)}</Var>
                      </T>
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-[repeat(auto-fill,minmax(16.5rem,1fr))] gap-3">
        {cardAccounts.map((account) => (
          <AccountLimitCard
            key={account.key}
            account={account}
            pool={pool}
            windows={windows}
            now={now}
          />
        ))}
      </div>
    </section>
  );
}

function QuotaSourceDetails({
  option,
  pools,
  now,
}: {
  readonly option: ReturnType<typeof quotaSourceOptions>[number];
  readonly pools: readonly LimitPool[];
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const format = usePrimarySettings((settings) => settings.timestampFormat);
  const { source, environmentId, label } = option;
  const summary = quotaSourceSummary(source);
  const nextRefill = summary.incomplete ? undefined : nextQuotaSourceRefill(pools, now);
  return (
    <section className="space-y-3 rounded-xl border p-4">
      <h2 className="text-sm font-medium">{label}</h2>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {!source.paused && !source.pending ? (
          <span>
            {gt("Last checked {time}", { time: formatFullTimestamp(source.checkedAt, format) })}
          </span>
        ) : null}
        <span>
          {summary.routableAccountCount === undefined
            ? gt("Routable account count unknown")
            : gt(
                "{count, plural, one {{count} routable account} other {{count} routable accounts}}",
                { count: summary.routableAccountCount },
              )}
        </span>
        {nextRefill !== undefined ? (
          <span>
            {gt("Next eligible refill in {time}", { time: formatDuration(nextRefill - now, m) })}
          </span>
        ) : null}
      </div>
      {source.paused || source.pending ? (
        <p className="text-xs text-muted-foreground">
          {quotaLinkIssueLabel(source.paused ? "paused" : "unavailable", m)}
        </p>
      ) : summary.incomplete ? (
        <p className="text-xs text-muted-foreground">
          <T>
            Quota coverage is incomplete. Some seats are disabled, excluded, or could not be
            checked.
          </T>
        </p>
      ) : null}
      {summary.accounts.length > 0 ? (
        <details className="space-y-3 text-sm">
          <summary className="cursor-pointer font-medium">
            <T>Account readings</T>
          </summary>
          {summary.accounts.map(({ account, name, limits, stale }) => {
            const notice = limitsNotice(limits, m);
            const creditId = account.usageLimits.resetCredits?.nextCreditId;
            return (
              <div
                key={JSON.stringify([account.driver, account.id])}
                className="space-y-2 border-t pt-3"
              >
                <div className="flex flex-wrap items-baseline gap-x-2 text-xs">
                  <span className="font-medium">
                    {account.email ? (
                      <RedactedSensitiveText
                        value={name}
                        ariaLabel={gt("Account email")}
                        revealTooltip={gt("Reveal account email")}
                        hideTooltip={gt("Hide account email")}
                      />
                    ) : (
                      name
                    )}
                  </span>
                  {account.plan ? (
                    <span className="text-muted-foreground">{account.plan}</span>
                  ) : null}
                </div>
                {stale ? (
                  <p className="text-xs text-muted-foreground">
                    {gt("Last known reading · {age} ago", {
                      age: formatDuration(now - Date.parse(limits.checkedAt), m),
                    })}
                  </p>
                ) : null}
                {notice ? (
                  <p className="text-xs text-muted-foreground">{notice}</p>
                ) : (
                  <LimitWindows
                    driver={account.driver}
                    windows={limits.windows}
                    now={now}
                    compact
                  />
                )}
                {!stale && creditId && limits.resetCredits ? (
                  <ResetCredits
                    environmentId={environmentId}
                    input={{ sourceId: source.id, accountId: account.id, creditId }}
                    credits={limits.resetCredits}
                    now={now}
                  />
                ) : null}
              </div>
            );
          })}
        </details>
      ) : null}
    </section>
  );
}

export function UsageLimitsPooled({
  presentations,
  now,
}: {
  readonly presentations: Parameters<typeof collectLimitAccounts>[0];
  readonly now: number;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [segmentPopover] = useState(() => PopoverCreateHandle<SegmentPayload>());
  const [filter, setFilter] = useState("all");
  const segmentPopoverActions = useRef<PopoverPrimitive.Root.Actions | null>(null);
  const options = quotaSourceOptions(presentations);
  const option = options.find(({ key }) => key === filter);
  const active = option?.key ?? (filter === "native" ? "native" : "all");
  const filtered = filterLimitPresentations(presentations, active);
  const pools = collectLimitPools(collectLimitAccounts(filtered), now);
  const quotaSources = collectHttpQuotaSources(filtered);
  const notices = collectLimitNoticeRows(filtered, m);
  const externalLinks = collectExternalUsageLinks(filtered, m);
  const estimates = collectLocalUsageEstimates(filtered);
  return (
    <div className="flex flex-col gap-8">
      {active === "native" || hasUsageLimitSources(presentations) ? (
        <div>
          <Select value={active} onValueChange={(value) => setFilter(value ?? "all")}>
            <SelectTrigger size="sm" aria-label={gt("Quota source filter")}>
              <SelectValue>
                {option?.label ??
                  (active === "native" ? gt("Native providers") : gt("All sources"))}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="all">
                <T>All sources</T>
              </SelectItem>
              <SelectItem value="native">
                <T>Native providers</T>
              </SelectItem>
              {options.map(({ key, label }) => (
                <SelectItem key={key} value={key}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
      {option ? <QuotaSourceDetails option={option} pools={pools} now={now} /> : null}
      {!option &&
      pools.length === 0 &&
      notices.length === 0 &&
      externalLinks.length === 0 &&
      quotaSources.length === 0 &&
      estimates.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      {estimates.map(({ key, estimate, environmentLabel, instanceLabel }) => (
        <section key={key} className="space-y-2 rounded-xl border border-dashed p-4">
          <LocalUsageEstimate estimate={estimate} />
          <p className="text-xs text-muted-foreground">
            {instanceLabel.toLowerCase() === "antigravity"
              ? environmentLabel
              : `${instanceLabel} · ${environmentLabel}`}
          </p>
        </section>
      ))}
      <SegmentPopoverContext value={segmentPopover}>
        {pools.map((pool) => (
          <Fragment key={pool.driver}>
            <PoolSection
              pool={pool}
              now={now}
              linkedSources={
                active === "all" ? linkedQuotaSourceLabels(presentations, options, pool.driver) : []
              }
            />
          </Fragment>
        ))}
      </SegmentPopoverContext>
      <Popover handle={segmentPopover} actionsRef={segmentPopoverActions}>
        {({ payload }) =>
          payload ? (
            <ActiveSegmentPopover
              handle={segmentPopover}
              actions={segmentPopoverActions}
              payload={payload}
              pools={pools}
              now={now}
            />
          ) : null
        }
      </Popover>
      {quotaSources.map((source) => (
        <section key={source.key} className="space-y-3 rounded-xl border p-4">
          <h2 className="text-sm font-medium">{source.label}</h2>
          {source.quotaAccounts?.map((account) => {
            const balance = formatQuotaBalancePair(account, locale);
            return (
              <div key={account.id} className="space-y-1">
                <div className="flex items-baseline justify-between gap-3">
                  <h3 className="text-sm font-medium">{account.label}</h3>
                  {balance !== null ? (
                    <span className="text-sm font-medium tabular-nums text-foreground">
                      {balance}
                    </span>
                  ) : null}
                </div>
                {account.windows.map((window) => {
                  const reset = formatResetsIn(window, now, m);
                  const unlimited = isUnlimitedHttpBalanceWindow(account, window);
                  return (
                    <div
                      key={window.id}
                      className="flex justify-between gap-3 text-sm text-muted-foreground"
                    >
                      <span>{window.label}</span>
                      <span>
                        {unlimited
                          ? gt("Unlimited")
                          : gt("{remaining}% left", { remaining: remainingPercent(window) })}
                        {reset ? ` · ${reset}` : ""}
                      </span>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </section>
      ))}
      {externalLinks.map((link) => (
        <section
          key={link.url}
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            {link.url === CHATGPT_USAGE_URL ? (
              <OpenAI className="size-5 shrink-0" aria-hidden="true" />
            ) : null}
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-medium">{link.label}</h2>
              <p className="text-xs break-words text-muted-foreground">
                {link.accounts.join(", ")}
              </p>
              {link.url === CHATGPT_USAGE_URL ? (
                <p className="text-xs text-muted-foreground">
                  <T>View usage in ChatGPT with your connected account.</T>
                </p>
              ) : link.message ? (
                <p className="max-w-xl text-xs text-muted-foreground">{link.message}</p>
              ) : null}
            </div>
          </div>
          <Button
            variant="ghost-muted"
            size="xs"
            onClick={() => void ensureLocalApi().shell.openExternal(link.url)}
          >
            {gt("Manage usage")}
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
          </Button>
        </section>
      ))}
      <LimitNotices notices={notices} />
    </div>
  );
}

function LimitNotices({
  notices,
}: {
  readonly notices: ReturnType<typeof collectLimitNoticeRows>;
}) {
  if (notices.length === 0) return null;
  return (
    <Alert variant="warning" controlAlignment="first-line">
      <AlertTriangleIcon />
      {notices.map(({ key, message, actionUrl }) => (
        <AlertTitle key={key} className="break-words">
          {message}
          {actionUrl ? <UsageVerificationActions url={actionUrl} /> : null}
        </AlertTitle>
      ))}
    </Alert>
  );
}
