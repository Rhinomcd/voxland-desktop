/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it, vi } from "vite-plus/test";

import { createGpuFeatureGuard, type GpuFeatureGuardNotification } from "./gpuFeatureGuard";

function makeGuard(encodingActive = true, decodeLeakGuard = true) {
    const notifications: GpuFeatureGuardNotification[] = [];
    const log = vi.fn();
    const onStatusChange = vi.fn();
    const check = createGpuFeatureGuard({
        isHardwareEncodingActive: () => encodingActive,
        isDecodeLeakGuardActive: () => decodeLeakGuard,
        onStatusChange,
        log,
        notify: n => notifications.push(n)
    });
    return { check, notifications, log, onStatusChange };
}

describe("createGpuFeatureGuard", () => {
    it("stays quiet when video_encode is enabled and video_decode is disabled_software", () => {
        const { check, notifications, log } = makeGuard(true, true);

        expect(check({ video_encode: "enabled", video_decode: "disabled_software" })).toEqual([]);
        expect(notifications).toHaveLength(0);
        expect(log).not.toHaveBeenCalled();
    });

    it("alerts once when hardware encoding is requested but Chromium reports disabled_software", () => {
        const { check, notifications, log } = makeGuard(true, true);

        expect(check({ video_encode: "disabled_software", video_decode: "disabled_software" })).toEqual([
            "video_encode"
        ]);
        expect(check({ video_encode: "disabled_software", video_decode: "disabled_software" })).toEqual([
            "video_encode"
        ]);

        expect(log).toHaveBeenCalledTimes(2);
        expect(notifications).toHaveLength(1);
        expect(notifications[0].title).toContain("Hardware video encoding unavailable");
    });

    it("alerts once when hardware decoding leaks on despite being disabled in settings", () => {
        const { check, notifications } = makeGuard(true, true);

        expect(check({ video_encode: "enabled", video_decode: "enabled" })).toEqual(["video_decode"]);
        expect(check({ video_encode: "enabled", video_decode: "enabled" })).toEqual(["video_decode"]);

        expect(notifications).toHaveLength(1);
        expect(notifications[0].title).toContain("Hardware video decoding unexpectedly active");
    });

    it("does not alert when hardware encoding or decode leak guard is inactive", () => {
        const { check, notifications } = makeGuard(false, false);

        expect(check({ video_encode: "disabled_software", video_decode: "enabled" })).toEqual([]);
        expect(notifications).toHaveLength(0);
    });

    it("reports the first status and then only encode or decode changes", () => {
        const { check, onStatusChange } = makeGuard(false, false);
        const healthy = { video_encode: "enabled", video_decode: "disabled_software" };
        const software = { video_encode: "disabled_software", video_decode: "disabled_software" };

        for (const status of [healthy, { ...healthy, webgl: "enabled" }, software, software, healthy]) check(status);

        expect(onStatusChange.mock.calls).toEqual([[healthy], [software], [healthy]]);
    });
});
