import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { RefreshCw, Camera, FlipHorizontal2, List, Layers, Tag, ScanLine } from 'lucide-react';
import config from '../config';
import { getClassMetadata, formatConfidence } from '../utils/detectionColors';
import SecurityService from '../utils/security';

const TECH_CLASSES = [
  'person', 'laptop', 'cell phone', 'mouse', 'keyboard', 'bottle', 'cup',
  'chair', 'tv', 'book', 'clock', 'scissors', 'backpack', 'handbag'
];

const isMobileDevice = () =>
  typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);

export default function WebcamDetection({ isBackendReady: parentBackendReady, onDetectionsChange }) {
  const [isStreaming, setIsStreaming] = useState(false);
  const [isSwitchingCamera, setIsSwitchingCamera] = useState(false);
  const [facingMode, setFacingMode] = useState(() => (isMobileDevice() ? 'environment' : 'user'));
  const [confidence, setConfidence] = useState(0.25);
  const [useBackend, setUseBackend] = useState(false);
  const [isMirrored, setIsMirrored] = useState(false);
  const [isModelLoaded, setIsModelLoaded] = useState(false);
  const [modelError, setModelError] = useState(null);
  const [loadProgress, setLoadProgress] = useState(0);
  const [detections, setDetections] = useState([]);
  const [modelMode, setModelMode] = useState('coco80');
  const [filterSpurious, setFilterSpurious] = useState(true);
  const [yoloPrompt, setYoloPrompt] = useState('smartphone, person, hand, cap, glasses');
  const [cameraError, setCameraError] = useState(null);
  const [stripView, setStripView] = useState('list'); // 'list', 'grouped', or 'instances'

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const offscreenCanvasRef = useRef(null);
  const workerRef = useRef(null);
  const animationFrameRef = useRef(null);
  const isProcessing = useRef(false);
  const streamRef = useRef(null);
  const letterboxRef = useRef({ scale: 1, padX: 0, padY: 0, vW: 640, vH: 640 });
  const [backendReady, setBackendReady] = useState(false);

  const ready = parentBackendReady !== undefined ? parentBackendReady : backendReady;

  // Notify parent dashboard whenever detections change
  useEffect(() => {
    if (onDetectionsChange) {
      onDetectionsChange(detections);
    }
  }, [detections, onDetectionsChange]);

  // Aggregate detections by class count for grouped view (e.g. Cars: 2, Bus: 1...)
  const groupedDetections = useMemo(() => {
    if (!detections || detections.length === 0) return [];

    const counts = {};
    const bestConf = {};
    detections.forEach((d) => {
      const meta = getClassMetadata(d.label);
      const cat = meta.displayLabel || d.label;
      counts[cat] = (counts[cat] || 0) + 1;
      bestConf[cat] = Math.max(bestConf[cat] || 0, d.confidence || 0);
    });

    const getPluralName = (name, count) => {
      if (count <= 1) return name;
      if (name.toLowerCase() === 'bus') return 'Buses';
      if (name.toLowerCase().endsWith('s')) return name;
      return `${name}s`;
    };

    return Object.keys(counts)
      .map((cat) => {
        const meta = getClassMetadata(cat.toLowerCase());
        const count = counts[cat];
        return {
          label: cat,
          pluralLabel: getPluralName(cat, count),
          count,
          bestConfidence: bestConf[cat],
          color: meta.color,
        };
      })
      .sort((a, b) => b.count - a.count || b.bestConfidence - a.bestConfidence);
  }, [detections]);

  // Sorted list-wise instances (highest confidence first)
  const sortedDetections = useMemo(() => {
    if (!detections || detections.length === 0) return [];
    return [...detections].sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
  }, [detections]);

  // Background health check
  useEffect(() => {
    const checkBackend = async () => {
      try {
        const res = await fetch(`${config.API_BASE_URL}/`);
        if (res.ok) setBackendReady(true);
      } catch {
        setBackendReady(false);
      }
    };
    checkBackend();
    const interval = setInterval(checkBackend, 5000);
    return () => clearInterval(interval);
  }, []);

  // Initialize Web Worker for client-side ONNX detection
  useEffect(() => {
    try {
      workerRef.current = new Worker(new URL('../workers/detection.worker.js', import.meta.url), {
        type: 'module'
      });

      workerRef.current.onmessage = (e) => {
        const { type, detections: workerDetections, error, progress } = e.data;
        if (type === 'LOADING_PROGRESS') {
          setLoadProgress(progress || 0);
        } else if (type === 'LOADED') {
          setIsModelLoaded(true);
          setModelError(null);
          setLoadProgress(100);
        } else if (type === 'RESULTS') {
          setDetections(workerDetections || []);
          isProcessing.current = false;
        } else if (type === 'LOAD_ERROR') {
          console.error("Worker load error:", error);
          setModelError(error || 'Failed to load ONNX Vision model');
          isProcessing.current = false;
        } else if (type === 'ERROR') {
          console.error("Worker detection error:", error);
          isProcessing.current = false;
        }
      };

      workerRef.current.onerror = (err) => {
        console.error("Worker runtime error:", err);
        setModelError(err?.message || 'ONNX worker failed to start');
        isProcessing.current = false;
      };

      workerRef.current.postMessage({ type: 'LOAD' });
    } catch (err) {
      console.warn("Could not initialize ONNX worker:", err);
    }

    return () => {
      if (workerRef.current) workerRef.current.terminate();
    };
  }, []);

  const stopCameraTracks = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  // Cleanup active camera tracks on unmount
  useEffect(() => {
    return () => {
      stopCameraTracks();
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
    };
  }, [stopCameraTracks]);

  const openCameraStream = useCallback(async (targetMode) => {
    setCameraError(null);

    if (!navigator?.mediaDevices?.getUserMedia) {
      const isInsecureRemote = !window.isSecureContext && window.location.hostname !== 'localhost';
      setCameraError({
        type: isInsecureRemote ? 'insecure_origin' : 'unsupported',
        message: isInsecureRemote
          ? 'Camera access is blocked because this page is served over plain HTTP on a network IP.'
          : 'Webcam mediaDevices API is not supported in this browser environment.'
      });
      return false;
    }

    // Release previous camera stream before requesting the opposite lens (required on mobile browsers)
    stopCameraTracks();
    isProcessing.current = false;

    const tryGetStream = async () => {
      const candidates = [
        { video: { facingMode: { exact: targetMode }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
        { video: { facingMode: { ideal: targetMode }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false },
        { video: { facingMode: { ideal: targetMode }, width: { ideal: 640 }, height: { ideal: 480 } }, audio: false },
        { video: true, audio: false }
      ];

      let lastErr = null;
      for (const constraints of candidates) {
        try {
          return await navigator.mediaDevices.getUserMedia(constraints);
        } catch (err) {
          lastErr = err;
          if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
            throw err;
          }
        }
      }
      throw lastErr;
    };

    try {
      const stream = await tryGetStream();
      streamRef.current = stream;

      // Sync active facingMode from track capabilities/settings when browser reports it
      const videoTrack = stream.getVideoTracks()[0];
      const trackFacing = videoTrack?.getSettings?.()?.facingMode;
      if (trackFacing === 'user' || trackFacing === 'environment') {
        setFacingMode(trackFacing);
        if (trackFacing === 'environment') {
          setIsMirrored(false);
        }
      } else if (targetMode === 'environment') {
        setIsMirrored(false);
      }

      if (videoRef.current) {
        const video = videoRef.current;
        video.srcObject = stream;
        video.onloadedmetadata = async () => {
          try {
            await video.play();
          } catch (playErr) {
            console.warn('Autoplay resume warning:', playErr);
          }
          setIsStreaming(true);
        };
      }
      return true;
    } catch (err) {
      console.error("Error accessing webcam: ", err);
      const isInsecureRemote = !window.isSecureContext && window.location.hostname !== 'localhost';
      if (isInsecureRemote) {
        setCameraError({
          type: 'insecure_origin',
          message: 'Camera access blocked: Mobile browsers require HTTPS or localhost for camera hardware permissions.'
        });
      } else if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        setCameraError({
          type: 'permission_denied',
          message: 'Camera permission was denied. Please allow camera access in your browser site settings.'
        });
      } else {
        setCameraError({
          type: 'generic',
          message: `Unable to access camera (${err?.message || 'Check camera connection and browser permissions'}).`
        });
      }
      setIsStreaming(false);
      return false;
    }
  }, [stopCameraTracks]);

  const startWebcam = async () => {
    await openCameraStream(facingMode);
  };

  const stopWebcam = () => {
    stopCameraTracks();
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
    }
    setIsStreaming(false);
    setDetections([]);
    setCameraError(null);
    isProcessing.current = false;
  };

  const handleFlipCamera = async () => {
    if (isSwitchingCamera) return;
    const nextMode = facingMode === 'environment' ? 'user' : 'environment';
    setFacingMode(nextMode);
    if (nextMode === 'environment') {
      setIsMirrored(false);
    }

    if (isStreaming) {
      setIsSwitchingCamera(true);
      setDetections([]);
      try {
        await openCameraStream(nextMode);
      } finally {
        setIsSwitchingCamera(false);
      }
    }
  };

  const detectFrame = useCallback(async () => {
    if (!videoRef.current || !isStreaming || isProcessing.current) return;
    if (!useBackend && (!isModelLoaded || !workerRef.current)) return;

    const video = videoRef.current;
    if (video.readyState < 2) return;
    const vW = video.videoWidth;
    const vH = video.videoHeight;
    if (!vW || !vH) return;

    isProcessing.current = true;

    // Aspect-ratio preserving letterbox for maximum YOLO accuracy (portrait & landscape safe)
    const scale = Math.min(640 / vW, 640 / vH);
    const scaledW = vW * scale;
    const scaledH = vH * scale;
    const padX = (640 - scaledW) / 2;
    const padY = (640 - scaledH) / 2;

    letterboxRef.current = { scale, padX, padY, vW, vH };

    if (!offscreenCanvasRef.current) {
      offscreenCanvasRef.current = document.createElement('canvas');
      offscreenCanvasRef.current.width = 640;
      offscreenCanvasRef.current.height = 640;
    }
    const canvas = offscreenCanvasRef.current;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    // Fill with neutral YOLO letterbox background
    ctx.fillStyle = '#727272';
    ctx.fillRect(0, 0, 640, 640);
    ctx.drawImage(video, padX, padY, scaledW, scaledH);

    if (useBackend) {
      canvas.toBlob(async (blob) => {
        if (!blob) {
          isProcessing.current = false;
          return;
        }
        const formData = new FormData();
        formData.append('file', blob, 'webcam.jpg');
        formData.append('confidence', confidence.toString());

        try {
          const response = await fetch(`${config.API_BASE_URL}${config.API_V1_STR}/predict`, {
            method: 'POST',
            headers: SecurityService.getSecureHeaders(),
            body: formData,
          });
          const result = await response.json();
          setDetections(result.objects || []);
        } catch (error) {
          console.error("Backend detection error:", error);
        } finally {
          isProcessing.current = false;
        }
      }, 'image/jpeg', 0.85);
    } else {
      try {
        const imageData = ctx.getImageData(0, 0, 640, 640);
        let allowed = null;
        if (modelMode === 'smart') {
          allowed = TECH_CLASSES;
        }
        workerRef.current.postMessage({
          type: 'DETECT',
          data: {
            buffer: imageData.data.buffer,
            threshold: confidence,
            iouThreshold: 0.35,
            options: {
              filterSpurious: filterSpurious,
              allowedClasses: allowed,
              yoloPrompt: modelMode === 'yoloworld' ? yoloPrompt : null
            }
          }
        }, [imageData.data.buffer]);
      } catch (err) {
        console.error('Frame extraction error:', err);
        isProcessing.current = false;
      }
    }
  }, [isStreaming, isModelLoaded, confidence, useBackend, modelMode, filterSpurious, yoloPrompt]);

  // Real-time animation loop
  useEffect(() => {
    let active = true;

    const loop = () => {
      if (!active) return;
      if (isStreaming && !isProcessing.current) {
        detectFrame();
      }
      animationFrameRef.current = requestAnimationFrame(loop);
    };

    if (isStreaming) {
      loop();
    }

    return () => {
      active = false;
      if (animationFrameRef.current) {
        cancelAnimationFrame(animationFrameRef.current);
      }
    };
  }, [isStreaming, detectFrame]);

  // Draw Bounding Boxes with Class Colors and Badges
  const drawBoundingBoxes = useCallback(() => {
    if (!canvasRef.current || !videoRef.current) return;

    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    const video = videoRef.current;

    const dpr = window.devicePixelRatio || 1;
    const rect = video.getBoundingClientRect();
    const dispW = rect.width || video.clientWidth;
    const dispH = rect.height || video.clientHeight;

    const vW = video.videoWidth || letterboxRef.current.vW || 640;
    const vH = video.videoHeight || letterboxRef.current.vH || 480;

    if (!dispW || !dispH || !vW || !vH) return;

    // High-DPI canvas scaling for razor sharp vector rendering matching video element
    canvas.width = Math.round(dispW * dpr);
    canvas.height = Math.round(dispH * dpr);
    canvas.style.width = `${dispW}px`;
    canvas.style.height = `${dispH}px`;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    ctx.clearRect(0, 0, dispW, dispH);

    // Compute exact rendered video sub-rectangle inside video container (matching object-fit: contain)
    const videoRatio = vW / vH;
    const elemRatio = dispW / dispH;

    let renderW = dispW;
    let renderH = dispH;
    let offsetX = 0;
    let offsetY = 0;

    if (Math.abs(videoRatio - elemRatio) > 0.01) {
      if (videoRatio > elemRatio) {
        renderW = dispW;
        renderH = dispW / videoRatio;
        offsetY = (dispH - renderH) / 2;
      } else {
        renderH = dispH;
        renderW = dispH * videoRatio;
        offsetX = (dispW - renderW) / 2;
      }
    }

    const { scale, padX, padY } = letterboxRef.current;
    const effScale = scale || Math.min(640 / vW, 640 / vH);
    const effPadX = padX !== undefined ? padX : (640 - vW * effScale) / 2;
    const effPadY = padY !== undefined ? padY : (640 - vH * effScale) / 2;

    const scaleX = renderW / vW;
    const scaleY = renderH / vH;

    detections.forEach((det) => {
      if (!det.bbox || det.bbox.length < 4) return;
      const [x, y, w, h] = det.bbox;

      // Extract original coordinates in original video space [0..vW, 0..vH]
      const origX = Math.max(0, Math.min(vW, (x - effPadX) / effScale));
      const origY = Math.max(0, Math.min(vH, (y - effPadY) / effScale));
      const origW = Math.min(vW - origX, Math.max(0, w / effScale));
      const origH = Math.min(vH - origY, Math.max(0, h / effScale));

      if (origW <= 2 || origH <= 2) return;

      // Map to exact pixel location on screen relative to visible video frame
      let scaledX;
      if (isMirrored) {
        scaledX = Math.round(renderW - (origX + origW) * scaleX + offsetX);
      } else {
        scaledX = Math.round(origX * scaleX + offsetX);
      }
      const scaledY = Math.round(origY * scaleY + offsetY);
      const scaledW = Math.round(origW * scaleX);
      const scaledH = Math.round(origH * scaleY);

      if (scaledW <= 4 || scaledH <= 4) return;

      const meta = getClassMetadata(det.label, det.confidence);

      // 1. Neon Cyber Bounding Box
      ctx.strokeStyle = meta.color;
      ctx.lineWidth = 2.4;
      ctx.shadowColor = meta.color;
      ctx.shadowBlur = 5;
      ctx.strokeRect(scaledX, scaledY, scaledW, scaledH);
      ctx.shadowBlur = 0;

      // 2. Cybernetic Corner Reticles (Target Lock HUD)
      const cornerLen = Math.min(10, Math.floor(scaledW / 4), Math.floor(scaledH / 4));
      if (cornerLen >= 4) {
        ctx.lineWidth = 3.2;
        ctx.beginPath();
        ctx.moveTo(scaledX, scaledY + cornerLen);
        ctx.lineTo(scaledX, scaledY);
        ctx.lineTo(scaledX + cornerLen, scaledY);
        ctx.moveTo(scaledX + scaledW - cornerLen, scaledY);
        ctx.lineTo(scaledX + scaledW, scaledY);
        ctx.lineTo(scaledX + scaledW, scaledY + cornerLen);
        ctx.moveTo(scaledX, scaledY + scaledH - cornerLen);
        ctx.lineTo(scaledX, scaledY + scaledH);
        ctx.lineTo(scaledX + cornerLen, scaledY + scaledH);
        ctx.moveTo(scaledX + scaledW - cornerLen, scaledY + scaledH);
        ctx.lineTo(scaledX + scaledW, scaledY + scaledH);
        ctx.lineTo(scaledX + scaledW, scaledY + scaledH - cornerLen);
        ctx.stroke();
      }

      // 3. Solid Label Badge (clamped within viewport bounds for mobile portrait screens)
      const confFormatted = formatConfidence(det.confidence);
      const badgeText = `${meta.displayLabel}: ${confFormatted}`;
      ctx.font = '600 12px "JetBrains Mono", Menlo, Consolas, monospace';
      const textWidth = ctx.measureText(badgeText).width;
      const badgeW = Math.round(textWidth + 14);
      const badgeH = 20;
      const badgeX = Math.max(2, Math.min(dispW - badgeW - 2, scaledX));
      const badgeY = scaledY >= badgeH + 3 ? scaledY - badgeH - 3 : Math.min(dispH - badgeH - 2, scaledY + 3);

      ctx.fillStyle = meta.bg;
      ctx.shadowColor = 'rgba(0,0,0,0.5)';
      ctx.shadowBlur = 4;
      ctx.fillRect(badgeX, badgeY, badgeW, badgeH);
      ctx.shadowBlur = 0;

      ctx.fillStyle = meta.text || '#000000';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, badgeX + 7, badgeY + badgeH / 2);
    });

    ctx.restore();
  }, [detections, isMirrored]);

  useEffect(() => {
    drawBoundingBoxes();
  }, [detections, drawBoundingBoxes]);

  useEffect(() => {
    window.addEventListener('resize', drawBoundingBoxes);
    return () => window.removeEventListener('resize', drawBoundingBoxes);
  }, [drawBoundingBoxes]);

  const activeCameraLabel = facingMode === 'environment' ? 'Back Camera' : 'Front Camera';
  const switchCameraTargetLabel = facingMode === 'environment' ? 'Switch to Front' : 'Switch to Back';

  return (
    <div className="detection-viewport-wrapper">
      {/* Controls Bar */}
      <div className="viewport-controls-bar">
        <div className="controls-left">
          {!isStreaming ? (
            <button type="button" className="ctrl-btn start-camera-btn" onClick={startWebcam}>
              <span className="rec-dot"></span> Start Camera Feed
            </button>
          ) : (
            <button type="button" className="ctrl-btn stop-camera-btn" onClick={stopWebcam}>
              Stop Feed
            </button>
          )}

          <button
            type="button"
            className={`ctrl-btn camera-switch-btn ${facingMode === 'environment' ? 'back-active' : 'front-active'}`}
            onClick={handleFlipCamera}
            disabled={isSwitchingCamera}
            title={`Active: ${activeCameraLabel}. Click to flip between Back and Front camera.`}
          >
            <RefreshCw size={15} className={isSwitchingCamera ? 'spin-icon' : ''} />
            <span>{isSwitchingCamera ? 'Switching...' : switchCameraTargetLabel}</span>
          </button>

          <div className="slider-box">
            <span className="slider-label">Conf: {confidence.toFixed(2)}</span>
            <input 
              type="range" 
              min="0.10" max="0.95" step="0.05" 
              value={confidence} 
              onChange={(e) => setConfidence(parseFloat(e.target.value))}
              className="ctrl-slider"
            />
          </div>

          {isStreaming && (
            <button
              type="button"
              className={`ctrl-btn flip-btn ${isMirrored ? 'active' : ''}`}
              onClick={() => setIsMirrored((prev) => !prev)}
              title="Mirror camera view horizontally"
            >
              <FlipHorizontal2 size={15} />
              <span>{isMirrored ? 'Mirrored' : 'Mirror'}</span>
            </button>
          )}
        </div>

        <div className="controls-right">
          <label className="toggle-label">
            <input 
              type="checkbox" 
              checked={useBackend} 
              onChange={(e) => setUseBackend(e.target.checked)}
              disabled={!ready}
            />
            <span>Backend Server</span>
          </label>

          <div className="engine-status-tag">
            <span className={`status-dot ${isStreaming ? 'online' : (isModelLoaded ? 'online' : 'loading')}`}></span>
            {isStreaming ? `${activeCameraLabel} Live` : isModelLoaded ? 'ONNX Standby' : 'Loading Engine...'}
          </div>
        </div>
      </div>

      {/* Target Architecture Toolbar */}
      <div className="architecture-toolbar">
        <div className="architecture-select-group">
          <span className="arch-label">Target Architecture:</span>
          <select
            value={modelMode}
            onChange={(e) => setModelMode(e.target.value)}
            className="arch-select"
          >
            <option value="coco80">COCO 80 Everyday Objects (All Mobile &amp; Outdoor)</option>
            <option value="smart">Smart Desk &amp; Gadgets (Office Focus)</option>
            <option value="yoloworld">YOLO-World Zero-Shot Prompting</option>
            <option value="openimages">OpenImages 600 Categories (Extended)</option>
          </select>
        </div>

        <label className="spurious-toggle">
          <input
            type="checkbox"
            checked={filterSpurious}
            onChange={(e) => setFilterSpurious(e.target.checked)}
          />
          <span>Suppress False Positives (Prevents Hallucinated Toys)</span>
        </label>
      </div>

      {modelMode === 'yoloworld' && (
        <div className="yolo-prompt-bar">
          <span className="yolo-prompt-label">Zero-Shot Classes:</span>
          <input
            type="text"
            value={yoloPrompt}
            onChange={(e) => setYoloPrompt(e.target.value)}
            placeholder="e.g. smartphone, person, hand, cap, mask"
            className="yolo-prompt-input"
          />
        </div>
      )}

      {/* Camera Security / Permission Guidance Banner */}
      {cameraError && (
        <div className="camera-security-banner">
          <div className="camera-security-header">
            <div className="camera-security-icon">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#F59E0B" strokeWidth="2">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <line x1="12" y1="17" x2="12.01" y2="17" />
              </svg>
            </div>
            <div className="camera-security-title-wrap">
              <h4>
                {cameraError.type === 'insecure_origin'
                  ? 'Browser Security Restriction (HTTP on Local IP)'
                  : cameraError.type === 'permission_denied'
                  ? 'Camera Permission Denied'
                  : 'Camera Access Notice'}
              </h4>
              <p className="camera-security-desc">{cameraError.message}</p>
            </div>
            <button 
              type="button"
              className="camera-security-close" 
              onClick={() => setCameraError(null)}
              aria-label="Dismiss alert"
            >
              ✕
            </button>
          </div>

          {cameraError.type === 'insecure_origin' && (
            <div className="camera-security-tips">
              <div className="security-tip-item">
                <span className="tip-badge">Fix 1 (Direct Click)</span>
                <span>
                  <strong>Laptop / PC Par Ho?</strong> Bas is link par click karo:{' '}
                  <a 
                    href={`http://localhost:${typeof window !== 'undefined' ? (window.location.port || '4173') : '4173'}${typeof window !== 'undefined' ? window.location.pathname : '/live'}`} 
                    className="security-link-btn"
                  >
                    Open on localhost:{typeof window !== 'undefined' ? (window.location.port || '4173') : '4173'} ↗
                  </a>
                  {' '}(Localhost par camera hamesha allowed hota hai).
                </span>
              </div>
              <div className="security-tip-item">
                <span className="tip-badge">Fix 2 (Mobile)</span>
                <span>
                  <strong>Phone par chalana hai?</strong> Phone Chrome me{' '}
                  <code className="security-code">chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>{' '}
                  khol kar <strong>Enabled</strong> karein,{' '}
                  <code className="security-code">{typeof window !== 'undefined' ? window.location.origin : 'http://10.22.50.64:4173'}</code> add karein aur <strong>Relaunch</strong> dabayein.
                </span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Main Video Viewport */}
      <div className={`viewport-screen ${isStreaming ? 'is-streaming' : ''}`}>
        {/* Cybernetic HUD 3D Corner Reticles */}
        <div className="hud-corner hud-top-left" />
        <div className="hud-corner hud-top-right" />
        <div className="hud-corner hud-bottom-left" />
        <div className="hud-corner hud-bottom-right" />
        <div className="hud-perspective-grid" />

        {/* Live Floating Camera HUD Controls (Quick Phone Flip + Count) */}
        {isStreaming && (
          <div className="live-hud-overlay-bar">
            <span className="hud-overlay-pill hud-lens-badge">
              <Camera size={13} />
              <span>{activeCameraLabel} • {detections.length} Detected</span>
            </span>
            <button
              type="button"
              className="hud-overlay-flip-btn"
              onClick={handleFlipCamera}
              disabled={isSwitchingCamera}
              aria-label="Flip between front and back camera"
            >
              <RefreshCw size={14} className={isSwitchingCamera ? 'spin-icon' : ''} />
              <span>Flip</span>
            </button>
          </div>
        )}

        {!isStreaming && (
          <div className="empty-viewport-state">
            <div className="camera-off-icon">
              <svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="#64748B" strokeWidth="1.5">
                <path d="M23 7l-7 5 7 5V7z" />
                <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
              </svg>
            </div>
            <p>
              Live camera offline ({activeCameraLabel} selected). Tap <strong>&quot;Start Camera Feed&quot;</strong> or switch Back/Front camera above.
            </p>
          </div>
        )}
        
        <div 
          className="feed-canvas-container" 
          style={{ 
            display: isStreaming ? 'inline-flex' : 'none',
            position: 'relative',
            maxWidth: '100%',
            lineHeight: 0
          }}
        >
          <video 
            ref={videoRef} 
            autoPlay 
            playsInline 
            muted
            onLoadedData={drawBoundingBoxes}
            onResize={drawBoundingBoxes}
            className="feed-img webcam-feed-video"
            style={{
              transform: isMirrored ? 'scaleX(-1)' : 'none',
              display: 'block'
            }}
          />
          <canvas ref={canvasRef} className="feed-canvas"></canvas>
        </div>
      </div>

      {/* Live Detected Objects List & Breakdown Panel */}
      {(isStreaming || detections.length > 0) && (
        <div className="active-detections-strip">
          <div className="strip-header-row">
            <div className="strip-title">
              Detected Objects List ({detections.length} Total • {groupedDetections.length} Classes)
            </div>
            <div className="strip-view-toggles">
              <button
                type="button"
                className={`strip-toggle-btn ${stripView === 'list' ? 'active' : ''}`}
                onClick={() => setStripView('list')}
              >
                <List size={12} /> List View
              </button>
              <button
                type="button"
                className={`strip-toggle-btn ${stripView === 'grouped' ? 'active' : ''}`}
                onClick={() => setStripView('grouped')}
              >
                <Layers size={12} /> Grouped ({groupedDetections.length})
              </button>
              <button
                type="button"
                className={`strip-toggle-btn ${stripView === 'instances' ? 'active' : ''}`}
                onClick={() => setStripView('instances')}
              >
                <Tag size={12} /> Badges ({detections.length})
              </button>
            </div>
          </div>

          {detections.length === 0 ? (
            <div className="live-scanning-empty-row">
              <ScanLine size={16} className="scan-pulse-icon" />
              <span>
                {modelError && !useBackend ? (
                  <>
                    AI Engine Error: {modelError}.{' '}
                    <button
                      type="button"
                      className="strip-toggle-btn active"
                      onClick={() => {
                        setModelError(null);
                        setLoadProgress(0);
                        workerRef.current?.postMessage({ type: 'LOAD' });
                      }}
                    >
                      Retry Engine
                    </button>
                    {ready && (
                      <>
                        {' '}or{' '}
                        <button
                          type="button"
                          className="strip-toggle-btn active"
                          onClick={() => setUseBackend(true)}
                        >
                          Use Cloud Server
                        </button>
                      </>
                    )}
                  </>
                ) : isModelLoaded || useBackend ? (
                  'Scanning camera feed... Point camera at objects (Person, Laptop, Phone, Car, Bottle, Chair, etc.)'
                ) : (
                  `Loading ONNX AI Vision Engine (${loadProgress}%)...`
                )}
              </span>
            </div>
          ) : stripView === 'list' ? (
            <div className="detected-objects-listview" role="list" aria-label="Live detected objects">
              {sortedDetections.map((det, idx) => {
                const meta = getClassMetadata(det.label, det.confidence);
                const confPct = Math.round((det.confidence || 0) * 1000) / 10;
                return (
                  <div key={`${det.label}-${idx}`} className="detected-list-row" role="listitem">
                    <div className="detected-row-left">
                      <span className="detected-row-index">#{idx + 1}</span>
                      <span className="chip-dot" style={{ backgroundColor: meta.color }}></span>
                      <span className="detected-row-name">{meta.displayLabel}</span>
                    </div>
                    <div className="detected-row-right">
                      <div className="detected-conf-track" aria-hidden="true">
                        <div
                          className="detected-conf-fill"
                          style={{ width: `${Math.min(100, confPct)}%`, backgroundColor: meta.color }}
                        />
                      </div>
                      <span className="detected-row-conf" style={{ color: meta.color }}>
                        {formatConfidence(det.confidence)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : stripView === 'grouped' ? (
            <div className="strip-pills">
              {groupedDetections.map((item, idx) => (
                <span
                  key={idx}
                  className="det-chip det-chip-grouped"
                  style={{ borderColor: item.color, color: item.color }}
                >
                  <span className="chip-dot" style={{ backgroundColor: item.color }}></span>
                  <span className="chip-grouped-label">{item.pluralLabel}</span>
                  <span className="chip-qty-pill" style={{ backgroundColor: item.color }}>
                    {item.count}
                  </span>
                </span>
              ))}
            </div>
          ) : (
            <div className="strip-pills">
              {sortedDetections.map((det, idx) => {
                const meta = getClassMetadata(det.label, det.confidence);
                return (
                  <span
                    key={idx}
                    className="det-chip"
                    style={{ borderColor: meta.color, color: meta.color }}
                  >
                    <span className="chip-dot" style={{ backgroundColor: meta.color }}></span>
                    {meta.displayLabel}: {formatConfidence(det.confidence)}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
