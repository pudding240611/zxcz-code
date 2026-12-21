import { Message, MessageType, RequestNameReply } from "dbus-next";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  LEGACY_NIRI_CAPTURE_INTERFACE,
  LEGACY_NIRI_CAPTURE_PATH,
  NIRI_CAPTURE_INTERFACE,
  NIRI_CAPTURE_PATH,
} from "./linuxCaptureSession.ts";
import { startNiriCaptureShortcut } from "./NiriCaptureShortcut.ts";

describe("startNiriCaptureShortcut", () => {
  it("accepts both de.zxcz.code.SnapShot and legacy com.t3tools.SnapShot D-Bus calls", async () => {
    let handler: ((message: Message) => boolean) | undefined;
    const sent: Message[] = [];
    const disconnect = vi.fn();
    const bus = {
      on: vi.fn(),
      addMethodHandler: (fn: (message: Message) => boolean) => {
        handler = fn;
      },
      send: (message: Message) => {
        sent.push(message);
      },
      requestName: vi.fn(async () => RequestNameReply.PRIMARY_OWNER),
      disconnect,
    };
    const onCapture = vi.fn();
    const onFailure = vi.fn();

    const close = await startNiriCaptureShortcut(
      "de.zxcz.code",
      onCapture,
      onFailure,
      bus as unknown as Parameters<typeof startNiriCaptureShortcut>[3],
    );

    expect(bus.requestName).toHaveBeenCalledWith("de.zxcz.code.SnapShot", expect.any(Number));
    expect(handler).toBeDefined();

    const currentCall = new Message({
      type: MessageType.METHOD_CALL,
      path: NIRI_CAPTURE_PATH,
      interface: NIRI_CAPTURE_INTERFACE,
      member: "Capture",
      serial: 1,
    });
    expect(handler!(currentCall)).toBe(true);
    expect(onCapture).toHaveBeenCalledTimes(1);

    const legacyCall = new Message({
      type: MessageType.METHOD_CALL,
      path: LEGACY_NIRI_CAPTURE_PATH,
      interface: LEGACY_NIRI_CAPTURE_INTERFACE,
      member: "Capture",
      serial: 2,
    });
    expect(handler!(legacyCall)).toBe(true);
    expect(onCapture).toHaveBeenCalledTimes(2);

    const unrelatedCall = new Message({
      type: MessageType.METHOD_CALL,
      path: "/org/example/Other",
      interface: "org.example.Other",
      member: "Capture",
      serial: 3,
    });
    expect(handler!(unrelatedCall)).toBe(false);
    expect(onCapture).toHaveBeenCalledTimes(2);
    expect(sent).toHaveLength(2);
    expect(onFailure).not.toHaveBeenCalled();

    close();
    expect(disconnect).toHaveBeenCalledOnce();
  });
});
