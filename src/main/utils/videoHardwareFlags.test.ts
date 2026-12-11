/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from "vite-plus/test";

import { applyVideoHardwareFeatures } from "./videoHardwareFlags";

describe("applyVideoHardwareFeatures", () => {
    it("disables hardware video decoding on Linux when only encoding is enabled", () => {
        const enabled = new Set<string>();
        const disabled = new Set<string>();

        applyVideoHardwareFeatures(enabled, disabled, {
            isLinux: true,
            hardwareVideoEncoding: true,
            hardwareVideoAcceleration: false
        });

        expect([...enabled]).toEqual(["AcceleratedVideoEncoder", "VaapiOnNvidiaGPUs"]);
        expect([...disabled]).toEqual(["AcceleratedVideoDecoder"]);
    });

    it("enables both encode and decode on Linux when both settings are enabled", () => {
        const enabled = new Set<string>();
        const disabled = new Set<string>();

        applyVideoHardwareFeatures(enabled, disabled, {
            isLinux: true,
            hardwareVideoEncoding: true,
            hardwareVideoAcceleration: true
        });

        expect([...enabled]).toEqual([
            "AcceleratedVideoEncoder",
            "VaapiOnNvidiaGPUs",
            "AcceleratedVideoDecoder",
            "AcceleratedVideoDecodeLinuxGL",
            "AcceleratedVideoDecodeLinuxZeroCopyGL"
        ]);
        expect([...disabled]).toEqual([]);
    });

    it("leaves features unchanged when both video settings are disabled", () => {
        const enabled = new Set<string>();
        const disabled = new Set<string>();

        applyVideoHardwareFeatures(enabled, disabled, {
            isLinux: true,
            hardwareVideoEncoding: false,
            hardwareVideoAcceleration: false
        });

        expect([...enabled]).toEqual([]);
        expect([...disabled]).toEqual([]);
    });

    it("does not add Linux VA-API flags on non-Linux platforms", () => {
        const enabled = new Set<string>();
        const disabled = new Set<string>();

        applyVideoHardwareFeatures(enabled, disabled, {
            isLinux: false,
            hardwareVideoEncoding: true,
            hardwareVideoAcceleration: false
        });

        expect([...enabled]).toEqual(["AcceleratedVideoEncoder"]);
        expect([...disabled]).toEqual([]);
    });
});
