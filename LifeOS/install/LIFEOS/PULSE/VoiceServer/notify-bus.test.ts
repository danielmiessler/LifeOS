import { describe, expect, test } from "bun:test";
import { hasNotificationService } from "./voice";

describe("hasNotificationService", () => {
  test("a running or activatable notification service counts", () => {
    expect(hasNotificationService(":1.0  1819 systemd user :1.0 user@1000.service - -\norg.freedesktop.Notifications 2400 dunst user :1.40 user@1000.service - -\n")).toBe(true);
    expect(hasNotificationService("org.freedesktop.Notifications - - - (activatable) - - -\n")).toBe(true);
  });
  test("a bus without it (no desktop login) does not", () => {
    expect(hasNotificationService(":1.0  1819 systemd user :1.0 user@1000.service - -\norg.gnome.Shell.Notifications - - - (activatable) - - -\n")).toBe(false);
    expect(hasNotificationService("")).toBe(false);
  });
});
