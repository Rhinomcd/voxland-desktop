/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface VideoHardwareFlagOptions {
    isLinux: boolean;
    hardwareVideoAcceleration?: boolean;
    hardwareVideoEncoding?: boolean;
}

export function applyVideoHardwareFeatures(
    enabledFeatures: Set<string>,
    disabledFeatures: Set<string>,
    { isLinux, hardwareVideoAcceleration, hardwareVideoEncoding }: VideoHardwareFlagOptions
) {
    if (hardwareVideoEncoding) {
        enabledFeatures.add("AcceleratedVideoEncoder");
        // Chromium skips NVIDIA for VA-API because nvidia-vaapi-driver only decoded; builds with NVENC can encode.
        // Without NVENC, encoding falls back to software as before.
        if (isLinux) enabledFeatures.add("VaapiOnNvidiaGPUs");
    }

    if (hardwareVideoAcceleration) {
        enabledFeatures.add("AcceleratedVideoDecoder");

        if (isLinux) {
            enabledFeatures.add("AcceleratedVideoDecodeLinuxGL");
            enabledFeatures.add("AcceleratedVideoDecodeLinuxZeroCopyGL");
        }
    } else if (isLinux && hardwareVideoEncoding) {
        // VaapiOnNvidiaGPUs unlocks NVIDIA VA-API for both encode and decode.
        // Disable AcceleratedVideoDecoder so hardware decoding stays off when the user left it disabled,
        // avoiding NVDEC decode artifacts without disabling VA-API encoding (unlike --disable-accelerated-video-decode).
        disabledFeatures.add("AcceleratedVideoDecoder");
    }
}
