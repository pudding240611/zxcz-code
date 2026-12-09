import { T, useGT } from "gt-react";
import { Link } from "@tanstack/react-router";

import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function MobileAppSettingsRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  return (
    <SettingsRow
      {...setting("mobile-app")}
      description={gt("Open your server’s pairing link in your phone browser.")}
      control={
        <Button size="sm" variant="outline" render={<Link to="/settings/access" />}>
          <T>Pair a device</T>
        </Button>
      }
    />
  );
}
