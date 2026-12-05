/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export interface CaptureDevice {
    id: string;
    name: string;
}

export async function listCaptureDevices(): Promise<CaptureDevice[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
        .filter(d => d.kind === "videoinput" && d.deviceId)
        .map((d, i) => ({ id: d.deviceId, name: d.label || `Camera ${i + 1}` }));
}

export const openCaptureDevice = (id: string) =>
    navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: id } } });

const THUMBNAIL_WIDTH = 480;

export async function captureDeviceThumbnail(id: string, signal: AbortSignal): Promise<string> {
    const stream = await openCaptureDevice(id);
    const release = () => stream.getTracks().forEach(t => t.stop());
    signal.addEventListener("abort", release, { once: true });
    try {
        signal.throwIfAborted();
        const video = document.createElement("video");
        video.muted = true;
        video.srcObject = stream;
        await video.play();
        signal.throwIfAborted();

        const canvas = document.createElement("canvas");
        canvas.width = THUMBNAIL_WIDTH;
        canvas.height = Math.round((THUMBNAIL_WIDTH * video.videoHeight) / video.videoWidth);
        canvas.getContext("2d")!.drawImage(video, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL("image/jpeg", 0.8);
    } finally {
        signal.removeEventListener("abort", release);
        release();
    }
}
