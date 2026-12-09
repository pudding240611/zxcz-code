import type { ComponentProps } from "react";
import logoUrl from "../../../../.github/readme/zxcz-code.svg?url";

export function ZxczCodeMark(props: ComponentProps<"img">) {
  return <img alt="" {...props} src={logoUrl} />;
}
