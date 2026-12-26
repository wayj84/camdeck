/*! CamDeck, MIT. Includes video-rtc.js, Copyright (c) 2023 Alexey Khit, MIT (see LICENSE). */
(() => {
/**
 * VideoRTC v1.6.0 - Video player for go2rtc streaming application.
 *
 * All modern web technologies are supported in almost any browser except Apple Safari.
 *
 * Support:
 * - ECMAScript 2017 (ES8) = ES6 + async
 * - RTCPeerConnection for Safari iOS 11.0+
 * - IntersectionObserver for Safari iOS 12.2+
 * - ManagedMediaSource for Safari 17+
 *
 * Doesn't support:
 * - MediaSource for Safari iOS
 * - Customized built-in elements (extends HTMLVideoElement) because Safari
 * - Autoplay for WebRTC in Safari
 */
class VideoRTC extends HTMLElement {
    constructor() {
        super();

        this.DISCONNECT_TIMEOUT = 5000;
        this.RECONNECT_TIMEOUT = 15000;

        this.CODECS = [
            'avc1.640029',      // H.264 high 4.1 (Chromecast 1st and 2nd Gen)
            'avc1.64002A',      // H.264 high 4.2 (Chromecast 3rd Gen)
            'avc1.640033',      // H.264 high 5.1 (Chromecast with Google TV)
            'hvc1.1.6.L153.B0', // H.265 main 5.1 (Chromecast Ultra)
            'mp4a.40.2',        // AAC LC
            'mp4a.40.5',        // AAC HE
            'flac',             // FLAC (PCM compatible)
            'opus',             // OPUS Chrome, Firefox
        ];

        /**
         * [config] Supported modes (webrtc, webrtc/tcp, mse, hls, mp4, mjpeg).
         * @type {string}
         */
        this.mode = 'webrtc,mse,hls,mjpeg';

        /**
         * [Config] Requested medias (video, audio, microphone).
         * @type {string}
         */
        this.media = 'video,audio';

        /**
         * [config] Run stream when not displayed on the screen. Default `false`.
         * @type {boolean}
         */
        this.background = false;

        /**
         * [config] Run stream only when player in the viewport. Stop when user scroll out player.
         * Value is percentage of visibility from `0` (not visible) to `1` (full visible).
         * Default `0` - disable;
         * @type {number}
         */
        this.visibilityThreshold = 0;

        /**
         * [config] Run stream only when browser page on the screen. Stop when user change browser
         * tab or minimize browser windows.
         * @type {boolean}
         */
        this.visibilityCheck = true;

        /**
         * [config] WebRTC configuration
         * @type {RTCConfiguration}
         */
        this.pcConfig = {
            bundlePolicy: 'max-bundle',
            iceServers: [{urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302']}],
            sdpSemantics: 'unified-plan',  // important for Chromecast 1
        };

        /**
         * [info] WebSocket connection state. Values: CONNECTING, OPEN, CLOSED
         * @type {number}
         */
        this.wsState = WebSocket.CLOSED;

        /**
         * [info] WebRTC connection state.
         * @type {number}
         */
        this.pcState = WebSocket.CLOSED;

        /**
         * @type {HTMLVideoElement}
         */
        this.video = null;

        /**
         * @type {WebSocket}
         */
        this.ws = null;

        /**
         * @type {string|URL}
         */
        this.wsURL = '';

        /**
         * @type {RTCPeerConnection}
         */
        this.pc = null;

        /**
         * @type {number}
         */
        this.connectTS = 0;

        /**
         * @type {string}
         */
        this.mseCodecs = '';

        /**
         * [internal] Disconnect TimeoutID.
         * @type {number}
         */
        this.disconnectTID = 0;

        /**
         * [internal] Reconnect TimeoutID.
         * @type {number}
         */
        this.reconnectTID = 0;

        /**
         * [internal] Handler for receiving Binary from WebSocket.
         * @type {Function}
         */
        this.ondata = null;

        /**
         * [internal] Handlers list for receiving JSON from WebSocket.
         * @type {Object.<string,Function>}
         */
        this.onmessage = null;
    }

    /**
     * Set video source (WebSocket URL). Support relative path.
     * @param {string|URL} value
     */
    set src(value) {
        if (typeof value !== 'string') value = value.toString();
        if (value.startsWith('http')) {
            value = 'ws' + value.substring(4);
        } else if (value.startsWith('/')) {
            value = 'ws' + location.origin.substring(4) + value;
        }

        this.wsURL = value;

        this.onconnect();
    }

    /**
     * Play video. Support automute when autoplay blocked.
     * https://developer.chrome.com/blog/autoplay/
     */
    play() {
        this.video.play().catch(er => {
            // The HTML spec requires NotAllowedError when autoplay is blocked.
            // Some browsers (e.g. older Safari versions) may return AbortError,
            // which can also indicate interrupted playback or a source change.
            if (!this.video.muted && er.name === 'NotAllowedError') {
                this.video.muted = true;
                this.video.play().catch(er => {
                    console.warn(er);
                });
            } else {
                console.warn(er);
            }
        });
    }

    /**
     * Send message to server via WebSocket
     * @param {Object} value
     */
    send(value) {
        if (this.ws) this.ws.send(JSON.stringify(value));
    }

    /** @param {Function} isSupported */
    codecs(isSupported) {
        return this.CODECS
            .filter(codec => this.media.includes(codec.includes('vc1') ? 'video' : 'audio'))
            .filter(codec => isSupported(`video/mp4; codecs="${codec}"`)).join();
    }

    /**
     * `CustomElement`. Invoked each time the custom element is appended into a
     * document-connected element.
     */
    connectedCallback() {
        if (this.disconnectTID) {
            clearTimeout(this.disconnectTID);
            this.disconnectTID = 0;
        }

        // because video autopause on disconnected from DOM
        if (this.video) {
            const seek = this.video.seekable;
            if (seek.length > 0) {
                this.video.currentTime = seek.end(seek.length - 1);
            }
            this.play();
        } else {
            this.oninit();
        }

        this.onconnect();
    }

    /**
     * `CustomElement`. Invoked each time the custom element is disconnected from the
     * document's DOM.
     */
    disconnectedCallback() {
        if (this.background || this.disconnectTID) return;
        if (this.wsState === WebSocket.CLOSED && this.pcState === WebSocket.CLOSED) return;

        this.disconnectTID = setTimeout(() => {
            if (this.reconnectTID) {
                clearTimeout(this.reconnectTID);
                this.reconnectTID = 0;
            }

            this.disconnectTID = 0;

            this.ondisconnect();
        }, this.DISCONNECT_TIMEOUT);
    }

    /**
     * Creates child DOM elements. Called automatically once on `connectedCallback`.
     */
    oninit() {
        this.video = document.createElement('video');
        this.video.controls = true;
        this.video.playsInline = true;
        this.video.preload = 'auto';

        this.video.style.display = 'block'; // fix bottom margin 4px
        this.video.style.width = '100%';
        this.video.style.height = '100%';

        this.appendChild(this.video);

        this.video.addEventListener('error', () => {
            const err = this.video.error;
            // https://developer.mozilla.org/en-US/docs/Web/API/MediaError/code
            const MEDIA_ERRORS = {
                1: 'MEDIA_ERR_ABORTED',
                2: 'MEDIA_ERR_NETWORK',
                3: 'MEDIA_ERR_DECODE',
                4: 'MEDIA_ERR_SRC_NOT_SUPPORTED'
            };
            console.error('[VideoRTC] Video error:', {
                error: err ? MEDIA_ERRORS[err.code] : 'unknown',
                message: err ? err.message : 'unknown',
                codecs: this.mseCodecs || 'not set',
                readyState: this.video.readyState,
                networkState: this.video.networkState,
                currentTime: this.video.currentTime
            });
            if (this.ws) this.ws.close(); // run reconnect for broken MSE stream
        });

        // all Safari lies about supported audio codecs
        const m = window.navigator.userAgent.match(/Version\/(\d+).+Safari/);
        if (m) {
            // AAC from v13, FLAC from v14, OPUS - unsupported
            const skip = m[1] < '13' ? 'mp4a.40.2' : m[1] < '14' ? 'flac' : 'opus';
            this.CODECS.splice(this.CODECS.indexOf(skip));
        }

        if (this.background) return;

        if ('hidden' in document && this.visibilityCheck) {
            document.addEventListener('visibilitychange', () => {
                if (document.hidden) {
                    this.disconnectedCallback();
                } else if (this.isConnected) {
                    this.connectedCallback();
                }
            });
        }

        if ('IntersectionObserver' in window && this.visibilityThreshold) {
            const observer = new IntersectionObserver(entries => {
                entries.forEach(entry => {
                    if (!entry.isIntersecting) {
                        this.disconnectedCallback();
                    } else if (this.isConnected) {
                        this.connectedCallback();
                    }
                });
            }, {threshold: this.visibilityThreshold});
            observer.observe(this);
        }
    }

    /**
     * Connect to WebSocket. Called automatically on `connectedCallback`.
     * @return {boolean} true if the connection has started.
     */
    onconnect() {
        if (!this.isConnected || !this.wsURL || this.ws || this.pc) return false;

        // CLOSED or CONNECTING => CONNECTING
        this.wsState = WebSocket.CONNECTING;

        this.connectTS = Date.now();

        const ws = this.ws = new WebSocket(this.wsURL);
        ws.binaryType = 'arraybuffer';
        ws.addEventListener('open', () => {
            if (this.ws === ws) this.onopen();
        });
        ws.addEventListener('close', () => {
            if (this.ws === ws) this.onclose();
        });

        return true;
    }

    ondisconnect() {
        this.wsState = WebSocket.CLOSED;
        if (this.ws) {
            this.ws.close();
            this.ws = null;
        }

        this.pcState = WebSocket.CLOSED;
        if (this.pc) {
            this.pc.getSenders().forEach(sender => {
                if (sender.track) sender.track.stop();
            });
            this.pc.close();
            this.pc = null;
        }

        this.video.removeAttribute('src');
        this.video.srcObject = null;
    }

    /**
     * @returns {Array.<string>} of modes (mse, webrtc, etc.)
     */
    onopen() {
        // CONNECTING => OPEN
        this.wsState = WebSocket.OPEN;

        const ws = this.ws;
        ws.addEventListener('message', ev => {
            if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
            if (typeof ev.data === 'string') {
                const msg = JSON.parse(ev.data);
                for (const mode in this.onmessage) {
                    this.onmessage[mode](msg);
                }
            } else if (this.ondata) {
                this.ondata(ev.data);
            }
        });

        this.ondata = null;
        this.onmessage = {};

        const modes = [];

        if (this.mode.includes('mse') && ('MediaSource' in window || 'ManagedMediaSource' in window)) {
            modes.push('mse');
            this.onmse();
        } else if (this.mode.includes('hls') && this.video.canPlayType('application/vnd.apple.mpegurl')) {
            modes.push('hls');
            this.onhls();
        } else if (this.mode.includes('mp4')) {
            modes.push('mp4');
            this.onmp4();
        }

        if (this.mode.includes('webrtc') && 'RTCPeerConnection' in window) {
            modes.push('webrtc');
            this.onwebrtc();
        }

        if (this.mode.includes('mjpeg')) {
            if (modes.length) {
                this.onmessage['mjpeg'] = msg => {
                    if (msg.type !== 'error' || msg.value.indexOf(modes[0]) !== 0) return;
                    this.onmjpeg();
                };
            } else {
                modes.push('mjpeg');
                this.onmjpeg();
            }
        }

        return modes;
    }

    /**
     * @return {boolean} true if reconnection has started.
     */
    onclose() {
        if (this.wsState === WebSocket.CLOSED) return false;

        // A pending peer connection can no longer receive signaling.
        if (this.pc && this.pcState !== WebSocket.OPEN) {
            const pc = this.pc;
            this.pc = null;
            this.pcState = WebSocket.CLOSED;
            pc.getSenders().forEach(sender => {
                if (sender.track) sender.track.stop();
            });
            pc.close();
        }

        // CONNECTING, OPEN => CONNECTING
        this.wsState = WebSocket.CONNECTING;
        this.ws = null;

        // reconnect no more than once every X seconds
        const delay = Math.max(this.RECONNECT_TIMEOUT - (Date.now() - this.connectTS), 0);

        this.reconnectTID = setTimeout(() => {
            this.reconnectTID = 0;
            this.onconnect();
        }, delay);

        return true;
    }

    onmse() {
        const ws = this.ws;
        const active = () => this.ws === ws && ws.readyState === WebSocket.OPEN;
        const fail = e => {
            if (!active()) return;
            console.warn(e);
            ws.close();
        };
        const mse = new VideoMSE(this.video, {
            isActive: active,
            isCurrent: handler => this.ondata === handler,
            onOpen: () => this.send({type: 'mse', value: this.codecs(VideoMSE.isTypeSupported)}),
            onError: fail,
        });

        this.play();
        this.mseCodecs = '';

        this.onmessage['mse'] = msg => {
            // The server replies with the negotiated MP4 MIME type and codecs.
            if (msg.type !== 'mse' || !active() || !mse.isOpen) return;

            this.mseCodecs = msg.value;

            try {
                mse.addSourceBuffer(msg.value);
                this.ondata = mse.appendBuffer;
            } catch (e) {
                fail(e);
            }
        };
    }

    onwebrtc() {
        const pc = new RTCPeerConnection(this.pcConfig);

        pc.addEventListener('icecandidate', ev => {
            if (this.pc !== pc) return;
            if (ev.candidate && this.mode.includes('webrtc/tcp') && ev.candidate.protocol === 'udp') return;

            const candidate = ev.candidate ? ev.candidate.toJSON().candidate : '';
            this.send({type: 'webrtc/candidate', value: candidate});
        });

        pc.addEventListener('connectionstatechange', () => {
            if (this.pc !== pc) return;
            if (pc.connectionState === 'connected') {
                const tracks = pc.getTransceivers()
                    .filter(tr => tr.currentDirection === 'recvonly') // skip inactive
                    .map(tr => tr.receiver.track);
                /** @type {HTMLVideoElement} */
                const video2 = document.createElement('video');
                video2.addEventListener('loadeddata', () => {
                    if (this.pc === pc) this.onpcvideo(video2);
                    else video2.srcObject = null;
                }, {once: true});
                video2.srcObject = new MediaStream(tracks);
            } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
                // release the microphone, a new one is requested on reconnect
                pc.getSenders().forEach(sender => {
                    if (sender.track) sender.track.stop();
                });
                pc.close(); // stop next events

                this.pcState = WebSocket.CLOSED;
                this.pc = null;

                this.onconnect();
            }
        });

        this.onmessage['webrtc'] = msg => {
            switch (msg.type) {
                case 'webrtc/candidate':
                    if (this.mode.includes('webrtc/tcp') && msg.value.includes(' udp ')) return;

                    pc.addIceCandidate({candidate: msg.value, sdpMid: '0'}).catch(er => {
                        console.warn(er);
                    });
                    break;
                case 'webrtc/answer':
                    pc.setRemoteDescription({type: 'answer', sdp: msg.value}).catch(er => {
                        console.warn(er);
                    });
                    break;
                case 'error':
                    if (!msg.value.includes('webrtc/offer')) return;
                    pc.close();
            }
        };

        this.createOffer(pc).then(offer => {
            if (this.pc === pc && this.ws && this.ws.readyState === WebSocket.OPEN) {
                this.send({type: 'webrtc/offer', value: offer.sdp});
            }
        });

        this.pcState = WebSocket.CONNECTING;
        this.pc = pc;
    }

    /**
     * @param pc {RTCPeerConnection}
     * @return {Promise<RTCSessionDescriptionInit>}
     */
    async createOffer(pc) {
        try {
            if (this.media.includes('microphone')) {
                const media = await navigator.mediaDevices.getUserMedia({audio: true});
                media.getTracks().forEach(track => {
                    pc.addTransceiver(track, {direction: 'sendonly'});
                });
            }
        } catch (e) {
            console.warn(e);
        }

        for (const kind of ['video', 'audio']) {
            if (this.media.includes(kind)) {
                pc.addTransceiver(kind, {direction: 'recvonly'});
            }
        }

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        return offer;
    }

    /**
     * @param video2 {HTMLVideoElement}
     */
    onpcvideo(video2) {
        if (this.pc) {
            // Video+Audio > Video, H265 > H264, Video > Audio, WebRTC > MSE
            let rtcPriority = 0, msePriority = 0;

            /** @type {MediaStream} */
            const stream = video2.srcObject;
            if (stream.getVideoTracks().length > 0) {
                // not the best, but a pretty simple way to check a codec
                const isH265Supported = this.pc.remoteDescription.sdp.includes('H265/90000');
                rtcPriority += isH265Supported ? 0x240 : 0x220;
            }
            if (stream.getAudioTracks().length > 0) rtcPriority += 0x102;

            if (this.mseCodecs.includes('hvc1.')) msePriority += 0x230;
            if (this.mseCodecs.includes('avc1.')) msePriority += 0x210;
            if (this.mseCodecs.includes('mp4a.')) msePriority += 0x101;

            if (rtcPriority >= msePriority) {
                this.video.playbackRate = 1;
                this.video.srcObject = stream;
                this.play();

                this.pcState = WebSocket.OPEN;

                this.wsState = WebSocket.CLOSED;
                if (this.ws) {
                    this.ws.close();
                    this.ws = null;
                }
            } else {
                this.pcState = WebSocket.CLOSED;
                if (this.pc) {
                    this.pc.getSenders().forEach(sender => {
                        if (sender.track) sender.track.stop();
                    });
                    this.pc.close();
                    this.pc = null;
                }
            }
        }

        video2.srcObject = null;
    }

    onmjpeg() {
        this.ondata = data => {
            this.video.controls = false;
            this.video.poster = 'data:image/jpeg;base64,' + VideoRTC.btoa(data);
        };

        this.send({type: 'mjpeg'});
    }

    onhls() {
        this.onmessage['hls'] = msg => {
            if (msg.type !== 'hls') return;

            const url = 'http' + this.wsURL.substring(2, this.wsURL.indexOf('/ws')) + '/hls/';
            const playlist = msg.value.replace('hls/', url);
            this.video.src = 'data:application/vnd.apple.mpegurl;base64,' + btoa(playlist);
            this.play();
        };

        this.send({type: 'hls', value: this.codecs(type => this.video.canPlayType(type))});
    }

    onmp4() {
        /** @type {HTMLCanvasElement} **/
        const canvas = document.createElement('canvas');
        /** @type {CanvasRenderingContext2D} */
        let context;

        /** @type {HTMLVideoElement} */
        const video2 = document.createElement('video');
        video2.autoplay = true;
        video2.playsInline = true;
        video2.muted = true;

        video2.addEventListener('loadeddata', () => {
            if (!context) {
                canvas.width = video2.videoWidth;
                canvas.height = video2.videoHeight;
                context = canvas.getContext('2d');
            }

            context.drawImage(video2, 0, 0, canvas.width, canvas.height);

            this.video.controls = false;
            this.video.poster = canvas.toDataURL('image/jpeg');
        });

        this.ondata = data => {
            video2.src = 'data:video/mp4;base64,' + VideoRTC.btoa(data);
        };

        this.send({type: 'mp4', value: this.codecs(type => this.video.canPlayType(type))});
    }

    static btoa(buffer) {
        const bytes = new Uint8Array(buffer);
        const len = bytes.byteLength;
        let binary = '';
        for (let i = 0; i < len; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return window.btoa(binary);
    }
}

class VideoMSE {
    /**
     * Check whether the current browser supports a MIME type for MSE.
     * @param {string} mimeType
     * @returns {boolean}
     */
    static isTypeSupported(mimeType) {
        return (window.ManagedMediaSource || window.MediaSource).isTypeSupported(mimeType);
    }

    /**
     * @param {HTMLVideoElement} video
     * @param {object} callbacks
     * @param {() => boolean} callbacks.isActive
     * @param {(handler: (data: ArrayBuffer) => void) => boolean} callbacks.isCurrent
     * @param {() => void} callbacks.onOpen
     * @param {(error: unknown) => void} callbacks.onError
     * @param {number} [callbacks.maxPendingBytes=8388608]
     */
    constructor(video, {isActive, isCurrent, onOpen, onError, maxPendingBytes = 8 * 1024 * 1024}) {
        this.video = video;
        this.isActive = isActive;
        this.isCurrent = isCurrent;
        this.onError = onError;

        this.sourceBuffer = null;
        this.pending = [];
        this.pendingBytes = 0;
        this.maxPendingBytes = maxPendingBytes;
        this.retry = null;

        // ondata calls this as a plain function, so keep `this` bound to MSEPlayer.
        this.appendBuffer = this.appendBuffer.bind(this);

        const ua = window.navigator.userAgent;
        this.webkit = /AppleWebKit/.test(ua) && !/(Chrome|Chromium|Edg|OPR)\//.test(ua);

        /** @type {MediaSource} */
        let ms;

        if ('ManagedMediaSource' in window) {
            ms = new window.ManagedMediaSource();
            ms.addEventListener('sourceopen', () => {
                if (isActive()) onOpen();
            }, {once: true});

            video.disableRemotePlayback = true;
            video.srcObject = ms;
        } else {
            ms = new window.MediaSource();
            const url = URL.createObjectURL(ms);
            ms.addEventListener('sourceopen', () => {
                URL.revokeObjectURL(url);
                if (isActive()) onOpen();
            }, {once: true});

            video.src = url;
            video.srcObject = null;
        }

        this.mediaSource = ms;

        video.playbackRate = 1;
    }

    get isOpen() {
        return this.mediaSource.readyState === 'open';
    }

    /**
     * Add a source buffer for the negotiated stream MIME type.
     * @param {string} mimeType
     * @returns {SourceBuffer}
     */
    addSourceBuffer(mimeType) {
        const sb = this.mediaSource.addSourceBuffer(mimeType);
        // In segments mode, MSE uses timestamps from the fMP4 fragments.
        sb.mode = 'segments';
        this.sourceBuffer = sb;

        // Safari's native controls show a live label for an unbounded stream.
        if (this.webkit) this.mediaSource.duration = Infinity;

        // Asynchronous parser errors also require a fresh MSE session.
        sb.addEventListener('error', () => {
            // The MediaSource may already be closed after a parser error.
            if (this.isActive() && this.isCurrent(this.appendBuffer)) {
                this.onError('MSE SourceBuffer error');
            }
        });

        // Both appendBuffer() and remove() finish with updateend.
        sb.addEventListener('updateend', () => {
            // Another mode can replace the WebSocket data handler before updateend.
            if (!this.isActive() || !this.isOpen || sb.updating || !this.isCurrent(this.appendBuffer)) return;

            try {
                if (this.retry) {
                    const data = this.retry;
                    this.retry = null;
                    // Retry directly. The outer catch reconnects if it fails.
                    sb.appendBuffer(data);
                    return;
                }

                this.updatePlayback();

                if (sb.updating || !this.pending.length) return;

                // Batch queued fragments in one append, reusing the original
                // WebSocket buffer when there is only one.
                /** @type {ArrayBuffer|Uint8Array} */
                let data = this.pending[0];
                if (this.pending.length > 1) {
                    data = new Uint8Array(this.pendingBytes);
                    let offset = 0;
                    for (const fragment of this.pending) {
                        data.set(new Uint8Array(fragment), offset);
                        offset += fragment.byteLength;
                    }
                }

                this.pending = [];
                this.pendingBytes = 0;
                this.append(data);
            } catch (e) {
                this.onError(e);
            }
        });

        return sb;
    }

    /**
     * Append data to the source buffer for the negotiated stream.
     * @param {ArrayBuffer|Uint8Array} data
     */
    appendBuffer(data) {
        const sb = this.sourceBuffer;
        if (!sb) throw new Error('MSE SourceBuffer is not set');

        if (!this.isActive() || !this.isOpen || !data.byteLength) return;

        // SourceBuffer operations are asynchronous and cannot overlap.
        if (!sb.updating && !this.retry && !this.pending.length) {
            try {
                this.append(data);
            } catch (e) {
                this.onError(e);
            }
            return;
        }

        if (this.pendingBytes + data.byteLength > this.maxPendingBytes) {
            this.onError('MSE pending fragment limit exceeded');
            return;
        }

        this.pending.push(data);
        this.pendingBytes += data.byteLength;
    }

    /** @param {ArrayBuffer|Uint8Array} data */
    append(data) {
        const sb = this.sourceBuffer;
        try {
            sb.appendBuffer(data);
        } catch (e) {
            if (e.name !== 'QuotaExceededError') throw e;

            // Keep the same history margin as normal trimming, because
            // removal can extend to the next keyframe.
            const ranges = sb.buffered;
            const cutoff = this.video.currentTime - 15;
            if (!ranges.length || cutoff <= ranges.start(0)) throw e;

            // Removal is asynchronous. Retry from its updateend event.
            sb.remove(0, cutoff);
            this.retry = data;
        }
    }

    updatePlayback() {
        const sb = this.sourceBuffer;
        const ranges = sb.buffered;
        if (!ranges.length) return;

        const video = this.video;
        const start = ranges.start(0);
        const end = ranges.end(ranges.length - 1);
        // Keep 15 seconds behind the playhead and roughly 30 seconds from the
        // live edge during long pauses or lag. Removal can reach the next keyframe.
        const cutoff = Math.max(end - 30, Math.min(end, video.currentTime) - 15);
        // Trim in batches and let the next updateend resume appending.
        if (cutoff > start + 5) {
            sb.remove(start, cutoff);
            return;
        }

        this.mediaSource.setLiveSeekableRange(start, end);
        if (video.paused || video.seeking) return;

        // Recover to an actual buffered range, including after a timestamp gap.
        for (let i = 0; i < ranges.length; i++) {
            if (video.currentTime < ranges.start(i)) {
                video.currentTime = ranges.start(i);
                break;
            }
            if (video.currentTime < ranges.end(i)) break;
        }

        const gap = end - video.currentTime;

        // WebKit may stutter if playbackRate changes. Seek only when far behind.
        if (this.webkit) {
            if (gap > 5) {
                video.currentTime = Math.max(ranges.start(ranges.length - 1), end - 1);
            }
            return;
        }

        if (gap > 2) {
            video.playbackRate = 1.1;
        } else if (gap < 1) {
            video.playbackRate = 1;
        }
    }
}

const VERSION = '0.5.0';

const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.filter((k) => k !== null && k !== undefined && k !== false));
  return el;
};
const icon = (name) => h('ha-icon', { icon: name });
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '_');
const local = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

/* ---------------------------------------------------------------- player */

// Streams through the WebRTC Camera integration's signed go2rtc proxy.
// VideoRTC starts MSE and WebRTC together and upgrades to WebRTC if it
// connects, so a tunnel that blocks WebRTC simply stays on MSE.
class CamDeckPlayer extends VideoRTC {
  constructor() {
    super();
    this.visibilityThreshold = 0.05;
    this.RECONNECT_TIMEOUT = 8000;
    this.label = '';
    this.lastFrame = 0;
    this.lastTime = -1;
    this.restartedAt = Date.now();
    this.lastError = '';
  }

  oninit() {
    super.oninit();
    this.video.controls = false;
    this.video.muted = true;
    this.video.autoplay = true;
  }

  setSource(source) {
    const key = JSON.stringify(source);
    if (key === this.sourceKey) return;
    this.sourceKey = key;
    this.source = source;
    this.waitingSince = Date.now(); // unlike restartedAt, retries don't reset this
    if (this.video) this.restart();
  }

  restart() {
    clearTimeout(this.reconnectTID);
    this.reconnectTID = 0;
    this.restartedAt = Date.now();
    this.lastFrame = 0;
    this.lastTime = -1;
    this.label = '';
    this.video.removeAttribute('poster');
    this.ondisconnect();
    this.onconnect();
  }

  onconnect() {
    if (!this.isConnected || !this.source || !this.hass || this.ws || this.pc) return false;
    if (this.signing === this.sourceKey) return false;
    const key = (this.signing = this.sourceKey);
    this.restartedAt = Date.now();
    const path = '/api/webrtc/ws?' + new URLSearchParams(this.source);
    this.hass.callWS({ type: 'auth/sign_path', path }).then((data) => {
      if (this.signing === key) this.signing = null;
      if (key !== this.sourceKey) return;
      // HA returns the query decoded, which corrupts # and % in stream
      // addresses: keep our own encoding and take only the signature.
      const sig = data.path.match(/[?&](authSig=[^&]*)$/);
      const url = this.hass.hassUrl(path + (sig ? '&' + sig[1] : ''));
      this.wsURL = 'ws' + url.substring(4);
      super.onconnect();
    }).catch((err) => {
      if (this.signing === key) this.signing = null;
      this.lastError = (err && err.message) || String(err);
      setTimeout(() => this.onconnect(), 10000);
    });
    return true;
  }

  onopen() {
    const modes = super.onopen();
    this.onmessage.camdeck = (msg) => {
      if (msg.type === 'error') this.lastError = msg.value;
      else if (['mse', 'hls', 'mjpeg'].includes(msg.type)) this.label = msg.type.toUpperCase();
    };
    return modes;
  }

  onpcvideo(v) {
    super.onpcvideo(v);
    if (this.pcState === WebSocket.OPEN) this.label = 'WebRTC';
  }

  onmjpeg() {
    super.onmjpeg();
    const draw = this.ondata;
    this.ondata = (d) => { draw(d); this.lastFrame = Date.now(); };
    this.label = 'MJPEG';
  }

  get running() {
    return this.isConnected && !document.hidden &&
      (this.wsState !== WebSocket.CLOSED || this.pcState !== WebSocket.CLOSED);
  }

  // Called once a second by the card.
  tick() {
    if (!this.video) return;
    const now = Date.now();
    const t = this.video.currentTime;
    if (this.video.readyState >= 2 && t !== this.lastTime) {
      if (this.lastTime >= 0) this.lastFrame = now;
      this.lastTime = t;
    }
    if (this.running && now - Math.max(this.lastFrame, this.restartedAt) > 15000) this.restart();
  }

  get live() { return Date.now() - this.lastFrame < 4000; }

  grab(width) {
    const v = this.video;
    if (!v || !v.videoWidth || v.readyState < 2) return null;
    const c = document.createElement('canvas');
    c.width = Math.min(width, v.videoWidth);
    c.height = Math.round((c.width * v.videoHeight) / v.videoWidth);
    try {
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.7);
    } catch { return null; }
  }
}

/* --------------------------------------------------- finding the controls */

// Matched against the entities on the same device as the camera.
const TAPO = {
  hd: /^camera\..*_hd_stream$/,
  sd: /^camera\..*_sd_stream$/,
  left: /^button\..*_move_left$/,
  right: /^button\..*_move_right$/,
  up: /^button\..*_move_up$/,
  down: /^button\..*_move_down$/,
  angle: /^number\..*_movement_angle$/,
  preset: /^select\..*_move_to_preset$/,
  privacy: /^switch\..*_privacy$/,
};

// The video source and the camera that does the moving can be different.
function findControls(hass, cam) {
  const source = cam.ptz_entity || cam.entity;
  const reg = hass.entities || {};
  const entry = source && reg[source];
  const out = { platform: entry ? entry.platform : null, source };
  if (out.platform === 'tapo_control' && entry.device_id) {
    for (const e of Object.values(hass.entities)) {
      if (e.device_id !== entry.device_id) continue;
      for (const key in TAPO) if (!out[key] && TAPO[key].test(e.entity_id)) out[key] = e.entity_id;
    }
  }
  const video = cam.entity && reg[cam.entity];
  if (cam.ptz_entity && cam.entity && !(video && entry && video.device_id === entry.device_id)) {
    delete out.hd; // these streams belong to the control camera, not the chosen video
    delete out.sd;
  }
  Object.assign(out, cam.controls || {});
  if (cam.sd_entity) out.sd = cam.sd_entity;
  if (!out.hd || cam.sd_entity) out.hd = cam.entity;
  out.ptz = out.left && out.right ? 'buttons' : out.platform === 'onvif' ? 'onvif' : null;
  return out;
}

/* ------------------------------------------------------------------ card */

// Everything shows unless it is set to false.
const PARTS = {
  show_menu: 'Menu bar above an open camera',
  show_back: 'Back arrow',
  show_positions: 'Saved positions',
  show_edit: 'Save and edit position buttons',
  show_names: 'Camera names',
  show_status: 'Live status (WebRTC, MSE)',
};
const DEFAULT_FOV = 75;
const MIN_SHOW = 8000; // two busy cameras never swap faster than this
const TOUCH_PAUSE = 60000; // motion leaves you alone this long after a touch
const STUCK_AFTER = 120000; // some person sensors stay on for hours

class CamDeckCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
    this.players = new Map();
    this.thumbs = {};
    this.fov = {};
    this.zoom = { k: 1, x: 0, y: 0 };
    this.locked = local.get('camdeck_locked') === '1';
    this.muted = true;
    this.lastTouch = 0;
    for (const type of ['pointerdown', 'keydown']) {
      this.shadowRoot.addEventListener(type, () => { this.lastTouch = Date.now(); this.auto = null; }, true);
    }
  }

  static getStubConfig(hass) {
    const seen = new Set();
    const cameras = [];
    for (const id of Object.keys(hass.states).filter((e) => e.startsWith('camera.'))) {
      const entry = (hass.entities || {})[id] || {};
      if (!['tapo_control', 'onvif'].includes(entry.platform) || seen.has(entry.device_id)) continue;
      seen.add(entry.device_id);
      cameras.push({ entity: id });
    }
    if (!cameras.length) {
      const first = Object.keys(hass.states).find((e) => e.startsWith('camera.'));
      if (first) cameras.push({ entity: first });
    }
    return { cameras: cameras.slice(0, 6) };
  }

  static getConfigForm() {
    const text = { text: {} };
    const camera = { entity: { filter: { domain: 'camera' } } };
    return {
      schema: [
        {
          name: 'cameras',
          required: true,
          selector: {
            object: {
              multiple: true,
              label_field: 'name',
              description_field: 'entity',
              fields: {
                entity: { label: 'Video: camera', selector: camera },
                url: { label: 'Video: or a WebRTC/go2rtc stream name, or rtsp:// address', selector: text },
                ptz_entity: {
                  label: 'Pan and tilt: Tapo or ONVIF camera (blank uses the video camera)',
                  selector: { entity: { filter: [{ domain: 'camera', integration: 'tapo_control' }, { domain: 'camera', integration: 'onvif' }] } },
                },
                name: { label: 'Name', selector: text },
                sd_entity: { label: 'Low-quality camera entity (Tapo finds this itself)', selector: camera },
                sd_url: { label: 'Low-quality stream address', selector: text },
                motion_entity: {
                  label: 'Motion sensors that bring up this camera',
                  selector: { entity: { multiple: true, filter: { domain: 'binary_sensor' } } },
                },
                invert_pan: { label: 'Reverse left and right', selector: { boolean: {} } },
                invert_tilt: { label: 'Reverse up and down', selector: { boolean: {} } },
              },
            },
          },
        },
        { name: 'columns', selector: { number: { min: 1, max: 6, mode: 'box' } } },
        { name: 'start', selector: text },
        { name: 'active_entity', selector: { entity: { filter: { domain: ['input_select', 'select', 'input_text', 'sensor'] } } } },
        { name: 'motion_hold', default: 30, selector: { number: { min: 5, max: 600, mode: 'box', unit_of_measurement: 's' } } },
        { name: 'drag', default: true, selector: { boolean: {} } },
        { name: 'tap_to_center', default: true, selector: { boolean: {} } },
        {
          type: 'expandable', name: '', title: 'Show or hide', icon: 'mdi:eye', flatten: true,
          schema: Object.keys(PARTS).map((name) => ({ name, default: true, selector: { boolean: {} } })),
        },
      ],
      computeLabel: (s) => ({
        cameras: 'Cameras',
        columns: 'Most grid columns (blank fits the width)',
        start: 'Open on this camera (name; blank shows the grid)',
        active_entity: 'Helper that automations use to choose the camera',
        motion_hold: 'Stay on a camera after motion for',
        drag: 'Draw a line to pan and tilt',
        tap_to_center: 'Tap to centre',
        ...PARTS,
      })[s.name] || s.name,
    };
  }

  setConfig(config) {
    if (!config || !Array.isArray(config.cameras) || !config.cameras.length) {
      throw new Error('Add at least one camera');
    }
    this.cams = config.cameras.map((c, i) => {
      const cam = typeof c === 'string' ? (c.startsWith('camera.') ? { entity: c } : { url: c }) : { ...c };
      if (!cam.entity && !cam.url) throw new Error(`Camera ${i + 1} needs an entity or a url`);
      cam.motion = [].concat(cam.motion_entity || []);
      cam.id = slug(cam.ptz_entity || cam.entity || cam.name || `camera_${i + 1}`);
      return cam;
    });
    this.config = { drag: true, tap_to_center: true, ...config };
    const start = this.cams.find((c) => config.start && (c.name === config.start || c.entity === config.start));
    this.focus = this.cams.length === 1 ? this.cams[0] : start || null;
    this.auto = null;
    for (const p of this.players.values()) p.remove();
    this.players.clear();
    this.controls = null;
    if (this._hass) this.start();
  }

  set hass(hass) {
    const old = this._hass;
    this._hass = hass;
    for (const p of this.players.values()) p.hass = hass;
    if (!this.cams) return;
    if (!old || !this.controls) {
      const wanted = this.wanted();
      if (wanted !== undefined) this.focus = wanted;
      this.start();
      return;
    }
    if (old.entities !== hass.entities) {
      this.controls = new Map(this.cams.map((c) => [c, findControls(hass, c)]));
    }
    const changed = this.cams.some((c) => {
      const ctl = this.controls.get(c);
      return [c.entity, ctl.preset, ctl.privacy].some((e) => e && old.states[e] !== hass.states[e]);
    });
    if (changed || old.entities !== hass.entities) this.update();
    this.follow(old);
  }

  get hass() { return this._hass; }

  start() {
    this.controls = new Map(this.cams.map((c) => [c, findControls(this._hass, c)]));
    if (!this.loaded) {
      this.loaded = true;
      this.loadData('camdeck').then((d) => { this.fov = (d && d.fov) || {}; });
    }
    this.render();
  }

  /* --------------------------------------- choosing the camera by itself */

  // The camera named by the helper, null for the grid, undefined for neither.
  wanted() {
    const st = this.config.active_entity && this.state(this.config.active_entity);
    if (!st || this.cams.length < 2) return undefined;
    const want = st.state.trim().toLowerCase();
    if (['grid', 'all', 'none', 'off'].includes(want)) return null;
    return this.cams.find((c) => [c.name, c.entity, c.url, this.nameOf(c)]
      .some((n) => n && n.trim().toLowerCase() === want));
  }

  busy() {
    const v = this.focus && this.views.get(this.focus);
    return this.moving || !!this.calib || !!(v && v.form && !v.form.hidden);
  }

  follow(old) {
    if (this.cams.length < 2 || !this.isConnected) return;
    const id = this.config.active_entity;
    if (id && old.states[id] && this.state(id) && old.states[id].state !== this.state(id).state) {
      const cam = this.wanted();
      if (cam !== undefined && !this.busy()) {
        this.auto = null; // an automation's choice stays until it changes
        if (cam !== this.focus) this.open(cam);
      }
      return;
    }
    const now = Date.now();
    for (const cam of this.cams) {
      const fired = cam.motion.some((e) => old.states[e] && this.state(e) &&
        old.states[e].state === 'off' && this.state(e).state === 'on');
      if (!fired) continue;
      if (this.auto && this.auto.cam === cam) { this.auto.last = this.auto.fired = now; continue; }
      if (this.blocked(cam) || this.busy() || now - this.lastTouch < TOUCH_PAUSE) continue;
      if (this.auto ? now - this.auto.since < MIN_SHOW : this.focus === cam) continue;
      const back = this.auto ? this.auto.back : this.focus;
      this.open(cam);
      this.auto = { cam, back, since: now, fired: now, last: now };
      this.hud(`Motion at ${this.nameOf(cam)}`, 4000);
      return;
    }
  }

  checkReturn() {
    const a = this.auto;
    if (!a || this.busy()) return;
    const now = Date.now();
    // Real motion can outlast the hold time; a stuck sensor can't.
    if (now - a.fired < STUCK_AFTER && a.cam.motion.some((e) => (this.state(e) || {}).state === 'on')) a.last = now;
    if (now - a.last < (Number(this.config.motion_hold) || 30) * 1000) return;
    this.auto = null;
    this.open(a.back);
  }

  connectedCallback() {
    this.timer = setInterval(() => { this.tick(); if (this.views) this.checkReturn(); }, 1000);
    if (this.cams && this._hass) this.render();
  }

  disconnectedCallback() {
    clearInterval(this.timer);
    clearTimeout(this.tapTimer);
    clearTimeout(this.thumbTimer);
  }

  getCardSize() { return this.focus ? 8 : Math.ceil(this.cams.length / 2) * 4; }
  getGridOptions() { return { columns: 'full', min_columns: 6 }; }

  // Saved per Home Assistant user, so it follows you between devices.
  async loadData(key) {
    try {
      const r = await this._hass.callWS({ type: 'frontend/get_user_data', key });
      return r && r.value;
    } catch { return null; }
  }

  saveData(key, value) {
    return this._hass.callWS({ type: 'frontend/set_user_data', key, value }).catch(() => {});
  }

  /* ------------------------------------------------------------ helpers */

  shows(part) { return this.config[`show_${part}`] !== false; }

  nameOf(cam) {
    if (cam.name) return cam.name;
    const st = this._hass.states[cam.entity || cam.ptz_entity];
    const n = st && st.attributes.friendly_name;
    return n ? n.replace(/ (HD|SD) Stream$/i, '') : cam.entity || cam.url || 'Camera';
  }

  state(id) { return id ? this._hass.states[id] : undefined; }

  sourceFor(cam, hd) {
    const ctl = this.controls.get(cam);
    if (cam.url) return { url: hd ? cam.url : cam.sd_url || cam.url };
    return { entity: hd ? ctl.hd : ctl.sd || ctl.hd };
  }

  blocked(cam) {
    const ctl = this.controls.get(cam);
    const privacy = this.state(ctl.privacy);
    if (privacy && privacy.state === 'on') return 'privacy';
    if (cam.url) return null;
    const st = this.state(cam.entity);
    return !st || st.state === 'unavailable' ? 'offline' : null;
  }

  positions(cam) {
    if (cam.positions) return cam.positions.map((p) => ({ name: p.name, id: String(p.preset) }));
    const st = this.state(this.controls.get(cam).preset);
    // Names go back exactly as stored: some have trailing spaces.
    return st && st.state !== 'unavailable' ? (st.attributes.options || []).map((o) => ({ name: o, id: o })) : [];
  }

  playerFor(cam) {
    let p = this.players.get(cam);
    if (!p) {
      p = document.createElement('camdeck-player');
      p.hass = this._hass;
      this.players.set(cam, p);
    }
    return p;
  }

  /* ----------------------------------------------------------- rendering */

  render() {
    const root = this.shadowRoot;
    this.views = new Map();
    this.zoom = { k: 1, x: 0, y: 0 };
    this.calib = null;
    const body = this.focus ? this.renderFocus(this.focus) : this.renderGrid();
    root.replaceChildren(h('style', {}, STYLE), h('ha-card', {}, body));
    this.update();
  }

  renderFrame(cam, hd) {
    const v = {
      hd,
      still: h('img', { class: 'still', alt: '' }),
      holder: h('div', { class: 'holder' }),
      cover: h('div', { class: 'cover', hidden: true }),
      badge: h('span', { class: 'badge' }),
      name: h('span', { class: 'name' }),
    };
    v.still.addEventListener('error', () => v.still.classList.remove('on'));
    v.still.addEventListener('load', () => v.still.classList.add('on'));
    v.move = h('div', { class: 'move' }, v.still, v.holder);
    this.views.set(cam, v);
    return v;
  }

  renderGrid() {
    const cols = Number(this.config.columns); // at most this many; narrow screens get fewer
    const style = cols
      ? `grid-template-columns:repeat(auto-fit,minmax(max(min(100%,260px),calc((100% - ${(cols - 1) * 4}px)/${cols} - 0.1px)),1fr))`
      : '';
    return h('div', { class: 'grid', style }, ...this.cams.map((cam) => {
      const v = this.renderFrame(cam, false);
      return h('button', {
        class: 'tile', 'aria-label': `Open ${this.nameOf(cam)}`,
        onclick: () => this.open(cam),
      }, v.move, v.cover, (this.shows('names') || this.shows('status')) &&
        h('div', { class: 'caption' }, this.shows('names') && v.name, this.shows('status') && v.badge));
    }));
  }

  renderFocus(cam) {
    const v = this.renderFrame(cam, this.quality !== 'sd');
    const ctl = this.controls.get(cam);
    const btn = (ic, label, fn) => h('button', { class: 'tool', title: label, 'aria-label': label, onclick: fn }, icon(ic));
    const hasSd = cam.url ? !!cam.sd_url : !!ctl.sd;

    v.qual = hasSd && h('button', {
      class: 'tool text', title: 'Switch between high and low quality',
      onclick: () => { this.quality = this.quality === 'sd' ? 'hd' : 'sd'; v.hd = this.quality !== 'sd'; this.update(); },
    });
    v.lock = ctl.ptz && btn('', '', () => {
      this.locked = !this.locked;
      local.set('camdeck_locked', this.locked ? '1' : '0');
      this.update();
    });
    v.mute = btn('', '', () => { this.muted = !this.muted; this.update(); });
    v.reset = btn('mdi:magnify-minus-outline', 'Reset zoom', () => this.setZoom(1, 0, 0));
    v.reset.hidden = true;
    v.hud = h('div', { class: 'hud', role: 'status' });
    v.line = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    v.line.setAttribute('class', 'line');
    v.line.setAttribute('aria-hidden', 'true');
    v.line.innerHTML = '<path class="edge"/><path/><circle class="from" r="5"/><circle class="to" r="15"/><circle class="from dot" r="3"/>';
    v.stage = h('div', {
      class: 'stage', tabindex: 0,
      'aria-label': ctl.ptz ? 'Live view. Draw a line from the centre, tap, or use the arrow keys to turn the camera.' : 'Live view',
    }, v.move, v.line, v.cover, v.hud);
    this.bindStage(v.stage, cam);

    v.strip = h('div', { class: 'strip' });
    v.form = h('form', { class: 'form', hidden: true });
    this.manage = false;
    this.active = null;
    this.thumbs = {};
    this.loadData(`camdeck_thumbs_${cam.id}`).then((d) => {
      if (this.focus === cam && d) { this.thumbs = { ...d, ...this.thumbs }; this.renderStrip(cam); }
    });

    const back = this.cams.length > 1 && this.shows('back') && btn('mdi:arrow-left', 'All cameras', () => this.open(null));
    if (back && !this.shows('menu')) { back.classList.add('float'); v.stage.append(back); }
    return h('div', { class: 'focus' },
      this.shows('menu') && h('div', { class: 'bar' },
        back, this.shows('names') && v.name, this.shows('status') && v.badge, h('div', { class: 'tools' }, v.reset,
        ctl.ptz && this.config.tap_to_center && btn('mdi:crosshairs-gps', 'Calibrate tap to centre', () => this.calibrate(cam)),
        v.lock, v.qual, v.mute,
        btn('mdi:fullscreen', 'Full screen', () => this.fullscreen(cam)))),
      v.stage, v.strip, v.form);
  }

  open(cam) {
    clearTimeout(this.tapTimer);
    clearTimeout(this.thumbTimer);
    this.focus = cam;
    this.quality = 'hd';
    this.muted = true;
    this.render();
  }

  update() {
    if (!this.views) return;
    for (const [cam, v] of this.views) {
      v.name.textContent = this.nameOf(cam);
      const blocked = this.blocked(cam);
      const player = this.playerFor(cam);
      if (blocked !== v.blocked || !v.ready) {
        v.ready = true;
        v.blocked = blocked;
        v.cover.hidden = !blocked;
        v.cover.replaceChildren(...this.renderCover(cam, blocked));
        if (blocked) { player.remove(); v.still.classList.remove('on'); }
        else {
          // A stream that was closed has no picture yet: show the snapshot meanwhile.
          if (!player.live) { player.lastFrame = 0; player.lastTime = -1; player.waitingSince = Date.now(); }
          v.holder.append(player);
          this.refreshStill(cam, v);
        }
      }
      const source = this.sourceFor(cam, v.hd);
      if (player.sourceKey && player.sourceKey !== JSON.stringify(source)) {
        const last = player.grab(960);
        if (last) v.still.src = last;
      }
      player.setSource(source);
      if (player.video) player.video.muted = this.focus ? this.muted : true;
    }
    if (this.focus) {
      const v = this.views.get(this.focus);
      const setTool = (b, ic, label) => { b.replaceChildren(icon(ic)); b.title = label; b.setAttribute('aria-label', label); };
      if (v.lock) setTool(v.lock, this.locked ? 'mdi:lock' : 'mdi:lock-open-variant', this.locked ? 'Unlock camera movement' : 'Lock camera movement');
      setTool(v.mute, this.muted ? 'mdi:volume-off' : 'mdi:volume-high', this.muted ? 'Turn sound on' : 'Turn sound off');
      if (v.qual) v.qual.textContent = v.hd ? 'HD' : 'SD';
      v.stage.classList.toggle('static', !this.canMove(this.focus) && this.zoom.k === 1);
      this.renderStrip(this.focus);
    }
    this.tick();
  }

  renderCover(cam, why) {
    if (why === 'offline') return [icon('mdi:video-off-outline'), h('span', {}, 'Camera is offline')];
    if (why !== 'privacy') return [];
    const off = this.focus && h('button', {
      class: 'action',
      onclick: () => this.call('switch', 'turn_off', {}, this.controls.get(cam).privacy),
    }, 'Turn privacy off');
    return [icon('mdi:eye-off-outline'), h('span', {}, 'Privacy mode is on'), off].filter(Boolean);
  }

  refreshStill(cam, v) {
    const ctl = this.controls.get(cam);
    const st = this.state(ctl.sd || ctl.hd || cam.ptz_entity);
    const pic = st && st.attributes.entity_picture;
    v.stillAt = Date.now();
    if (pic) v.still.src = this._hass.hassUrl(`${pic}&t=${v.stillAt}`);
  }

  tick() {
    if (!this.views || !this.isConnected) return;
    for (const [cam, v] of this.views) {
      const p = this.players.get(cam);
      if (!p || v.blocked) { v.badge.textContent = ''; v.badge.className = 'badge'; continue; }
      p.tick();
      const live = p.live;
      v.holder.classList.toggle('on', live || p.lastFrame > 0);
      let text = '';
      if (live) text = p.label || 'Live';
      else if (p.lastFrame) text = `Last frame ${Math.round((Date.now() - p.lastFrame) / 1000)}s ago`;
      else text = Date.now() - p.waitingSince > 8000 ? 'Snapshots' : 'Connecting';
      v.badge.textContent = text;
      v.badge.title = live ? '' : p.lastError;
      v.badge.className = `badge ${live ? 'live' : 'wait'}`;
      if (!live && !p.lastFrame && !document.hidden && Date.now() - (v.stillAt || 0) > 5000) this.refreshStill(cam, v);
      if (v.stage && p.video && p.video.videoWidth) {
        v.stage.style.aspectRatio = `${p.video.videoWidth} / ${p.video.videoHeight}`;
      }
    }
  }

  hud(text, ms = 2500) {
    const v = this.focus && this.views.get(this.focus);
    if (!v) return;
    clearTimeout(this.hudTimer);
    v.hud.textContent = text;
    v.hud.classList.toggle('on', !!text);
    if (text && ms) this.hudTimer = setTimeout(() => v.hud.classList.remove('on'), ms);
  }

  fullscreen(cam) {
    const el = this; // not the view inside, which is rebuilt on every switch
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen().catch(() => {});
    else {
      const video = this.playerFor(cam).video; // iPhone only allows the video itself
      if (video && video.webkitEnterFullscreen) video.webkitEnterFullscreen();
    }
  }

  /* ----------------------------------------------------- saved positions */

  renderStrip(cam) {
    const v = this.views.get(cam);
    if (!v || !v.strip) return;
    if (!this.shows('positions')) { v.strip.hidden = true; return; }
    const ctl = this.controls.get(cam);
    const blocked = this.blocked(cam);
    const list = blocked ? [] : this.positions(cam);
    const canEdit = this.shows('edit') && ctl.platform === 'tapo_control' && !!ctl.preset && !cam.positions && !blocked;
    const key = JSON.stringify([list, canEdit, this.manage, this.active, this.confirming, this.moving, Object.values(this.thumbs).map((t) => t.at)]);
    if (key === v.stripKey) return;
    v.stripKey = key;
    v.strip.hidden = !list.length && !canEdit;

    const items = list.map((pos) => {
      const thumb = this.thumbs[pos.id];
      const label = pos.name.trim();
      const on = this.active === pos.id;
      return h('div', { class: 'pos' },
        h('button', {
          class: `go${on ? ' on' : ''}`, 'aria-pressed': String(on),
          onclick: () => this.goTo(cam, pos),
        },
        thumb ? h('img', { src: thumb.img, alt: '' }) : h('span', { class: 'blank' }, icon('mdi:cctv')),
        h('span', { class: 'label' }, label)),
        this.manage && h('button', {
          class: 'del',
          onclick: () => {
            if (this.confirming === pos.id) this.deletePosition(cam, pos);
            else { this.confirming = pos.id; this.renderStrip(cam); }
          },
        }, this.confirming === pos.id ? `Really delete?` : `Delete`));
    });
    if (canEdit) {
      items.push(h('div', { class: 'edit' },
        h('button', { class: 'action', onclick: () => this.askName(cam) }, icon('mdi:plus'), 'Save this position'),
        list.length > 0 && h('button', {
          class: 'action', onclick: () => { this.manage = !this.manage; this.confirming = null; this.renderStrip(cam); },
        }, icon(this.manage ? 'mdi:check' : 'mdi:pencil'), this.manage ? 'Done' : 'Edit')));
    }
    const scroll = v.strip.scrollLeft;
    if (!ctl.source) {
      v.strip.hidden = false;
      items.push(h('span', { class: 'hint' }, 'To move this camera, choose its pan and tilt camera in the card settings.'));
    }
    v.strip.replaceChildren(...items);
    v.strip.scrollLeft = scroll;
  }

  async goTo(cam, pos) {
    if (this.locked) { this.hud('Camera movement is locked'); return; }
    if (this.moving) { this.hud('Still moving'); return; }
    const ctl = this.controls.get(cam);
    this.moving = true;
    this.setZoom(1, 0, 0);
    this.hud(`Moving to ${pos.name.trim()}`);
    const ok = ctl.platform === 'onvif'
      ? await this.call('onvif', 'ptz', { move_mode: 'GotoPreset', preset: pos.id }, ctl.source)
      : await this.call('select', 'select_option', { option: pos.id }, ctl.preset);
    this.moving = false;
    if (!ok || this.focus !== cam) return;
    this.active = pos.id;
    this.renderStrip(cam);
    this.scheduleThumb(cam, pos.id, false);
  }

  // Wait for the motor and the stream delay before taking the picture.
  scheduleThumb(cam, id, force) {
    clearTimeout(this.thumbTimer);
    const old = this.thumbs[id];
    if (!force && old && Date.now() - old.at < 12 * 3600e3) return;
    this.thumbTimer = setTimeout(() => {
      if (this.focus !== cam || this.active !== id) return;
      const p = this.playerFor(cam);
      const img = p.live && p.grab(240);
      if (!img) return;
      this.thumbs[id] = { img, at: Date.now() };
      this.renderStrip(cam);
      this.saveData(`camdeck_thumbs_${cam.id}`, this.thumbs);
    }, force ? 300 : 8000);
  }

  askName(cam) {
    const v = this.views.get(cam);
    const input = h('input', { type: 'text', maxlength: 30, placeholder: 'e.g. Front gate', 'aria-label': 'Name for this position' });
    const error = h('span', { class: 'error', role: 'alert' });
    const close = () => { v.form.hidden = true; v.form.replaceChildren(); };
    v.form.replaceChildren(input,
      h('button', { class: 'action', type: 'submit' }, 'Save'),
      h('button', { class: 'action', type: 'button', onclick: close }, 'Cancel'), error);
    v.form.onsubmit = async (ev) => {
      ev.preventDefault();
      const name = input.value.trim();
      if (!name) { error.textContent = 'Type a name first'; return; }
      if (/^\d+$/.test(name)) { error.textContent = 'Tapo needs a name, not just a number'; return; }
      if (this.positions(cam).some((p) => p.name.trim() === name)) { error.textContent = 'That name is already used'; return; }
      if (!await this.call('tapo_control', 'save_preset', { name }, this.controls.get(cam).source)) return;
      close();
      this.active = name;
      this.hud(`Saved ${name}`);
      this.scheduleThumb(cam, name, true);
    };
    v.form.hidden = false;
    input.focus();
  }

  async deletePosition(cam, pos) {
    this.confirming = null;
    const saved = ((this.state(this.controls.get(cam).source) || { attributes: {} }).attributes.presets) || {};
    const id = Object.keys(saved).find((k) => saved[k] === pos.name);
    if (await this.call('tapo_control', 'delete_preset', { preset: id || pos.name }, this.controls.get(cam).source)) {
      delete this.thumbs[pos.id];
      this.saveData(`camdeck_thumbs_${cam.id}`, this.thumbs);
      this.hud(`Deleted ${pos.name.trim()}`);
    }
    this.renderStrip(cam);
  }

  /* -------------------------------------------------------------- moving */

  async call(domain, service, data, entity_id) {
    try {
      await this._hass.callService(domain, service, data, { entity_id });
      return true;
    } catch (err) {
      this.hud((err && err.message) || 'The camera did not respond', 5000);
      return false;
    }
  }

  canMove(cam) { return !this.locked && !this.blocked(cam) && !!this.controls.get(cam).ptz; }

  fovOf(cam) {
    const hf = Number(cam.fov) || this.fov[cam.id] || DEFAULT_FOV;
    const video = this.playerFor(cam).video;
    const ratio = video && video.videoWidth ? video.videoHeight / video.videoWidth : 9 / 16;
    return { h: hf, v: hf * ratio };
  }

  // Tapo accepts whole steps only (5 degrees by default).
  snap(cam, deg) {
    const ctl = this.controls.get(cam);
    if (ctl.ptz === 'onvif') return Math.round(deg);
    const a = ((this.state(ctl.angle) || {}).attributes) || {};
    const step = Number(a.step) || 5;
    const min = Number(a.min) || step;
    const size = Math.min(Math.round(Math.abs(deg) / step) * step, Number(a.max) || 120);
    return size < min ? 0 : Math.sign(deg) * size;
  }

  describe(pan, tilt) {
    return [pan && `${pan < 0 ? 'Left' : 'Right'} ${Math.abs(pan)}°`, tilt && `${tilt < 0 ? 'Down' : 'Up'} ${Math.abs(tilt)}°`]
      .filter(Boolean).join(', ');
  }

  // pan > 0 is right, tilt > 0 is up.
  async turn(cam, rawPan, rawTilt) {
    const pan = this.snap(cam, rawPan);
    const tilt = this.snap(cam, rawTilt);
    if (!pan && !tilt) return false;
    if (this.moving) { this.hud('Still moving'); return false; }
    this.moving = true;
    this.active = null;
    clearTimeout(this.thumbTimer);
    this.hud(this.describe(pan, tilt));
    const p = cam.invert_pan ? -pan : pan;
    const t = cam.invert_tilt ? -tilt : tilt;
    let ok = false;
    try {
      ok = this.controls.get(cam).ptz === 'onvif' ? await this.turnOnvif(cam, p, t) : await this.turnButtons(cam, p, t);
    } finally {
      this.moving = false;
    }
    if (this.focus === cam) this.renderStrip(cam);
    return ok;
  }

  async turnOnvif(cam, pan, tilt) {
    const f = this.fovOf(cam);
    let ok = true;
    for (const [axis, deg, neg, pos, span] of [['pan', pan, 'LEFT', 'RIGHT', f.h], ['tilt', tilt, 'DOWN', 'UP', f.v]]) {
      if (!deg) continue;
      ok = await this.call('onvif', 'ptz', {
        move_mode: 'RelativeMove', [axis]: deg < 0 ? neg : pos,
        distance: clamp(Number((Math.abs(deg) / span).toFixed(2)), 0.01, 1), speed: 1,
      }, this.controls.get(cam).source) && ok;
    }
    return ok;
  }

  async turnButtons(cam, pan, tilt) {
    const ctl = this.controls.get(cam);
    const before = this.state(ctl.angle);
    let current = before ? Number(before.state) : null;
    let ok = true;
    let first = true;
    for (const [deg, neg, pos] of [[pan, ctl.left, ctl.right], [tilt, ctl.down, ctl.up]]) {
      if (!deg) continue;
      const size = Math.abs(deg);
      if (!first) await sleep(800 + size * 20); // let the first motor finish
      first = false;
      if (ctl.angle && current !== size) {
        if (!await this.call('number', 'set_value', { value: size }, ctl.angle)) { ok = false; break; }
        current = size;
      }
      ok = await this.call('button', 'press', {}, deg < 0 ? neg : pos) && ok;
    }
    // Leave the integration's own move buttons working as they did before.
    if (before && Number.isFinite(Number(before.state)) && Number(before.state) !== current) {
      await this.call('number', 'set_value', { value: Number(before.state) }, ctl.angle);
    }
    return ok;
  }

  /* --------------------------------------------- drag, tap, pinch, wheel */

  setZoom(k, x, y) {
    const v = this.focus && this.views.get(this.focus);
    if (!v || !v.stage) return;
    const r = v.stage.getBoundingClientRect();
    k = clamp(k, 1, 6);
    this.zoom = { k, x: clamp(x, r.width * (1 - k), 0), y: clamp(y, r.height * (1 - k), 0) };
    v.move.style.transform = k === 1 ? '' : `translate(${this.zoom.x}px,${this.zoom.y}px) scale(${k})`;
    v.reset.hidden = k === 1;
    v.stage.classList.toggle('static', k === 1 && !this.canMove(this.focus));
  }

  zoomAt(k, px, py) {
    const z = this.zoom;
    const n = clamp(k, 1, 6);
    this.setZoom(n, px - ((px - z.x) * n) / z.k, py - ((py - z.y) * n) / z.k);
  }

  bindStage(stage, cam) {
    const pts = new Map();
    let drag = null;
    let pinch = null;
    let lastTap = 0;
    const move = () => this.views.get(cam).move;
    const at = (ev) => {
      const r = stage.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top, w: r.width, h: r.height };
    };
    stage.addEventListener('pointerdown', (ev) => {
      if (ev.button || ev.target.closest('.cover,.float')) return;
      stage.setPointerCapture(ev.pointerId);
      pts.set(ev.pointerId, at(ev));
      if (pts.size === 1) drag = { ...at(ev), zx: this.zoom.x, zy: this.zoom.y, moved: false };
      if (pts.size === 2) {
        drag = null;
        this.showLine(null);
        this.hud('', 0);
        const [a, b] = [...pts.values()];
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, k: this.zoom.k, zx: this.zoom.x, zy: this.zoom.y, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
      }
    });

    stage.addEventListener('pointermove', (ev) => {
      if (!pts.has(ev.pointerId)) return;
      const p = at(ev);
      pts.set(ev.pointerId, p);
      if (pinch && pts.size === 2) {
        const [a, b] = [...pts.values()];
        const k = clamp((pinch.k * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.d, 1, 6);
        const cx = (a.x + b.x) / 2;
        const cy = (a.y + b.y) / 2;
        this.setZoom(k, cx - ((pinch.cx - pinch.zx) * k) / pinch.k, cy - ((pinch.cy - pinch.zy) * k) / pinch.k);
        return;
      }
      if (!drag) return;
      const dx = p.x - drag.x;
      const dy = p.y - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 8) return;
      drag.moved = true;
      if (this.zoom.k > 1) { this.setZoom(this.zoom.k, drag.zx + dx, drag.zy + dy); return; }
      if (this.config.drag && this.locked && this.controls.get(cam).ptz) this.hud('Camera movement is locked');
      if (!this.config.drag || !this.canMove(cam) || this.calib) return;
      // The line always starts in the centre. Where it ends becomes the new centre.
      const f = this.fovOf(cam);
      const x = clamp(p.x, 0, p.w);
      const y = clamp(p.y, 0, p.h);
      drag.pan = (x / p.w - 0.5) * f.h;
      drag.tilt = (0.5 - y / p.h) * f.v;
      this.showLine(p.w / 2, p.h / 2, x, y);
      this.hud(this.describe(this.snap(cam, drag.pan), this.snap(cam, drag.tilt)) || 'Let go here to cancel', 0);
    });

    const end = (ev) => {
      if (!pts.delete(ev.pointerId)) return;
      if (pinch) { if (!pts.size) pinch = null; return; }
      const d = drag;
      drag = null;
      if (!d) return;
      if (d.moved) {
        if (this.zoom.k > 1 || d.pan === undefined) return;
        this.hud('', 0);
        const done = () => this.showLine(null);
        if (ev.type === 'pointerup') this.turn(cam, d.pan, d.tilt).then(done, done);
        else done();
        return;
      }
      if (ev.type !== 'pointerup') return;
      // Position inside the unzoomed picture, 0 to 1.
      const fx = (d.x - this.zoom.x) / this.zoom.k / d.w;
      const fy = (d.y - this.zoom.y) / this.zoom.k / d.h;
      if (this.calib) { this.calib(fx); return; }
      const now = Date.now();
      clearTimeout(this.tapTimer);
      if (now - lastTap < 300) {
        lastTap = 0;
        if (this.zoom.k > 1) this.setZoom(1, 0, 0);
        else this.zoomAt(2.5, d.x, d.y);
        return;
      }
      lastTap = now;
      if (!this.config.tap_to_center || !this.canMove(cam)) return;
      this.tapTimer = setTimeout(() => {
        const f = this.fovOf(cam);
        const pan = (fx - 0.5) * f.h;
        const tilt = (0.5 - fy) * f.v;
        if (this.snap(cam, pan) || this.snap(cam, tilt)) { this.setZoom(1, 0, 0); this.turn(cam, pan, tilt); }
      }, 310);
    };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);

    stage.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const p = at(ev);
      this.zoomAt(this.zoom.k * Math.exp(-ev.deltaY * 0.002), p.x, p.y);
    }, { passive: false });

    stage.addEventListener('keydown', (ev) => {
      const dir = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, 10], ArrowDown: [0, -10] }[ev.key];
      if (!dir || ev.target !== stage || !this.canMove(cam)) return;
      ev.preventDefault();
      this.turn(cam, ...dir);
    });
  }

  showLine(x1, y1, x2, y2) {
    const v = this.focus && this.views.get(this.focus);
    if (!v || !v.line) return;
    v.line.classList.toggle('on', x1 !== null);
    if (x1 === null) return;
    // Stop the line at the edge of the end ring.
    const len = Math.hypot(x2 - x1, y2 - y1) || 1;
    const k = Math.max(0, len - 15) / len;
    const d = `M${x1} ${y1}L${x1 + (x2 - x1) * k} ${y1 + (y2 - y1) * k}`;
    v.line.querySelectorAll('path').forEach((e) => e.setAttribute('d', d));
    v.line.querySelector('.from').setAttribute('transform', `translate(${x1} ${y1})`);
    v.line.querySelector('.to').setAttribute('transform', `translate(${x2} ${y2})`);
    v.line.querySelector('.dot').setAttribute('transform', `translate(${x2} ${y2})`);
  }

  // Two taps on the same object, 20 degrees apart, give the lens width.
  async calibrate(cam) {
    if (this.calib) { this.calib = null; this.hud('Calibration cancelled'); return; }
    if (!this.canMove(cam)) { this.hud('Unlock camera movement first'); return; }
    this.setZoom(1, 0, 0);
    const tap = () => new Promise((resolve) => { this.calib = resolve; });
    this.hud('Tap an object on the right side of the picture', 0);
    const x1 = await tap();
    this.calib = () => {};
    if (x1 < 0.5) { this.calib = null; this.hud('That was on the left side. Start again.', 4000); return; }
    if (!await this.turn(cam, 20, 0)) { this.calib = null; return; }
    this.hud('Turning', 0);
    await sleep(4000);
    if (this.focus !== cam || !this.calib) return;
    this.hud('Now tap the same object again', 0);
    const x2 = await tap();
    this.calib = null;
    const fov = Math.round(20 / (x1 - x2));
    await this.turn(cam, -20, 0);
    if (!(fov >= 30 && fov <= 140)) { this.hud('Those taps did not match up. Start again.', 5000); return; }
    this.fov = { ...((await this.loadData('camdeck')) || {}).fov, [cam.id]: fov };
    this.saveData('camdeck', { fov: this.fov });
    this.hud(`Calibrated: this lens sees ${fov}°`, 4000);
  }
}

const STYLE = `
:host{display:block}
[hidden]{display:none!important}
ha-card{overflow:hidden}
button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer}
button:focus-visible,.stage:focus-visible,input:focus-visible{outline:2px solid var(--primary-color);outline-offset:-2px}
.grid{display:grid;gap:4px;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr))}
.tile{position:relative;aspect-ratio:16/9;background:#000;overflow:hidden;display:block;width:100%}
.move,.holder,.still,.cover{position:absolute;inset:0;width:100%;height:100%}
.move{transform-origin:0 0}
.still{object-fit:contain;opacity:0}
.still.on{opacity:1}
.holder{opacity:0}
.holder.on{opacity:1}
camdeck-player{display:block;width:100%;height:100%}
video{object-fit:contain;pointer-events:none}
.tile .still,.tile video{object-fit:cover}
.caption{position:absolute;inset:auto 0 0;display:flex;align-items:center;gap:8px;padding:18px 10px 8px;color:#fff;background:linear-gradient(transparent,rgba(0,0,0,.75));font-size:14px;text-align:start}
.name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.badge{font-size:12px;white-space:nowrap;opacity:.85;display:inline-flex;align-items:center;gap:5px}
.badge:not(:empty)::before{content:"";width:7px;height:7px;border-radius:50%;box-sizing:border-box;border:1.5px solid currentColor}
.badge.live::before{background:#4caf50;border-color:#4caf50}
.caption .badge{margin-inline-start:auto}
.cover{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;background:#15181b;color:#c9ced3;font-size:14px;--mdc-icon-size:32px}
.focus{display:flex;flex-direction:column;background:var(--ha-card-background,var(--card-background-color,#fff));color:var(--primary-text-color)}
.bar{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:4px 8px;min-height:48px}
.bar .name{padding-inline:6px;font-size:16px;min-width:3em}
.tools{display:flex;gap:4px;margin-inline-start:auto}
.tool{width:40px;height:40px;flex:none;border-radius:50%;display:grid;place-items:center}
.tool.text{font-size:13px;font-weight:600}
.float{position:absolute;inset-block-start:10px;inset-inline-start:10px;background:rgba(0,0,0,.55);color:#fff}
.tool:not(.float):hover{background:color-mix(in srgb,currentColor 10%,transparent)}
.float:hover{background:rgba(0,0,0,.75)}
.stage{position:relative;aspect-ratio:16/9;background:#000;overflow:hidden;touch-action:none;cursor:crosshair;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
.line{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:0;transition:opacity .25s;fill:none;stroke:#fff;stroke-width:3;stroke-linecap:round;filter:drop-shadow(0 0 2px rgba(0,0,0,.8))}
.line.on{opacity:1}
.line .edge{stroke:rgba(0,0,0,.55);stroke-width:7}
.line .from{fill:#fff;stroke:none}
.stage.static{cursor:default;touch-action:pan-y}
.hud{position:absolute;inset-block-end:14px;left:50%;transform:translateX(-50%);max-width:90%;padding:7px 14px;border-radius:18px;background:rgba(0,0,0,.72);color:#fff;font-size:14px;opacity:0;transition:opacity .2s;pointer-events:none;text-align:center}
.hud.on{opacity:1}
.strip{display:flex;gap:8px;padding:10px;overflow-x:auto}
.pos{flex:none;width:124px;display:flex;flex-direction:column;gap:4px}
.go{display:block;width:100%;border-radius:8px;overflow:hidden;text-align:start;background:var(--secondary-background-color,#eee);box-shadow:inset 0 0 0 1px var(--divider-color,#ccc)}
.go.on{box-shadow:0 0 0 2px var(--primary-color)}
.go.on .label{font-weight:600}
.go img,.blank{display:grid;place-items:center;width:100%;aspect-ratio:16/9;object-fit:cover;opacity:1}
.blank{color:var(--secondary-text-color)}
.label{display:block;padding:6px 8px;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hint{color:var(--secondary-text-color);font-size:13px;padding:4px}
.edit{display:flex;flex-direction:column;gap:6px;justify-content:center;flex:none}
.action{display:inline-flex;align-items:center;gap:6px;padding:8px 12px;min-height:36px;border-radius:8px;font-size:13px;white-space:nowrap;box-shadow:inset 0 0 0 1px var(--divider-color,#999);--mdc-icon-size:18px}
.del{padding:8px;border-radius:8px;font-size:13px;color:var(--error-color,#db4437);box-shadow:inset 0 0 0 1px currentColor}
.form{display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:0 10px 12px}
.form input{font:inherit;font-size:16px;flex:1 1 160px;min-width:0;padding:8px 10px;border-radius:8px;border:1px solid var(--divider-color,#999);background:transparent;color:inherit}
.error{color:var(--error-color,#db4437);font-size:13px}
:host(:fullscreen){background:#000;overflow:auto}
:host(:fullscreen) ha-card,:host(:fullscreen) .focus{height:100%}
:host(:fullscreen) .stage{flex:1;min-height:0;aspect-ratio:auto!important}
@media (prefers-reduced-motion:reduce){.line,.hud{transition:none}}
`;

if (!customElements.get('camdeck-player')) customElements.define('camdeck-player', CamDeckPlayer);
if (!customElements.get('camdeck-card')) customElements.define('camdeck-card', CamDeckCard);
window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === 'camdeck-card')) {
  window.customCards.push({
    type: 'camdeck-card',
    name: 'CamDeck',
    description: 'Live cameras you aim by drawing a line, with picture buttons for saved positions',
    preview: false,
  });
}
console.info(`CamDeck ${VERSION}`);

})();
