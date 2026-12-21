/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from "vite-plus/test";

import { evaluateOutboundVideoSample, type OutboundVideoSample } from "./screenShareEncoderWatch";

function sample(overrides: Partial<OutboundVideoSample> = {}): OutboundVideoSample {
    return {
        timestamp: 1000,
        framesEncoded: 30,
        bytesSent: 500_000,
        frameWidth: 1746,
        frameHeight: 1386,
        encoderImplementation: "VaapiVideoEncodeAccelerator",
        powerEfficientEncoder: true,
        qualityLimitationReason: "none",
        ...overrides
    };
}

describe("evaluateOutboundVideoSample", () => {
    it("returns null for healthy high-bitrate hardware encoding", () => {
        const prev = sample({ timestamp: 1000, framesEncoded: 60, bytesSent: 500_000 });
        const curr = sample({ timestamp: 4000, framesEncoded: 150, bytesSent: 1_700_000 });

        expect(evaluateOutboundVideoSample(prev, curr)).toBeNull();
    });

    it("detects silent OpenH264 CPU fallback", () => {
        const prev = sample({
            timestamp: 1000,
            framesEncoded: 60,
            bytesSent: 500_000,
            encoderImplementation: "OpenH264",
            powerEfficientEncoder: false
        });
        const curr = sample({
            timestamp: 4000,
            framesEncoded: 150,
            bytesSent: 1_400_000,
            encoderImplementation: "OpenH264",
            powerEfficientEncoder: false
        });

        expect(evaluateOutboundVideoSample(prev, curr)).toEqual({
            kind: "cpu-fallback",
            encoder: "OpenH264",
            bitrateKbps: 2400
        });
    });

    it("detects NVENC bitrate lock when qualityLimitationReason is none", () => {
        const prev = sample({ timestamp: 1000, framesEncoded: 60, bytesSent: 80_000 });
        const curr = sample({ timestamp: 4000, framesEncoded: 150, bytesSent: 170_000 });

        expect(evaluateOutboundVideoSample(prev, curr)).toEqual({
            kind: "bitrate-stall",
            encoder: "VaapiVideoEncodeAccelerator",
            bitrateKbps: 240,
            width: 1746,
            height: 1386
        });
    });

    it("does not flag low bitrate when Discord/WebRTC is genuinely bandwidth-limited", () => {
        const prev = sample({
            timestamp: 1000,
            framesEncoded: 60,
            bytesSent: 80_000,
            qualityLimitationReason: "bandwidth"
        });
        const curr = sample({
            timestamp: 4000,
            framesEncoded: 150,
            bytesSent: 170_000,
            qualityLimitationReason: "bandwidth"
        });

        expect(evaluateOutboundVideoSample(prev, curr)).toBeNull();
    });

    it("ignores idle streams when no viewers are watching (no frames encoded)", () => {
        const prev = sample({ timestamp: 1000, framesEncoded: 5, bytesSent: 10_000 });
        const curr = sample({ timestamp: 4000, framesEncoded: 5, bytesSent: 10_000 });

        expect(evaluateOutboundVideoSample(prev, curr)).toBeNull();
    });
});
