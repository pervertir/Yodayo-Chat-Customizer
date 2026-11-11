// local background removal
//
// Cuts characters out of images in the browser with an anime segmentation model (ISNet trained on
// anime characters, skytnt/anime-seg, Apache-2.0) converted to TensorFlow.js. No API, no key.
//
// Why TensorFlow.js: Yodayo's security policy doesn't allow WebAssembly, so onnxruntime-web and
// transformers.js can't run there. TensorFlow.js runs the model on the GPU through WebGPU (or WebGL)
// shaders, which the policy allows.
//
// The model is downloaded once (from this repo) and kept in IndexedDB, so later cut-outs start at once.
// Animated images (GIF, animated WebP, APNG) and videos are cut out frame by frame and returned as a
// transparent animated WebP.
//
// Needs (loaded with @require before this file): tf.es2017.min.js and tf-backend-webgpu.es2017.min.js
// (the es2017 builds: the older builds use eval, which the site's policy blocks).
// Uses GM_xmlhttpRequest when the script has it (it ignores CORS), else fetch().

const LOCAL_BG_MODEL_URL = 'https://raw.githubusercontent.com/pervertir/Yodayo-Chat-Customizer/main/models/anime-seg/';
// Bump when the model files change, so the cached copy is replaced
const LOCAL_BG_MODEL_VERSION = 'anime-seg-isnet-1';
const LOCAL_BG_MODEL_SIZE = 1024; // the model's input is a 1024x1024 square
const LOCAL_BG_DB = 'ycc-local-models';
const LOCAL_BG_STORE = 'files';
// Animations: at most this many frames, this long a side, and this frame rate for videos
const LOCAL_BG_MAX_FRAMES = 240;
const LOCAL_BG_MAX_ANIMATED_SIDE = 1024;
const LOCAL_BG_VIDEO_FPS = 15;
const LOCAL_BG_MAX_VIDEO_SECONDS = 16;

// --- model files: download once, keep in IndexedDB ---

/** @returns {Promise<IDBDatabase>} */
function localBgOpenDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(LOCAL_BG_DB, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(LOCAL_BG_STORE);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

/** @param {string} key @returns {Promise<any>} */
async function localBgCacheGet(key) {
    const db = await localBgOpenDb();
    try {
        return await new Promise((resolve, reject) => {
            const req = db.transaction(LOCAL_BG_STORE).objectStore(LOCAL_BG_STORE).get(key);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    } finally { db.close(); }
}

/** Replaces everything in the cache with these entries (older model versions are dropped). */
async function localBgCacheReplace(entries) {
    const db = await localBgOpenDb();
    try {
        await new Promise((resolve, reject) => {
            const tx = db.transaction(LOCAL_BG_STORE, 'readwrite');
            const store = tx.objectStore(LOCAL_BG_STORE);
            store.clear();
            for (const [key, value] of Object.entries(entries)) store.put(value, key);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('Saving the model was aborted'));
        });
    } finally { db.close(); }
}

/**
 * Downloads a file as an ArrayBuffer.
 * @param {string} url
 * @param {(loaded: number) => void} [onBytes]
 * @returns {Promise<ArrayBuffer>}
 */
function localBgDownload(url, onBytes = () => {}) {
    if (typeof GM_xmlhttpRequest === 'function') {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET', url, responseType: 'arraybuffer', timeout: 120000,
                onprogress: e => onBytes(e.loaded || 0),
                onload: r => r.status === 200 ? resolve(r.response) : reject(new Error(`Model download failed (HTTP ${r.status})`)),
                onerror: () => reject(new Error('Model download failed (network error)')),
                ontimeout: () => reject(new Error('Model download timed out')),
            });
        });
    }
    return fetch(url).then(r => {
        if (!r.ok) throw new Error(`Model download failed (HTTP ${r.status})`);
        return r.arrayBuffer();
    });
}

/**
 * The model's files: from IndexedDB, or downloaded (and then cached).
 * @param {(text: string) => void} onProgress
 * @returns {Promise<{modelJson: Object, weightData: ArrayBuffer}>}
 */
async function localBgModelFiles(onProgress) {
    try {
        const cached = await localBgCacheGet(LOCAL_BG_MODEL_VERSION);
        if (cached && cached.modelJson && cached.weightData) return cached;
    } catch (e) {
        yccLocalLog('warn', 'Reading the cached model failed:', e);
    }

    onProgress('Downloading the background removal model (once)…');
    const modelJson = JSON.parse(new TextDecoder().decode(await localBgDownload(LOCAL_BG_MODEL_URL + 'model.json')));
    const paths = modelJson.weightsManifest.flatMap(group => group.paths);
    const total = modelJson.weightsManifest.flatMap(g => g.weights)
        .reduce((sum, w) => sum + w.shape.reduce((a, b) => a * b, 1) * (w.quantization ? w.quantization.dtype === 'uint8' ? 1 : 2 : 4), 0);
    const loaded = new Array(paths.length).fill(0);
    const report = () => {
        const mb = loaded.reduce((a, b) => a + b, 0) / 1048576;
        onProgress(`Downloading the background removal model (once): ${Math.round(mb)} of ${Math.round(total / 1048576)} MB…`);
    };
    // A few shards at a time
    const shards = new Array(paths.length);
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
        while (next < paths.length) {
            const i = next++;
            shards[i] = await localBgDownload(LOCAL_BG_MODEL_URL + paths[i], bytes => { loaded[i] = bytes; report(); });
            loaded[i] = shards[i].byteLength;
            report();
        }
    }));
    const weightData = new Uint8Array(shards.reduce((sum, s) => sum + s.byteLength, 0));
    let offset = 0;
    for (const s of shards) { weightData.set(new Uint8Array(s), offset); offset += s.byteLength; }

    const files = { modelJson, weightData: weightData.buffer };
    try {
        await localBgCacheReplace({ [LOCAL_BG_MODEL_VERSION]: files });
    } catch (e) {
        yccLocalLog('warn', 'Could not cache the model, it will be downloaded again next time:', e);
    }
    return files;
}

/** @param {'info'|'warn'|'error'} level */
function yccLocalLog(level, ...args) {
    if (typeof yccLog !== 'undefined' && yccLog[level]) yccLog[level](...args);
    else console[level]('[YCC]', ...args);
}

// --- the model ---

let localBgModelPromise = null;

/**
 * Loads the model once (picks WebGPU, then WebGL).
 * @param {(text: string) => void} onProgress
 */
function localBgModel(onProgress) {
    if (!localBgModelPromise) {
        localBgModelPromise = (async () => {
            if (typeof tf === 'undefined') throw new Error('TensorFlow.js is not loaded.');
            let backend = null;
            for (const name of ['webgpu', 'webgl']) {
                try {
                    if (await tf.setBackend(name)) { await tf.ready(); backend = name; break; }
                } catch (e) {
                    yccLocalLog('warn', `TensorFlow.js ${name} backend unavailable:`, e);
                }
            }
            if (!backend) throw new Error('This browser has neither WebGPU nor WebGL, so the cut-out can\'t run locally.');

            const { modelJson, weightData } = await localBgModelFiles(onProgress);
            onProgress('Loading the background removal model…');
            const model = await tf.loadGraphModel(tf.io.fromMemory({
                modelTopology: modelJson.modelTopology,
                weightSpecs: modelJson.weightsManifest.flatMap(g => g.weights),
                weightData,
                format: modelJson.format,
                generatedBy: modelJson.generatedBy,
                convertedBy: modelJson.convertedBy,
                signature: modelJson.signature,
                userDefinedMetadata: modelJson.userDefinedMetadata,
            }));
            const shape = model.inputs[0].shape || [];
            // onnx2tf makes the model channels-last; handle a channels-first one too
            const channelsFirst = shape[1] === 3;
            yccLocalLog('info', `Background removal model ready on ${backend} (input ${JSON.stringify(shape)})`);
            return { model, channelsFirst };
        })();
        // A failed load can be tried again later
        localBgModelPromise.catch(() => { localBgModelPromise = null; });
    }
    return localBgModelPromise;
}

// One cut-out at a time: the GPU is shared, and parallel 1024x1024 runs only use more memory
let localBgQueue = Promise.resolve();
function localBgExclusive(task) {
    const run = localBgQueue.then(task, task);
    localBgQueue = run.catch(() => {});
    return run;
}

/**
 * Alpha mask of the character in one frame.
 * @param {{model: Object, channelsFirst: boolean}} m
 * @param {CanvasImageSource} source
 * @param {number} width
 * @param {number} height
 * @returns {Promise<Float32Array>} width*height values from 0 to 1
 */
async function localBgMask(m, source, width, height) {
    const S = LOCAL_BG_MODEL_SIZE;
    // Fit the longer side to 1024 and pad the rest with black, centred (as in skytnt's reference code)
    const w = width >= height ? S : Math.max(1, Math.floor(S * width / height));
    const h = height >= width ? S : Math.max(1, Math.floor(S * height / width));
    const x = Math.floor((S - w) / 2);
    const y = Math.floor((S - h) / 2);
    const square = new OffscreenCanvas(S, S);
    const ctx = square.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, S, S);
    ctx.drawImage(source, x, y, w, h);
    const pixels = ctx.getImageData(0, 0, S, S);

    const maskTensor = tf.tidy(() => {
        let input = tf.browser.fromPixels(pixels).toFloat().div(255).expandDims(0);
        if (m.channelsFirst) input = input.transpose([0, 3, 1, 2]);
        let out = m.model.execute(input);
        if (Array.isArray(out)) out = out[0];
        // [1,S,S,1] or [1,1,S,S] -> [S,S,1]
        out = out.reshape([S, S, 1]);
        const cropped = out.slice([y, x, 0], [h, w, 1]);
        return tf.image.resizeBilinear(cropped, [height, width]).clipByValue(0, 1).reshape([height * width]);
    });
    try {
        return await maskTensor.data();
    } finally {
        maskTensor.dispose();
    }
}

/**
 * A frame with its background removed.
 * @returns {Promise<OffscreenCanvas>}
 */
async function localBgCutFrame(m, source, width, height) {
    const mask = await localBgMask(m, source, width, height);
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height);
    const d = pixels.data;
    for (let i = 0; i < mask.length; i++) d[i * 4 + 3] = Math.round(d[i * 4 + 3] * mask[i]);
    ctx.putImageData(pixels, 0, 0);
    return canvas;
}

// --- animation detection and decoding ---

/**
 * Whether the image has more than one frame (GIF, animated WebP, APNG). Videos are always animated.
 * @param {Blob} blob
 * @returns {Promise<boolean>}
 */
async function localBgIsAnimated(blob) {
    if (blob.type.startsWith('video/')) return true;
    const bytes = new Uint8Array(await blob.slice(0, Math.min(blob.size, 1 << 20)).arrayBuffer());
    const ascii = (i, n) => String.fromCharCode(...bytes.subarray(i, i + n));
    if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
        // VP8X with the animation flag
        return ascii(12, 4) === 'VP8X' && (bytes[20] & 0x02) !== 0;
    }
    if (ascii(1, 3) === 'PNG') {
        // APNG: an acTL chunk before the image data
        for (let i = 8; i + 8 < bytes.length;) {
            const len = (bytes[i] << 24 | bytes[i + 1] << 16 | bytes[i + 2] << 8 | bytes[i + 3]) >>> 0;
            const type = ascii(i + 4, 4);
            if (type === 'acTL') return true;
            if (type === 'IDAT') return false;
            i += 12 + len;
        }
        return false;
    }
    if (ascii(0, 3) === 'GIF') {
        if (typeof ImageDecoder === 'undefined') return false;
        const decoder = new ImageDecoder({ data: await blob.arrayBuffer(), type: 'image/gif' });
        try {
            await decoder.tracks.ready;
            return decoder.tracks.selectedTrack.frameCount > 1;
        } finally { decoder.close(); }
    }
    return false;
}

/** Image type from the file's first bytes (the server's type is sometimes wrong) */
async function localBgSniffType(blob) {
    const b = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    const ascii = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
    if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp';
    if (ascii(1, 3) === 'PNG') return 'image/png';
    if (ascii(0, 3) === 'GIF') return 'image/gif';
    if (ascii(4, 4) === 'ftyp') return 'video/mp4';
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'video/webm';
    return blob.type;
}

/** Size scaled so the longer side is at most `max` */
function localBgFit(width, height, max) {
    const s = Math.min(1, max / Math.max(width, height));
    return { width: Math.max(1, Math.round(width * s)), height: Math.max(1, Math.round(height * s)) };
}

/**
 * Calls onFrame(source, width, height, durationMs) for each frame of an animated image.
 * @param {Blob} blob
 * @param {string} type
 */
async function localBgEachImageFrame(blob, type, onFrame) {
    if (typeof ImageDecoder === 'undefined') throw new Error('This browser can\'t decode animated images (no ImageDecoder).');
    const decoder = new ImageDecoder({ data: await blob.arrayBuffer(), type });
    try {
        await decoder.tracks.ready;
        const count = Math.min(decoder.tracks.selectedTrack.frameCount, LOCAL_BG_MAX_FRAMES);
        for (let i = 0; i < count; i++) {
            const { image } = await decoder.decode({ frameIndex: i });
            try {
                const ms = image.duration ? image.duration / 1000 : 100;
                await onFrame(image, image.displayWidth, image.displayHeight, ms, i, count);
            } finally { image.close(); }
        }
    } finally { decoder.close(); }
}

/**
 * Calls onFrame(...) for frames of a video, sampled at LOCAL_BG_VIDEO_FPS.
 * @param {Blob} blob
 */
async function localBgEachVideoFrame(blob, onFrame) {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = url;
    try {
        await new Promise((resolve, reject) => {
            video.onloadeddata = resolve;
            video.onerror = () => reject(new Error('This video can\'t be played in the browser.'));
        });
        const duration = Math.min(video.duration || 0, LOCAL_BG_MAX_VIDEO_SECONDS, LOCAL_BG_MAX_FRAMES / LOCAL_BG_VIDEO_FPS);
        const step = 1 / LOCAL_BG_VIDEO_FPS;
        const count = Math.max(1, Math.floor(duration / step));
        for (let i = 0; i < count; i++) {
            await new Promise((resolve, reject) => {
                video.onseeked = resolve;
                video.onerror = () => reject(new Error('Seeking the video failed.'));
                video.currentTime = Math.min(i * step, Math.max(0, video.duration - 0.001));
            });
            await onFrame(video, video.videoWidth, video.videoHeight, step * 1000, i, count);
        }
    } finally {
        video.removeAttribute('src');
        video.load();
        URL.revokeObjectURL(url);
    }
}

// --- animated WebP writer ---

/** Chunks of a single-frame WebP that make up its image (ALPH + VP8, or VP8L) */
function localBgWebpImageChunks(bytes) {
    const ascii = (i, n) => String.fromCharCode(...bytes.subarray(i, i + n));
    if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WEBP') throw new Error('The browser did not make a WebP frame.');
    const chunks = [];
    for (let i = 12; i + 8 <= bytes.length;) {
        const type = ascii(i, 4);
        const len = bytes[i + 4] | bytes[i + 5] << 8 | bytes[i + 6] << 16 | bytes[i + 7] << 24;
        const end = i + 8 + len + (len & 1);
        if (type === 'ALPH' || type === 'VP8 ' || type === 'VP8L') chunks.push(bytes.subarray(i, Math.min(end, bytes.length)));
        i = end;
    }
    return chunks;
}

function localBgU24(arr, offset, value) {
    arr[offset] = value & 0xff;
    arr[offset + 1] = (value >> 8) & 0xff;
    arr[offset + 2] = (value >> 16) & 0xff;
}

/** A RIFF chunk: 4-letter type, little-endian size, data, padded to an even length */
function localBgChunk(type, data) {
    const out = new Uint8Array(8 + data.length + (data.length & 1));
    for (let i = 0; i < 4; i++) out[i] = type.charCodeAt(i);
    new DataView(out.buffer).setUint32(4, data.length, true);
    out.set(data, 8);
    return out;
}

function localBgConcat(parts) {
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
}

/**
 * Builds a looping animated WebP from single-frame WebPs (all the same size).
 * @param {{bytes: Uint8Array, durationMs: number}[]} frames
 * @param {number} width
 * @param {number} height
 * @returns {Blob}
 */
function localBgAnimatedWebp(frames, width, height) {
    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x10 | 0x02; // alpha + animation
    localBgU24(vp8x, 4, width - 1);
    localBgU24(vp8x, 7, height - 1);
    const anim = new Uint8Array(6); // transparent background, loop forever
    const parts = [localBgChunk('VP8X', vp8x), localBgChunk('ANIM', anim)];
    for (const f of frames) {
        const header = new Uint8Array(16);
        localBgU24(header, 6, width - 1);
        localBgU24(header, 9, height - 1);
        localBgU24(header, 12, Math.max(1, Math.min(0xffffff, Math.round(f.durationMs))));
        header[15] = 0x03; // don't blend with the previous frame, clear it after showing
        parts.push(localBgChunk('ANMF', localBgConcat([header, ...localBgWebpImageChunks(f.bytes)])));
    }
    const body = localBgConcat(parts);
    const riff = new Uint8Array(12);
    riff.set([0x52, 0x49, 0x46, 0x46]); // RIFF
    new DataView(riff.buffer).setUint32(4, body.length + 4, true);
    riff.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    return new Blob([riff, body], { type: 'image/webp' });
}

// --- public ---

/**
 * Removes the background of an image or video in the browser.
 * @param {Blob} input image (PNG, JPEG, WebP, GIF, APNG) or video (MP4, WebM)
 * @param {(text: string) => void} [onProgress]
 * @returns {Promise<Blob>} transparent PNG, or an animated WebP for animated images and videos
 */
function localRemoveBackground(input, onProgress = () => {}) {
    return localBgExclusive(async () => {
        const started = performance.now();
        const m = await localBgModel(onProgress);
        const type = await localBgSniffType(input);
        const blob = type && type !== input.type ? new Blob([input], { type }) : input;

        if (!(await localBgIsAnimated(blob))) {
            onProgress('Removing background…');
            const bitmap = await createImageBitmap(blob);
            try {
                const canvas = await localBgCutFrame(m, bitmap, bitmap.width, bitmap.height);
                const png = await canvas.convertToBlob({ type: 'image/png' });
                yccLocalLog('info', `Local cut-out took ${Math.round(performance.now() - started)} ms`);
                return png;
            } finally { bitmap.close(); }
        }

        const frames = [];
        let size = null;
        const onFrame = async (source, width, height, durationMs, i, count) => {
            onProgress(`Removing background: frame ${i + 1} of ${count}…`);
            if (!size) size = localBgFit(width, height, LOCAL_BG_MAX_ANIMATED_SIDE);
            const canvas = await localBgCutFrame(m, source, size.width, size.height);
            const webp = await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 });
            frames.push({ bytes: new Uint8Array(await webp.arrayBuffer()), durationMs });
        };
        if (blob.type.startsWith('video/')) await localBgEachVideoFrame(blob, onFrame);
        else await localBgEachImageFrame(blob, blob.type, onFrame);
        if (!frames.length) throw new Error('No frames could be read.');
        yccLocalLog('info', `Local cut-out of ${frames.length} frames took ${Math.round(performance.now() - started)} ms`);
        return localBgAnimatedWebp(frames, size.width, size.height);
    });
}
