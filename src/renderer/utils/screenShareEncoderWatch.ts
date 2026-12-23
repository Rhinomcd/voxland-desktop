/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface OutboundVideoSample {
    timestamp: number;
    framesEncoded: number;
    bytesSent: number;
    frameWidth?: number;
    frameHeight?: number;
    encoderImplementation?: string;
    powerEfficientEncoder?: boolean;
    qualityLimitationReason?: string;
}

export type EncoderWatchFinding =
    | {
          kind: "cpu-fallback";
          encoder: string;
          bitrateKbps: number;
      }
    | {
          kind: "bitrate-stall";
          encoder: string;
          bitrateKbps: number;
          width: number;
          height: number;
      };

const SOFTWARE_ENCODER_RE = /openh264|libvpx|libaom|software/i;
const MIN_FRAMES_DELTA = 15;
const MIN_DURATION_MS = 1500;
const BITRATE_STALL_KBPS = 400;
const MIN_WIDTH_FOR_BITRATE_STALL = 960;

export function evaluateOutboundVideoSample(
    prev: OutboundVideoSample,
    curr: OutboundVideoSample
): EncoderWatchFinding | null {
    const deltaMs = curr.timestamp - prev.timestamp;
    const deltaFrames = curr.framesEncoded - prev.framesEncoded;
    const deltaBytes = curr.bytesSent - prev.bytesSent;

    if (deltaMs < MIN_DURATION_MS || deltaFrames < MIN_FRAMES_DELTA || deltaBytes <= 0) {
        return null;
    }

    const bitrateKbps = Math.round((deltaBytes * 8) / deltaMs);
    const encoder = curr.encoderImplementation ?? "unknown";

    if (
        (curr.encoderImplementation && SOFTWARE_ENCODER_RE.test(curr.encoderImplementation)) ||
        curr.powerEfficientEncoder === false
    ) {
        return {
            kind: "cpu-fallback",
            encoder,
            bitrateKbps
        };
    }

    const width = curr.frameWidth ?? 0;
    const height = curr.frameHeight ?? 0;
    if (
        bitrateKbps < BITRATE_STALL_KBPS &&
        width >= MIN_WIDTH_FOR_BITRATE_STALL &&
        curr.qualityLimitationReason === "none"
    ) {
        return {
            kind: "bitrate-stall",
            encoder,
            bitrateKbps,
            width,
            height
        };
    }

    return null;
}

export function extractOutboundVideoSample(stats: RTCStatsReport): OutboundVideoSample | null {
    let best: OutboundVideoSample | null = null;

    for (const report of stats.values()) {
        if (report.type !== "outbound-rtp" || report.kind !== "video") continue;
        const framesEncoded = Number(report.framesEncoded ?? 0);
        const bytesSent = Number(report.bytesSent ?? 0);
        if (!Number.isFinite(framesEncoded) || !Number.isFinite(bytesSent)) continue;

        const sample: OutboundVideoSample = {
            timestamp: Number(report.timestamp ?? Date.now()),
            framesEncoded,
            bytesSent,
            frameWidth: typeof report.frameWidth === "number" ? report.frameWidth : undefined,
            frameHeight: typeof report.frameHeight === "number" ? report.frameHeight : undefined,
            encoderImplementation:
                typeof report.encoderImplementation === "string" ? report.encoderImplementation : undefined,
            powerEfficientEncoder:
                typeof report.powerEfficientEncoder === "boolean" ? report.powerEfficientEncoder : undefined,
            qualityLimitationReason:
                typeof report.qualityLimitationReason === "string" ? report.qualityLimitationReason : undefined
        };

        if (!best || sample.framesEncoded > best.framesEncoded) {
            best = sample;
        }
    }

    return best;
}

export interface WatchEncoderDeps {
    getPeerConnection: () => RTCPeerConnection | undefined;
    onFinding: (finding: EncoderWatchFinding) => void;
    sampleDelayMs?: number;
    intervalMs?: number;
    steadyIntervalMs?: number;
    startupAttempts?: number;
}

export function startScreenShareEncoderWatch(track: MediaStreamTrack, deps: WatchEncoderDeps): () => void {
    const sampleDelayMs = deps.sampleDelayMs ?? 6000;
    const intervalMs = deps.intervalMs ?? 3000;
    const steadyIntervalMs = deps.steadyIntervalMs ?? 30_000;
    const startupAttempts = deps.startupAttempts ?? 6;

    let stopped = false;
    let attempts = 0;
    let startingUp = true;
    let onSoftware = false;
    let prev: OutboundVideoSample | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
        if (stopped) return;
        stopped = true;
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        track.removeEventListener("ended", cleanup);
    };

    const scheduleNext = (delay: number) => {
        if (stopped) return;
        timer = setTimeout(() => {
            void poll();
        }, delay);
    };

    const isEnded = () => stopped || track.readyState === "ended";

    const poll = async () => {
        if (isEnded()) {
            cleanup();
            return;
        }

        attempts++;
        try {
            const pc = deps.getPeerConnection();
            if (pc && pc.connectionState !== "closed") {
                const stats = await pc.getStats();
                if (isEnded()) {
                    cleanup();
                    return;
                }
                const curr = extractOutboundVideoSample(stats);
                if (curr && curr.framesEncoded > 0) {
                    if (prev) {
                        const finding = evaluateOutboundVideoSample(prev, curr);
                        const wasOnSoftware = onSoftware;
                        onSoftware = finding?.kind === "cpu-fallback";
                        // Resizing the shared window can use the software encoder for a moment
                        if (finding && onSoftware && wasOnSoftware) {
                            deps.onFinding(finding);
                            cleanup();
                            return;
                        }
                        // A still picture also sends little data, so a low bitrate only counts at the start
                        if (finding?.kind === "bitrate-stall" && startingUp) deps.onFinding(finding);
                        if (curr.framesEncoded - prev.framesEncoded >= MIN_FRAMES_DELTA) startingUp = false;
                    }
                    prev = curr;
                }
            }
        } catch {
            // Ignore transient stats errors while negotiating
        }

        if (attempts >= startupAttempts) startingUp = false;
        scheduleNext(startingUp || onSoftware ? intervalMs : steadyIntervalMs);
    };

    track.addEventListener("ended", cleanup, { once: true });
    scheduleNext(sampleDelayMs);
    return cleanup;
}
