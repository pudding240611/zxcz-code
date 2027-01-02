import { T } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { isWebUrl } from "../../browser/webUrl";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { Button } from "../ui/button";

export function UsageVerificationActions({
  url,
  showCopy = true,
}: {
  readonly url: string;
  readonly showCopy?: boolean;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  if (!isWebUrl(url)) return null;

  return (
    <div className="flex flex-wrap items-center gap-x-2">
      <Button
        size="sm"
        variant="link"
        onClick={() => void ensureLocalApi().shell.openExternal(url)}
      >
        <T>Verify account</T>
      </Button>
      {showCopy ? (
        <Button size="xs" variant="ghost-muted" onClick={() => copyToClipboard(url)}>
          {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
          <T>Copy link</T>
        </Button>
      ) : null}
    </div>
  );
}
