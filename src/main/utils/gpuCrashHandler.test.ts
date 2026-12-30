/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it, vi } from "vite-plus/test";

import { createGpuCrashHandler, type GpuCrashNotification } from "./gpuCrashHandler";

function makeHarness(hardwareEncodingActive = true) {
    const notifications: GpuCrashNotification[] = [];
    const log = vi.fn();
    const confirmRelaunch = vi.fn(async () => true);
    const relaunch = vi.fn();
    const onUnexpectedExit = vi.fn();

    const handle = createGpuCrashHandler({
        isHardwareEncodingActive: () => hardwareEncodingActive,
        onUnexpectedExit,
        log,
        notify: n => notifications.push(n),
        confirmRelaunch,
        relaunch
    });

    return { handle, notifications, log, confirmRelaunch, relaunch, onUnexpectedExit };
}

describe("createGpuCrashHandler", () => {
    it("notifies once when the GPU process crashes while hardware encoding is active", async () => {
        const { handle, notifications, log, confirmRelaunch, relaunch } = makeHarness(true);

        expect(handle({ type: "GPU", reason: "crashed", exitCode: 11 })).toBe(true);
        expect(handle({ type: "GPU", reason: "crashed", exitCode: 11 })).toBe(false);

        expect(log).toHaveBeenCalledTimes(2);
        expect(notifications).toHaveLength(1);
        expect(notifications[0].title).toContain("Hardware video encoding");

        notifications[0].onClick();
        await vi.waitFor(() => expect(relaunch).toHaveBeenCalledTimes(1));
        expect(confirmRelaunch).toHaveBeenCalledTimes(1);
    });

    it("does not relaunch if the user declines the confirmation dialog", async () => {
        const { handle, notifications, confirmRelaunch, relaunch } = makeHarness(true);
        confirmRelaunch.mockResolvedValueOnce(false);

        handle({ type: "GPU", reason: "crashed", exitCode: 11 });
        notifications[0].onClick();

        await vi.waitFor(() => expect(confirmRelaunch).toHaveBeenCalledTimes(1));
        expect(relaunch).not.toHaveBeenCalled();
    });

    it("ignores non-GPU processes, clean exits, and sessions without hardware encoding", () => {
        const active = makeHarness(true);
        expect(active.handle({ type: "Utility", reason: "crashed" })).toBe(false);
        expect(active.handle({ type: "GPU", reason: "clean-exit", exitCode: 0 })).toBe(false);
        expect(active.notifications).toHaveLength(0);

        const inactive = makeHarness(false);
        expect(inactive.handle({ type: "GPU", reason: "crashed", exitCode: 11 })).toBe(false);
        expect(inactive.notifications).toHaveLength(0);
    });

    it("reports every unexpected GPU exit, even after notifying or without hardware encoding", () => {
        const active = makeHarness(true);
        active.handle({ type: "GPU", reason: "crashed", exitCode: 11 });
        active.handle({ type: "GPU", reason: "oom", exitCode: 9 });
        active.handle({ type: "GPU", reason: "clean-exit", exitCode: 0 });
        active.handle({ type: "Utility", reason: "crashed" });
        expect(active.onUnexpectedExit.mock.calls).toEqual([
            [{ reason: "crashed", exitCode: 11, hardwareEncodingActive: true }],
            [{ reason: "oom", exitCode: 9, hardwareEncodingActive: true }]
        ]);

        const inactive = makeHarness(false);
        inactive.handle({ type: "GPU", reason: "killed", exitCode: 15 });
        expect(inactive.onUnexpectedExit).toHaveBeenCalledExactlyOnceWith({
            reason: "killed",
            exitCode: 15,
            hardwareEncodingActive: false
        });
    });
});
