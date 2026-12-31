import { expect, it } from "vite-plus/test";
import { serviceUnitBaseDirOf, serviceUnitInstallBinDirOf } from "./serviceProtocol.ts";

it.each([
  {
    name: "systemd",
    unit: (primary: string | undefined, legacy: string | undefined) =>
      [
        "[Service]",
        ...(primary === undefined ? [] : ['Environment=ZXCZ_HOME="' + primary + '"']),
        ...(legacy === undefined ? [] : ['Environment=T3CODE_HOME="' + legacy + '"']),
      ].join("\n"),
  },
  {
    name: "launchd",
    unit: (primary: string | undefined, legacy: string | undefined) =>
      [
        "<dict>",
        ...(primary === undefined ? [] : ["<key>ZXCZ_HOME</key><string>" + primary + "</string>"]),
        ...(legacy === undefined ? [] : ["<key>T3CODE_HOME</key><string>" + legacy + "</string>"]),
        "</dict>",
      ].join("\n"),
  },
])("$name reads nonblank ZXCZ_HOME and falls back to legacy T3CODE_HOME", ({ unit }) => {
  expect(serviceUnitBaseDirOf(unit(undefined, "/example/legacy home"))).toBe(
    "/example/legacy home",
  );
  expect(serviceUnitBaseDirOf(unit(" \t ", "/example/legacy home"))).toBe("/example/legacy home");
  expect(serviceUnitBaseDirOf(unit("/example/new home ", "/example/legacy home"))).toBe(
    "/example/new home ",
  );
  expect(serviceUnitBaseDirOf(unit("  ", " \t "))).toBeUndefined();
  expect(serviceUnitBaseDirOf(unit(undefined, undefined))).toBeUndefined();
});

it("keeps reading a Windows task's explicit base directory", () => {
  expect(
    serviceUnitBaseDirOf('<Arguments>__service-launcher "--base-dir" "C:\\example"</Arguments>'),
  ).toBe("C:\\example");
});

it.each([
  {
    name: "systemd",
    unit: (primary: string | undefined, legacy: string | undefined) =>
      [
        "[Service]",
        ...(primary === undefined ? [] : ['Environment=ZXCZ_INSTALL_BIN_DIR="' + primary + '"']),
        ...(legacy === undefined ? [] : ['Environment=T3CODE_INSTALL_BIN_DIR="' + legacy + '"']),
      ].join("\n"),
  },
  {
    name: "launchd",
    unit: (primary: string | undefined, legacy: string | undefined) =>
      [
        "<dict>",
        ...(primary === undefined
          ? []
          : ["<key>ZXCZ_INSTALL_BIN_DIR</key><string>" + primary + "</string>"]),
        ...(legacy === undefined
          ? []
          : ["<key>T3CODE_INSTALL_BIN_DIR</key><string>" + legacy + "</string>"]),
        "</dict>",
      ].join("\n"),
  },
])(
  "$name reads nonblank ZXCZ_INSTALL_BIN_DIR and ignores legacy T3CODE_INSTALL_BIN_DIR",
  ({ unit }) => {
    expect(serviceUnitInstallBinDirOf(unit(undefined, "/legacy/bin"))).toBeUndefined();
    expect(serviceUnitInstallBinDirOf(unit("  ", "/legacy/bin"))).toBeUndefined();
    expect(serviceUnitInstallBinDirOf(unit("/zxcz/bin", "/legacy/bin"))).toBe("/zxcz/bin");
    expect(serviceUnitInstallBinDirOf(unit("  ", " \t "))).toBeUndefined();
  },
);
