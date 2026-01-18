
// State
let videoElement = document.getElementById('input-video');
const canvasElement = document.getElementById('output-canvas');
const canvasCtx = canvasElement.getContext('2d');
const inviteText = document.getElementById('invite-text');
const exitView = document.getElementById('exit-view');
const playAgainBtn = document.getElementById('play-again-btn');
const gameView = document.getElementById('game-view');

// Offscreen canvas for pixel analysis (performance)
const analysisCanvas = document.createElement('canvas');
const analysisCtx = analysisCanvas.getContext('2d', { willReadFrequently: true });
const ANALYSIS_WIDTH = 64;
const ANALYSIS_HEIGHT = 48;
analysisCanvas.width = ANALYSIS_WIDTH;
analysisCanvas.height = ANALYSIS_HEIGHT;

// Assets
const imgOuter = new Image();
const imgInner = new Image();
imgOuter.src = 'outer_wings_clean.png';
imgInner.src = 'inner_wings.png';

// State
let isGameRunning = true;
let simplex = new SimplexNoise();
let lastHandTime = Date.now();
let startTime = Date.now();
const HAND_TIMEOUT = 15000; // 15s
const CYCLE_DURATION = 60000; // 1 min

// Butterfly Agent
const butterfly = {
    x: window.innerWidth / 2,
    y: window.innerHeight / 2,
    vx: 0,
    vy: 0,
    width: 60, // Start default
    height: 60,
    angle: 0,
    flapPhase: 0,
    flapSpeed: 0.2,
    state: 'WANDER', // WANDER, HOVER_COLOR, LANDING, LANDED
    stateTimer: 0,
    targetX: null,
    targetY: null,
    landingTarget: null, // {x, y}
    cycleTimer: 0,
    lastBrightPos: { x: 0, y: 0 },
    ignoreHandUntil: 0 // Cooldown timestamp
};

// Analytics System
class AnalyticsRecorder {
    constructor() {
        this.sessionData = {
            startTime: new Date().toISOString(),
            frames: [], // Sampled movement data
            events: []  // State changes and interactions
        };
        this.lastState = null;
        this.frameCount = 0;
        this.sampleRate = 10; // Record every 10 frames
    }

    logFrame(butterfly) {
        this.frameCount++;

        // 1. Detect State Changes (Always log these)
        if (butterfly.state !== this.lastState) {
            this.logEvent('STATE_CHANGE', {
                from: this.lastState,
                to: butterfly.state,
                timestamp: Date.now()
            });
            this.lastState = butterfly.state;
        }

        // 2. Sample Movement Path
        if (this.frameCount % this.sampleRate === 0) {
            this.sessionData.frames.push({
                t: Date.now(),
                x: Math.round(butterfly.x),
                y: Math.round(butterfly.y),
                s: butterfly.state
            });
        }
    }

    logEvent(type, data) {
        this.sessionData.events.push({
            type: type,
            time: Date.now(),
            ...data
        });
    }

    downloadReport() {
        const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(this.sessionData, null, 2));
        const downloadAnchorNode = document.createElement('a');
        downloadAnchorNode.setAttribute("href", dataStr);
        downloadAnchorNode.setAttribute("download", "butterfly_analytics_" + Date.now() + ".json");
        document.body.appendChild(downloadAnchorNode); // required for firefox
        downloadAnchorNode.click();
        downloadAnchorNode.remove();
    }
}

const analytics = new AnalyticsRecorder();

// MediaPipe Hands
const hands = new Hands({
    locateFile: (file) => {
        return `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`;
    }
});
hands.setOptions({
    maxNumHands: 1,
    modelComplexity: 1,
    minDetectionConfidence: 0.3,
    minTrackingConfidence: 0.3
});

let handLandmarks = null;

hands.onResults((results) => {
    if (results.multiHandLandmarks && results.multiHandLandmarks.length > 0) {
        // Check for spread hand
        const landmarks = results.multiHandLandmarks[0];
        // We update handLandmarks always if found, logic deciders handle gestures
        handLandmarks = landmarks;
        lastHandTime = Date.now();
    } else {
        handLandmarks = null;
    }
});

function getHandScale(landmarks) {
    const wrist = landmarks[0];
    const middleMCP = landmarks[9];
    // Distance between wrist and middle finger knuckle
    return Math.sqrt(Math.pow(middleMCP.x - wrist.x, 2) + Math.pow(middleMCP.y - wrist.y, 2));
}

function isHandSpread(landmarks) {
    // Improved Heuristic: Ratio of Tip-Wrist Distance to Hand Scale

    // Scale reference: Wrist (0) to Middle Finger MCP (9) (The knuckle)
    const wrist = landmarks[0];
    const middleMCP = landmarks[9];
    const handScale = Math.sqrt(Math.pow(middleMCP.x - wrist.x, 2) + Math.pow(middleMCP.y - wrist.y, 2));

    // Protect against zero division
    if (handScale < 0.001) return false;

    // Tips: 4 (Thumb), 8 (Index), 12 (Middle), 16 (Ring), 20 (Pinky)
    const tips = [4, 8, 12, 16, 20];
    let totalDist = 0;

    tips.forEach(idx => {
        const p = landmarks[idx];
        const d = Math.sqrt(Math.pow(p.x - wrist.x, 2) + Math.pow(p.y - wrist.y, 2));
        totalDist += d;
    });

    const avgDist = totalDist / 5;

    // Ratio check
    const ratio = avgDist / handScale;

    return ratio > 1.3;
}

// Camera Setup
let camera;

function initCamera() {
    camera = new Camera(videoElement, {
        onFrame: async () => {
            // GUARD: Ensure video is ready
            if (!videoElement || videoElement.readyState < 2) return;
            await hands.send({ image: videoElement });
        },
        width: 1280,
        height: 720
    });
    camera.start();
}

// Logic Helpers
function rgbToHsl(r, g, b) {
    r /= 255, g /= 255, b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h, s, l = (max + min) / 2;

    if (max == min) {
        h = s = 0;
    } else {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
            case r: h = (g - b) / d + (g < b ? 6 : 0); break;
            case g: h = (b - r) / d + 2; break;
            case b: h = (r - g) / d + 4; break;
        }
        h /= 6;
    }
    return [h * 360, s, l];
}

function analyzeScene() {
    // GUARD: Ensure video is ready
    if (!videoElement || videoElement.readyState < 2) {
        return { brightestPixel: null, colorTarget: null };
    }

    analysisCtx.drawImage(videoElement, 0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT);
    const frame = analysisCtx.getImageData(0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT);
    const data = frame.data;

    let brightestPixel = { x: Math.random() * ANALYSIS_WIDTH, y: Math.random() * ANALYSIS_HEIGHT, val: -1 };
    let colorTarget = null;

    // Scan
    for (let y = 0; y < ANALYSIS_HEIGHT; y++) {
        for (let x = 0; x < ANALYSIS_WIDTH; x++) {
            const i = (y * ANALYSIS_WIDTH + x) * 4;
            const r = data[i];
            const g = data[i + 1];
            const b = data[i + 2];

            // Brightness
            const luma = 0.299 * r + 0.587 * g + 0.114 * b;
            if (luma > brightestPixel.val) {
                brightestPixel = { x, y, val: luma };
            }

            // Color Detection: Pink, Yellow, Red, Green, Purple
            if (!colorTarget && Math.random() < 0.01) { // Random sample optimization
                const [h, s, l] = rgbToHsl(r, g, b);
                if (s > 0.5 && l > 0.2 && l < 0.8) {
                    // Pink: 300-350, Red: 345-15, Yellow: 45-75, Green: 90-140, Purple: 260-300
                    if ((h > 300) || (h < 15) || (h > 45 && h < 75) || (h > 90 && h < 140) || (h > 260 && h < 300)) {
                        colorTarget = { x, y, type: 'color' };
                    }
                }
            }
        }
    }

    return { brightestPixel, colorTarget };
}

// Main Loop
function startLoop() {
    if (!videoElement) {
        videoElement = document.getElementById('input-video');
    }
    if (videoElement) {
        videoElement.play().catch(e => console.log("Play error:", e));
    }

    // Initialize Camera helper
    initCamera();

    // Resize handling
    window.addEventListener('resize', resizeCanvas);
    resizeCanvas();

    // Reset Timers on start
    startTime = Date.now();
    lastHandTime = Date.now();

    loop();
}

function resizeCanvas() {
    canvasElement.width = window.innerWidth;
    canvasElement.height = window.innerHeight;
}

function loop() {
    if (!isGameRunning) {
        requestAnimationFrame(loop);
        return;
    }

    // Analytics Logging
    analytics.logFrame(butterfly);

    // 1. Scene Analysis
    const analysis = analyzeScene();

    // Scale coords to screen
    const scaleX = window.innerWidth / ANALYSIS_WIDTH;
    const scaleY = window.innerHeight / ANALYSIS_HEIGHT;

    const mapX = (x) => window.innerWidth - (x * scaleX);
    const mapY = (y) => y * scaleY;

    function isPointing(landmarks) {
        // ORIGINAL HEURISTIC: Index extended, others curled.
        const wrist = landmarks[0];
        const dist3D = (p1, p2) => Math.hypot(p1.x - p2.x, p1.y - p2.y, p1.z - p2.z);

        const indexTip = landmarks[8];
        const wristToIndex = dist3D(indexTip, wrist);

        // Curled check for others
        const middleTip = landmarks[12];
        const ringTip = landmarks[16];
        const pinkyTip = landmarks[20];

        const wristToMid = dist3D(middleTip, wrist);
        const wristToRing = dist3D(ringTip, wrist);
        const wristToPinky = dist3D(pinkyTip, wrist);

        const maxCurled = Math.max(wristToMid, wristToRing, wristToPinky);

        // Pointing: Index is significantly longer than the others
        if (wristToIndex > maxCurled * 1.05) {
            return true;
        }
        return false;
    }

    // Check Hand (Priority 1)
    let isCoolingDown = false;
    // Cooldown check
    if (butterfly.ignoreHandUntil && Date.now() < butterfly.ignoreHandUntil) {
        // Ignoring hand...
        isCoolingDown = true;
        if (butterfly.state === 'LANDED') {
            butterfly.state = 'WANDER'; // Ensure we leave
        }
    } else if (handLandmarks) {
        // Logic: Check gestures
        let targetX, targetY;
        let validTarget = false;

        if (isPointing(handLandmarks)) {
            // Target Index Tip (8)
            targetX = (1 - handLandmarks[8].x) * window.innerWidth;
            targetY = handLandmarks[8].y * window.innerHeight;
            butterfly.landingLandmarkIndex = 8;
            validTarget = true;
        } else if (isHandSpread(handLandmarks)) {
            // Target Palm/Middle MCP (9)
            targetX = (1 - handLandmarks[9].x) * window.innerWidth;
            targetY = handLandmarks[9].y * window.innerHeight;
            butterfly.landingLandmarkIndex = 9;
            validTarget = true;
        }

        if (validTarget && butterfly.state !== 'LANDED') {
            butterfly.state = 'LANDING';
            butterfly.landingTarget = { x: targetX, y: targetY };
        } else if (!validTarget && (butterfly.state === 'LANDING')) {
            // Lost valid gesture while landing
            butterfly.state = 'WANDER';
        }

    } else {
        // No hand interaction
        if (butterfly.state === 'LANDED' || butterfly.state === 'LANDING') {
            // Hand lost
            butterfly.state = 'WANDER';
            butterfly.stateTimer = 0;
        }
    }

    // Process State
    const time = Date.now() * 0.001;

    switch (butterfly.state) {
        case 'LANDING':
            if (butterfly.landingTarget) {
                const dx = butterfly.landingTarget.x - butterfly.x;
                const dy = butterfly.landingTarget.y - butterfly.y;
                const dist = Math.sqrt(dx * dx + dy * dy);

                if (dist < 30) {
                    butterfly.state = 'LANDED';
                    butterfly.stateTimer = Date.now();
                } else {
                    butterfly.targetX = butterfly.landingTarget.x;
                    butterfly.targetY = butterfly.landingTarget.y;
                }
            }
            break;

        case 'LANDED':
            if (handLandmarks) {
                // Stick to specific landmark (Palm 9 or Index 8)
                const idx = butterfly.landingLandmarkIndex || 9;

                const handX = (1 - handLandmarks[idx].x) * window.innerWidth;
                const handY = handLandmarks[idx].y * window.innerHeight;
                butterfly.x = handX;
                butterfly.y = handY;

                // Timer - 3 SECONDS
                if (Date.now() - butterfly.stateTimer > 3000) {
                    // 3s elapsed, fly away
                    butterfly.state = 'WANDER';
                    // COOLDOWN: Ignore hand for 2 seconds
                    butterfly.ignoreHandUntil = Date.now() + 2000;
                }
            }
            break;

        case 'HOVER_COLOR':
            if (Date.now() - butterfly.stateTimer > 3000) {
                butterfly.state = 'WANDER';
            } else {
                // Circle around target
                if (butterfly.targetX) {
                    butterfly.targetX += Math.cos(time * 5) * 2;
                    butterfly.targetY += Math.sin(time * 5) * 2;
                }
            }
            break;

        case 'WANDER':
        default:
            // Force Random Wander if Cooling Down
            if (isCoolingDown) {
                const noiseX = simplex.noise2D(time * 0.5, 0) * window.innerWidth;
                const noiseY = simplex.noise2D(0, time * 0.5) * window.innerHeight;

                // Lerp towards noise
                butterfly.targetX += (noiseX - butterfly.targetX) * 0.02;
                butterfly.targetY += (noiseY - butterfly.targetY) * 0.02;

                break;
            }

            // Check for Color Attraction (Priority 2)
            if (analysis.colorTarget && Math.random() < 0.05) { // Occasional interest
                butterfly.state = 'HOVER_COLOR';
                butterfly.stateTimer = Date.now();
                butterfly.targetX = mapX(analysis.colorTarget.x);
                butterfly.targetY = mapY(analysis.colorTarget.y);
            } else {
                // Light Attraction (Priority 3)
                // Cycle Logic: Every minute, pick a new distinct bright target
                if (Date.now() - butterfly.cycleTimer > CYCLE_DURATION) {
                    butterfly.cycleTimer = Date.now();
                    butterfly.lastBrightPos = { x: butterfly.x, y: butterfly.y };
                }

                // Perlin noise movement
                const noiseX = simplex.noise2D(time * 0.5, 0) * window.innerWidth;
                const noiseY = simplex.noise2D(0, time * 0.5) * window.innerHeight;

                // Target brightest pixel
                if (analysis.brightestPixel) {
                    let bx = mapX(analysis.brightestPixel.x);
                    let by = mapY(analysis.brightestPixel.y);

                    butterfly.targetX = bx + simplex.noise2D(time, 10) * 150;
                    butterfly.targetY = by + simplex.noise2D(10, time) * 150;
                }
            }
            break;
    }

    // Physics Update
    if (butterfly.state !== 'LANDED') {
        const dx = (butterfly.targetX || butterfly.x) - butterfly.x;
        const dy = (butterfly.targetY || butterfly.y) - butterfly.y;

        // Output control
        const speed = butterfly.state === 'LANDING' ? 0.08 : 0.02; // Move faster to land

        butterfly.vx += dx * 0.001;
        butterfly.vy += dy * 0.001;

        // Drag
        butterfly.vx *= 0.95;
        butterfly.vy *= 0.95;

        // Add noise to velocity for "flutter"
        butterfly.vx += simplex.noise2D(time * 2, 0) * 0.5;
        butterfly.vy += simplex.noise2D(0, time * 2) * 0.5;

        butterfly.x += butterfly.vx;
        butterfly.y += butterfly.vy;

        // Angle points to velocity
        butterfly.angle = Math.atan2(butterfly.vy, butterfly.vx) + Math.PI / 2;

        // Wing Flap
        butterfly.flapPhase += butterfly.flapSpeed;
    } else {
        // Landed
        butterfly.vx = 0;
        butterfly.vy = 0;
        // Slow flap then stop
        const elapsed = (Date.now() - butterfly.stateTimer) / 1000;
        if (elapsed < 2) {
            butterfly.flapPhase += butterfly.flapSpeed * (1 - elapsed / 2);
        }
    }

    // Bounds Check
    if (butterfly.x < 0) butterfly.x = 0;
    if (butterfly.x > window.innerWidth) butterfly.x = window.innerWidth;
    if (butterfly.y < 0) butterfly.y = 0;
    if (butterfly.y > window.innerHeight) butterfly.y = window.innerHeight;

    // Draw
    drawButterfly();

    // Hand Scale Logic
    let targetSize = 60; // Default when wandering
    if (handLandmarks) {
        // Map hand scale to size
        const scale = getHandScale(handLandmarks);
        const minScale = 0.05;
        const maxScale = 0.20;

        let t = (scale - minScale) / (maxScale - minScale);
        if (t < 0) t = 0;
        if (t > 1) t = 1;

        targetSize = 40 + t * (80 - 40);
    }

    // Smooth Resize
    butterfly.width += (targetSize - butterfly.width) * 0.1;
    butterfly.height += (targetSize - butterfly.height) * 0.1;

    requestAnimationFrame(loop);
}

// לוגיקה להצגת טקסט ההזמנה (בדיקה כל 500 מילי-שנייה)
setInterval(() => {
    if (!isGameRunning) return;

    const now = Date.now();
    const elapsedSinceHand = now - lastHandTime;
    const elapsedSinceStart = now - startTime;

    // 1. תנאי להופעה ראשונה: אחרי 4 שניות מתחילת המשחק, למשך 4 שניות
    const showInitial = elapsedSinceStart >= 4000 && elapsedSinceStart <= 8000;

    // 2. תנאי להופעה חוזרת: אם לא זוהתה יד 15 שניות, להציג למשך 4 שניות
    // ההצגה תקרה בין השנייה ה-15 לשנייה ה-19 מרגע איבוד היד
    const showTimeout = elapsedSinceHand >= 15000 && elapsedSinceHand <= 19000;

    if (showInitial || showTimeout) {
        if (inviteText.style.display !== 'block') {
            inviteText.style.display = 'block';
        }
    } else {
        if (inviteText.style.display !== 'none') {
            inviteText.style.display = 'none';
        }
    }
}, 500);

function drawButterfly() {
    canvasCtx.clearRect(0, 0, canvasElement.width, canvasElement.height);

    canvasCtx.save();
    canvasCtx.translate(butterfly.x, butterfly.y);
    canvasCtx.rotate(butterfly.angle);

    // Flap scale
    const flap = Math.sin(butterfly.flapPhase);
    const wingScale = Math.abs(flap); // 0 to 1

    const size = butterfly.width;

    // Draw Inner
    canvasCtx.save();
    canvasCtx.scale(wingScale * 0.8 + 0.2, 1);
    canvasCtx.drawImage(imgInner, -size / 2, -size / 2, size, size);
    canvasCtx.restore();

    // Draw Outer
    canvasCtx.save();
    canvasCtx.scale(wingScale, 1);
    canvasCtx.drawImage(imgOuter, -size / 2, -size / 2, size, size);
    canvasCtx.restore();

    canvasCtx.restore();
}

// Exit Handling
window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        isGameRunning = false;
        videoElement.pause();
        // Trigger download immediately
        analytics.downloadReport();

        // Show exit screen 
        gameView.classList.add('hidden');
        exitView.classList.remove('hidden');
    }
});


playAgainBtn.addEventListener('click', () => {
    isGameRunning = true;
    exitView.classList.add('hidden');
    gameView.classList.remove('hidden');
    videoElement.play();
    lastHandTime = Date.now();
    startTime = Date.now();
    analytics.reset();
    loop();
});

// Init
startLoop();
