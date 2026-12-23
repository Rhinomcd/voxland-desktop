/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
    evaluateOutboundVideoSample,
    type OutboundVideoSample,
    startScreenShareEncoderWatch,
    type WatchEncoderDeps
} from "./screenShareEncoderWatch";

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

describe("startScreenShareEncoderWatch", () => {
    afterEach(() => vi.useRealTimers());

    function watch(encoderAt: (ms: number) => string, framesAt = (ms: number) => Math.round(ms * 0.03)) {
        vi.useFakeTimers({ now: 0 });
        const track = Object.assign(new EventTarget(), { readyState: "live" }) as unknown as MediaStreamTrack;
        const onFinding = vi.fn<WatchEncoderDeps["onFinding"]>();
        const getStats = async () => {
            const now = Date.now();
            const framesEncoded = framesAt(now);
            const encoderImplementation = encoderAt(now);
            const report = {
                type: "outbound-rtp",
                kind: "video",
                ...sample({
                    timestamp: now,
                    framesEncoded,
                    bytesSent: framesEncoded * 20_000,
                    encoderImplementation,
                    powerEfficientEncoder: encoderImplementation !== "OpenH264"
                })
            };
            return new Map([["video", report]]);
        };
        const pc = { connectionState: "connected", getStats } as unknown as RTCPeerConnection;
        const stop = startScreenShareEncoderWatch(track, { getPeerConnection: () => pc, onFinding });
        return { onFinding, stop };
    }

    it("reports a fallback that happens long after a healthy start", async () => {
        const { onFinding } = watch(ms => (ms < 600_000 ? "VaapiVideoEncodeAccelerator" : "OpenH264"));

        await vi.advanceTimersByTimeAsync(590_000);
        expect(onFinding).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(600_000);
        expect(onFinding).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "cpu-fallback" }));
    });

    it("keeps watching a share that starts with a still picture", async () => {
        const { onFinding } = watch(
            ms => (ms < 600_000 ? "VaapiVideoEncodeAccelerator" : "OpenH264"),
            ms => Math.round(ms < 60_000 ? ms * 0.001 : ms * 0.03)
        );

        await vi.advanceTimersByTimeAsync(700_000);
        expect(onFinding).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "cpu-fallback" }));
    });

    it("ignores a moment on the software encoder", async () => {
        const { onFinding } = watch(ms => (ms > 98_000 && ms < 100_000 ? "OpenH264" : "VaapiVideoEncodeAccelerator"));

        await vi.advanceTimersByTimeAsync(300_000);
        expect(onFinding).not.toHaveBeenCalled();
    });

    it("stops when asked", async () => {
        const { onFinding, stop } = watch(() => "OpenH264");
        stop();

        await vi.advanceTimersByTimeAsync(60_000);
        expect(onFinding).not.toHaveBeenCalled();
    });
});
