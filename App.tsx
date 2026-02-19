import React, { useState, useEffect, useRef, useCallback } from 'react';
import * as faceapi from '@vladmandic/face-api';
import { AppState, TranscriptionItem, ApiKey, ToolState } from './types';
import { IRISSounds, generateUUID } from './utils/audio';
import { liveBackend, BackendEvent } from './iris-brain';
import { initializeBiometrics } from './utils/faces';
import VoiceVisualizer from './components/VoiceVisualizer';
import Settings from './components/Settings';
import ErrorOverlay from './components/ErrorOverlay';
import FaceAuthenticator from './components/FaceAuthenticator';
import LoadingScreen from './components/LoadingScreen';
import ActionPanel from './components/ActionPanel';
import ToolHud from './components/ToolHud';
import { GlobalErrorBoundary } from './components/GlobalErrorBoundary';
import { IrisStorage } from './storage/local';
import { GlobalStorage } from './storage/global';

const App: React.FC = () => {
  // UI State - Start in BOOTING
  const [appState, setAppState] = useState<AppState>(AppState.BOOTING);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [transcriptions, setTranscriptions] = useState<TranscriptionItem[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [showActions, setShowActions] = useState(false);
  const [bootStatus, setBootStatus] = useState("INITIALIZING...");
  const [activeTool, setActiveTool] = useState<ToolState>({ isActive: false, service: '', action: '', status: 'RUNNING' });
  
  // Data State
  const [referenceDescriptors, setReferenceDescriptors] = useState<faceapi.LabeledFaceDescriptors[]>([]);
  
  // Storage Integration
  const [apiKeys, setApiKeys] = useState<ApiKey[]>(() => IrisStorage.getApiKeys());
  const [soundsEnabled, setSoundsEnabled] = useState<boolean>(() => GlobalStorage.getPreferences().soundsEnabled);
  
  // Local Config
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [inputMode, setInputMode] = useState<'voice' | 'text'>('voice');
  const [textInput, setTextInput] = useState('');

  // Refs for DOM
  const videoRef = useRef<HTMLVideoElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const apiKeysRef = useRef<ApiKey[]>([]);

  // Sync refs & Storage
  useEffect(() => { 
    apiKeysRef.current = apiKeys; 
    IrisStorage.saveApiKeys(apiKeys);
  }, [apiKeys]);

  useEffect(() => { 
    IRISSounds.setEnabled(soundsEnabled);
    GlobalStorage.updatePreference('soundsEnabled', soundsEnabled);
  }, [soundsEnabled]);

  // --- SAFE BOOT SEQUENCE ---
  useEffect(() => {
    let mounted = true;
    const bootSystem = async () => {
      console.log("[BOOT] System Start");
      try {
        GlobalStorage.updateLastActive();

        // 0. Cloud Sync (Fail-Safe)
        setBootStatus("ESTABLISHING CLOUD UPLINK...");
        try {
            await IrisStorage.syncWithCloud();
        } catch (e) { 
            console.warn("[BOOT] Cloud sync skipped (Non-Fatal):", e); 
        }

        if (!mounted) return;

        // 1. Initialize Biometrics (Fail-Safe)
        try {
            const descriptors = await initializeBiometrics((status) => {
              if (mounted) setBootStatus(status);
            });
            if (mounted) setReferenceDescriptors(descriptors);
        } catch (bioError) {
            console.error("[BOOT] Biometrics Failed:", bioError);
            if (mounted) setBootStatus("BIOMETRICS OFFLINE (BYPASSING)...");
            // Do NOT crash the app, just continue with empty descriptors (Passcode Mode)
            await new Promise(r => setTimeout(r, 1000));
        }
        
        // 2. Safe Transition to Locked State
        if (mounted) {
             setBootStatus("SYSTEM READY");
             setTimeout(() => {
                if (mounted) {
                    console.log("[BOOT] Transitioning to LOCKED state");
                    setAppState(AppState.LOCKED);
                    try { IRISSounds.play('boot'); } catch(e) {}
                }
             }, 800);
        }

      } catch (err) {
        console.error("[BOOT] Critical Failure:", err);
        if (mounted) {
            // Only fatal if we can't even render the UI
            setErrorMessage("KERNEL PANIC: Unable to mount UI.");
            setAppState(AppState.ERROR);
        }
      }
    };

    if (appState === AppState.BOOTING) {
      bootSystem();
    }
    return () => { mounted = false; };
  }, []); 

  // Backend Subscription
  useEffect(() => {
    const unsubscribe = liveBackend.subscribe((event: BackendEvent) => {
      switch (event.type) {
        case 'STATE_CHANGE':
          // Prevent overriding critical states
          setAppState(prev => {
             if (prev === AppState.BOOTING || prev === AppState.LOCKED || prev === AppState.ERROR) {
                 return prev;
             }
             return event.payload;
          });
          break;
        case 'TRANSCRIPTION':
          if (event.payload.user || event.payload.ai) {
             setTranscriptions(prev => {
                const next = [...prev];
                if (event.payload.user) next.push({ type: 'user', text: event.payload.user, timestamp: Date.now() });
                if (event.payload.ai) next.push({ type: 'ai', text: event.payload.ai, timestamp: Date.now() });
                return next.slice(-50);
             });
             setTimeout(() => {
                 if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
             }, 100);
          }
          break;
        case 'TOOL_UPDATE':
           setActiveTool(event.payload);
           if (event.payload.status === 'RUNNING') {
               IRISSounds.play('notify');
           }
           break;
        case 'ERROR':
          // Handle Quota Exceeded Gracefully
          if (event.payload.includes("QUOTA") || event.payload.includes("429")) {
              setErrorMessage("NEURAL OVERLOAD (429): Rate limit exceeded. Cooldown engaged.");
          } else {
              setErrorMessage(event.payload);
          }
          setAppState(AppState.ERROR);
          IRISSounds.play('error');
          break;
      }
    });
    return () => unsubscribe();
  }, []);

  // --- HANDLERS ---
  const handleUnlock = () => {
      setAppState(AppState.IDLE);
      try { IRISSounds.play('boot'); } catch(e) {}
  };

  const getGeminiKey = () => {
      const storedKey = IrisStorage.getMasterKey();
      if (storedKey && storedKey.length > 5) return storedKey;

      let envKey = "";
      try { envKey = process.env.API_KEY || ""; } catch(e) {}
      if (envKey && envKey.length > 5 && envKey !== 'undefined') return envKey;
      
      return null;
  };

  const toggleMic = async () => {
      if (appState === AppState.IDLE) {
          const primaryKey = getGeminiKey();
          
          if (!primaryKey) {
              setErrorMessage("NO_NEURAL_KEY: Please configure 'Gemini API Key' in Settings.");
              setAppState(AppState.ERROR);
              return;
          }
          
          await liveBackend.connect(primaryKey, apiKeys);
      } else {
          liveBackend.disconnect();
      }
      IRISSounds.play('toggle');
  };

  const handleSendMessage = () => {
      if (!textInput.trim()) return;
      
      const primaryKey = getGeminiKey();
       if (!primaryKey) {
          setErrorMessage("NO_NEURAL_KEY: Please configure 'Gemini API Key' in Settings.");
          setAppState(AppState.ERROR);
          return;
      }

      liveBackend.sendText(textInput, primaryKey);
      setTextInput('');
      IRISSounds.play('click');
  };

  // --- HARDENED CAMERA LOGIC ---
  const startCamera = useCallback(async () => {
    if (!videoRef.current) return;
    try {
        console.log("[CAMERA] Requesting stream...");
        const stream = await navigator.mediaDevices.getUserMedia({ 
            video: { 
                width: { ideal: 640 }, 
                height: { ideal: 480 }, 
                facingMode: 'user' 
            } 
        });
        
        // Ensure component is still mounted before using stream
        if (!videoRef.current) {
            stream.getTracks().forEach(t => t.stop());
            return;
        }

        videoRef.current.srcObject = stream;
        // Fix for "black screen" - force play
        videoRef.current.onloadedmetadata = () => {
             videoRef.current?.play().catch(e => console.error("Play failed", e));
        };

    } catch (err) {
        console.error("[CAMERA] Init failed:", err);
        // Don't error out completely, just leave camera off
        setIsCameraActive(false);
    }
  }, []);

  const stopCamera = useCallback(() => {
      if (videoRef.current && videoRef.current.srcObject) {
          const stream = videoRef.current.srcObject as MediaStream;
          stream.getTracks().forEach(t => t.stop());
          videoRef.current.srcObject = null;
      }
  }, []);

  useEffect(() => {
      if (isCameraActive) {
          startCamera();
      } else {
          stopCamera();
      }
      return () => stopCamera();
  }, [isCameraActive, startCamera, stopCamera]);

  const captureFrame = useCallback((): string | null => {
      if (!videoRef.current) return null;
      const canvas = document.createElement('canvas');
      canvas.width = videoRef.current.videoWidth;
      canvas.height = videoRef.current.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(videoRef.current, 0, 0);
      // Returns base64 string without prefix for face-api
      return canvas.toDataURL('image/jpeg').split(',')[1];
  }, []);

  // Check if we fell through all render conditions
  const isMainInterface = appState === AppState.IDLE || appState === AppState.CONNECTING || appState === AppState.LISTENING || appState === AppState.THINKING || appState === AppState.SPEAKING;

  return (
    <GlobalErrorBoundary>
      <div className="relative w-full h-full bg-black overflow-hidden select-none text-slate-200 font-sans">
        
        {/* BACKGROUND VIDEO FEED */}
        <video 
            ref={videoRef} 
            autoPlay 
            playsInline 
            muted 
            className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-1000 ${isCameraActive ? 'opacity-40' : 'opacity-0'}`}
        />
        
        {/* AMBIENT LAYERS */}
        <div className="absolute inset-0 bg-gradient-to-b from-black/20 via-transparent to-black/80 pointer-events-none"></div>
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_center,_transparent_0%,_#000_120%)] pointer-events-none"></div>

        {/* LOADING SCREEN */}
        {appState === AppState.BOOTING && <LoadingScreen status={bootStatus} />}

        {/* AUTHENTICATION LAYER */}
        {appState === AppState.LOCKED && (
            <FaceAuthenticator 
                isCameraActive={isCameraActive}
                captureFrame={captureFrame}
                onRequestCamera={() => setIsCameraActive(true)}
                onAuthenticated={handleUnlock}
                onError={(msg) => { setErrorMessage(msg); setAppState(AppState.ERROR); }}
                referenceDescriptors={referenceDescriptors}
            />
        )}

        {/* MAIN INTERFACE (IDLE / CONNECTING / ACTIVE) */}
        {isMainInterface && (
            <div className="absolute inset-0 flex flex-col items-center justify-center animate-fadeIn">
                
                {/* JARVIS VISUALIZATION */}
                <div className="relative w-full max-w-3xl aspect-square max-h-[80vh] flex items-center justify-center">
                    <VoiceVisualizer 
                        isActive={appState !== AppState.IDLE}
                        isSpeaking={appState === AppState.SPEAKING}
                    />
                </div>

                {/* CONTROLS */}
                <div className="absolute bottom-12 flex flex-col items-center gap-6 z-50 w-full max-w-md px-4">
                    
                    {/* TRANSCRIPTION LOG */}
                    <div 
                        ref={scrollRef}
                        className="w-full h-32 overflow-y-auto custom-scrollbar flex flex-col gap-2 mask-linear-fade"
                    >
                        {transcriptions.map((t, i) => (
                            <div key={i} className={`text-[10px] font-mono uppercase tracking-wide ${t.type === 'ai' ? 'text-cyan-400 text-left' : 'text-slate-500 text-right'}`}>
                                <span className="opacity-50 mr-2">[{new Date(t.timestamp).toLocaleTimeString([], {hour12: false, hour: '2-digit', minute:'2-digit', second:'2-digit'})}]</span>
                                {t.text}
                            </div>
                        ))}
                    </div>

                    {/* INPUT AREA */}
                    <div className="flex items-center gap-4 w-full">
                        <button 
                            onClick={() => setShowSettings(true)}
                            className="p-3 rounded-full border border-slate-700 text-slate-500 hover:text-cyan-400 hover:border-cyan-500/50 transition-all bg-black/40 backdrop-blur-md"
                        >
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"></path><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path></svg>
                        </button>

                        <div className="flex-1 relative group">
                            <div className={`absolute -inset-0.5 bg-gradient-to-r from-cyan-500 to-blue-500 rounded-full blur opacity-20 group-hover:opacity-40 transition duration-1000 ${appState === AppState.LISTENING ? 'animate-pulse opacity-60' : ''}`}></div>
                            <div className="relative flex items-center bg-slate-900 rounded-full border border-slate-700 p-1">
                                {inputMode === 'text' ? (
                                    <>
                                        <input 
                                            ref={inputRef}
                                            type="text" 
                                            value={textInput}
                                            onChange={(e) => setTextInput(e.target.value)}
                                            onKeyDown={(e) => e.key === 'Enter' && handleSendMessage()}
                                            placeholder="ENTER COMMAND..." 
                                            className="bg-transparent border-none focus:ring-0 text-xs font-mono text-cyan-50 placeholder-slate-600 flex-1 px-4 uppercase tracking-wider"
                                        />
                                        <button onClick={handleSendMessage} className="p-2 bg-cyan-900/50 rounded-full text-cyan-400 hover:bg-cyan-500 hover:text-white transition-all">
                                            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M14 5l7 7m0 0l-7 7m7-7H3"></path></svg>
                                        </button>
                                    </>
                                ) : (
                                    <button 
                                        onClick={toggleMic}
                                        className={`w-full py-3 rounded-full font-orbitron text-xs tracking-[0.2em] uppercase transition-all flex items-center justify-center gap-3 ${appState === AppState.LISTENING || appState === AppState.SPEAKING ? 'bg-rose-500/10 text-rose-500 animate-pulse' : 'text-cyan-400 hover:bg-cyan-500/10'}`}
                                    >
                                        {appState === AppState.CONNECTING ? 'INITIALIZING UPLINK...' : (appState === AppState.LISTENING ? 'LISTENING...' : (appState === AppState.SPEAKING ? 'VOICE ACTIVE' : 'ACTIVATE VOICE'))}
                                    </button>
                                )}
                            </div>
                        </div>

                         <button 
                            onClick={() => setShowActions(true)}
                            className="p-3 rounded-full border border-slate-700 text-slate-500 hover:text-cyan-400 hover:border-cyan-500/50 transition-all bg-black/40 backdrop-blur-md"
                        >
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 6h16M4 12h16m-7 6h7"></path></svg>
                        </button>
                    </div>
                </div>
            </div>
        )}

        {/* OVERLAYS */}
        {errorMessage && (
            <ErrorOverlay 
                message={errorMessage} 
                onReset={() => { setErrorMessage(null); setAppState(AppState.IDLE); liveBackend.disconnect(); }}
                onOpenSettings={() => { setErrorMessage(null); setShowSettings(true); }}
            />
        )}

        {/* Fallback for unhandled states */}
        {!isMainInterface && appState !== AppState.BOOTING && appState !== AppState.LOCKED && !errorMessage && (
           <div className="absolute inset-0 flex items-center justify-center text-rose-500 font-mono text-sm">
             [SYSTEM_HALT] Unhandled State: {appState}
             <button onClick={() => setAppState(AppState.IDLE)} className="ml-4 border border-rose-500 px-2 py-1 hover:bg-rose-500 hover:text-white">RESET</button>
           </div>
        )}
        
        {showSettings && (
            <Settings 
                apiKeys={apiKeys} 
                onAddKey={(name, value) => setApiKeys(prev => [...prev, { id: generateUUID(), name, value, status: 'active' }])} 
                onRemoveKey={(id) => setApiKeys(prev => prev.filter(k => k.id !== id))} 
                onClose={() => setShowSettings(false)}
                soundsEnabled={soundsEnabled}
                onToggleSounds={() => setSoundsEnabled(!soundsEnabled)}
                isCameraActive={isCameraActive}
                onToggleCamera={() => setIsCameraActive(!isCameraActive)}
            />
        )}

        <ActionPanel isOpen={showActions} onClose={() => setShowActions(false)} />

        {/* TOOL HUD - VISUALIZES BACKEND OPERATIONS */}
        <ToolHud toolState={activeTool} />

      </div>
    </GlobalErrorBoundary>
  );
};

export default App;