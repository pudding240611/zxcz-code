import { Image } from "expo-image";

import { BRAND_MARK_SOURCE } from "./brandAssets";

export function ZxczCodeMark({ height }: { readonly height: number }) {
  return <Image source={BRAND_MARK_SOURCE} style={{ width: height, height }} />;
}
