/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface GpuFeatureStatusLike {
    video_encode?: string;
    video_decode?: string;
}

export interface GpuFeatureGuardNotification {
    title: string;
    body: string;
}

export interface GpuFeatureGuardDeps {
    isHardwareEncodingActive: () => boolean;
    isDecodeLeakGuardActive: () => boolean;
    onStatusChange: (status: GpuFeatureStatusLike) => void;
    log: (message: string) => void;
    notify: (notification: GpuFeatureGuardNotification) => void;
}

export function createGpuFeatureGuard(deps: GpuFeatureGuardDeps) {
    let encodeAlerted = false;
    let decodeAlerted = false;
    let lastStatus: GpuFeatureStatusLike | undefined;

    return (status: GpuFeatureStatusLike): string[] => {
        const issues: string[] = [];

        const { video_encode, video_decode } = status;
        if (!lastStatus || lastStatus.video_encode !== video_encode || lastStatus.video_decode !== video_decode) {
            lastStatus = { video_encode, video_decode };
            deps.onStatusChange(lastStatus);
        }

        if (deps.isHardwareEncodingActive() && status.video_encode && status.video_encode !== "enabled") {
            const detail = `GPU hardware video encoding is inactive (video_encode=${status.video_encode}). Screenshares will fall back to CPU encoding.`;
            deps.log(detail);
            issues.push("video_encode");
            if (!encodeAlerted) {
                encodeAlerted = true;
                deps.notify({
                    title: "Hardware video encoding unavailable",
                    body: `Chromium reported video_encode=${status.video_encode}, so screenshares will use CPU (OpenH264).`
                });
            }
        }

        if (deps.isDecodeLeakGuardActive() && status.video_decode === "enabled") {
            const detail =
                "Chromium enabled hardware video decoding (video_decode=enabled) even though Video Hardware Decoding is off; NVIDIA VA-API decode may cause artifacts.";
            deps.log(detail);
            issues.push("video_decode");
            if (!decodeAlerted) {
                decodeAlerted = true;
                deps.notify({
                    title: "Hardware video decoding unexpectedly active",
                    body: "Chromium enabled VA-API video decoding while it is disabled in settings, which can cause decode artifacts on NVIDIA."
                });
            }
        }

        return issues;
    };
}
