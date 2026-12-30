/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface GpuProcessGoneDetails {
    type: string;
    reason: string;
    exitCode?: number;
}

export interface GpuCrashNotification {
    title: string;
    body: string;
    onClick: () => void;
}

export interface GpuProcessExit {
    reason: string;
    exitCode?: number;
    hardwareEncodingActive: boolean;
}

export interface GpuCrashHandlerDeps {
    isHardwareEncodingActive: () => boolean;
    onUnexpectedExit: (exit: GpuProcessExit) => void;
    log: (message: string) => void;
    notify: (notification: GpuCrashNotification) => void;
    confirmRelaunch: () => Promise<boolean>;
    relaunch: () => Promise<void> | void;
}

export function createGpuCrashHandler(deps: GpuCrashHandlerDeps) {
    let alerted = false;
    let prompting = false;

    return (details: GpuProcessGoneDetails): boolean => {
        if (details.type !== "GPU" || details.reason === "clean-exit") {
            return false;
        }

        const hardwareEncodingActive = deps.isHardwareEncodingActive();
        deps.onUnexpectedExit({ reason: details.reason, exitCode: details.exitCode, hardwareEncodingActive });

        if (!hardwareEncodingActive) {
            return false;
        }

        const exitInfo = details.exitCode !== undefined ? ` (exitCode=${details.exitCode})` : "";
        deps.log(
            `GPU process exited unexpectedly: reason=${details.reason}${exitInfo}. Hardware video encoding may fall back to CPU until Voxland is relaunched.`
        );

        if (alerted) {
            return false;
        }
        alerted = true;

        deps.notify({
            title: "Hardware video encoding stopped",
            body: "Voxland's GPU process crashed, so screenshares may fall back to CPU encoding. Click to relaunch when you're between calls.",
            onClick: () => {
                if (prompting) return;
                prompting = true;
                void Promise.resolve(deps.confirmRelaunch())
                    .then(confirmed => {
                        if (confirmed) return deps.relaunch();
                    })
                    .finally(() => {
                        prompting = false;
                    });
            }
        });

        return true;
    };
}
