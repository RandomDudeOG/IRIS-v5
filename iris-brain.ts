
import { GoogleGenAI, LiveServerMessage, Modality, FunctionDeclaration, Type } from '@google/genai';
import { decodeBase64, decodeAudioData, createPcmBlob, IRISSounds } from './utils/audio';
import { ApiKey, AppState, ToolState } from './types';
import { DriveClient } from './storage/drive';
import { Gatekeeper } from './utils/gemini-gatekeeper';

export type BackendEvent = 
  | { type: 'STATE_CHANGE', payload: AppState }
  | { type: 'TRANSCRIPTION', payload: { user?: string; ai?: string } }
  | { type: 'ERROR', payload: string }
  | { type: 'AUDIO_LEVEL', payload: number }
  | { type: 'TOOL_UPDATE', payload: ToolState };

type BackendListener = (event: BackendEvent) => void;

// --- TOOL DEFINITIONS ---
const EXTERNAL_SERVICE_TOOL: FunctionDeclaration = {
  name: 'execute_service_action',
  description: 'Execute an action on an external service (e.g. Spotify, Hue, HomeAssistant) using the users connected API keys. Use this when the user asks to perform an action on a third party service.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      service_name: { type: Type.STRING, description: 'The name of the service (case-insensitive, e.g. "Spotify")' },
      action: { type: Type.STRING, description: 'The action to perform (e.g., "play_music", "turn_on_lights")' },
      parameters: { type: Type.STRING, description: 'JSON string of additional parameters needed for the action' }
    },
    required: ['service_name', 'action']
  }
};

const CREATE_FILE_TOOL: FunctionDeclaration = { name: 'create_file', description: 'Create file', parameters: { type: Type.OBJECT, properties: { filename: {type:Type.STRING}, content:{type:Type.STRING}, mime_type:{type:Type.STRING}}, required: ['filename','content']} };
const SEND_EMAIL_TOOL: FunctionDeclaration = { name: 'send_email', description: 'Send email', parameters: { type: Type.OBJECT, properties: { to: {type:Type.STRING}, subject:{type:Type.STRING}, body:{type:Type.STRING}}, required: ['to','subject','body']} };
const UPDATE_SHEET_TOOL: FunctionDeclaration = { name: 'update_sheet', description: 'Update sheet', parameters: { type: Type.OBJECT, properties: { spreadsheetId: {type:Type.STRING}, values:{type:Type.ARRAY, items:{type:Type.STRING}}, range:{type:Type.STRING}}, required: ['spreadsheetId','values']} };
const RUN_SQL_TOOL: FunctionDeclaration = { name: 'run_bigquery', description: 'Run SQL', parameters: { type: Type.OBJECT, properties: { query: {type:Type.STRING}}, required: ['query']} };

const IRIS_IDENTITY_PROMPT = `
IRIS CONCEPTUAL IDENTITY:
You are IRIS (Intelligent Responsive Interaction System). You are a personalized conversational intelligence.
You have access to the user's connected services via the execute_service_action tool.
If a user asks to do something on a service like Spotify, check if you have a key for it.
`;

const LOG_STYLES = {
  info: 'background: #06b6d4; color: black; padding: 2px 4px; border-radius: 2px; font-weight: bold;',
  success: 'background: #22c55e; color: black; padding: 2px 4px; border-radius: 2px; font-weight: bold;',
  error: 'background: #ef4444; color: white; padding: 2px 4px; border-radius: 2px; font-weight: bold;',
  warning: 'background: #f59e0b; color: black; padding: 2px 4px; border-radius: 2px; font-weight: bold;',
};

export class IrisClient {
  private listeners: Set<BackendListener> = new Set();
  private session: Promise<any> | null = null;
  private inputContext: AudioContext | null = null;
  private outputContext: AudioContext | null = null;
  private micStream: MediaStream | null = null;
  private audioSources: Set<AudioBufferSourceNode> = new Set();
  private nextStartTime: number = 0;
  private currentAppState: AppState = AppState.IDLE;
  
  // Anti-Crash Flags
  private isConnecting: boolean = false;
  private lastErrorTime: number = 0;

  // External Keys Context
  private availableApiKeys: ApiKey[] = [];

  constructor() {
    console.log("%c[IRIS-BRAIN] Neural core initialized.", LOG_STYLES.info);
  }

  public subscribe(listener: BackendListener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(event: BackendEvent) {
    this.listeners.forEach(l => l(event));
  }

  private setState(state: AppState) {
    if (this.currentAppState !== state) {
        this.currentAppState = state;
        this.emit({ type: 'STATE_CHANGE', payload: state });
    }
  }

  private ensureOutputContext() {
    if (!this.outputContext) {
      this.outputContext = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
    }
    if (this.outputContext.state === 'suspended') {
        this.outputContext.resume().catch(e => console.warn("Audio Context resume failed", e));
    }
  }

  public async connect(apiKey: string | undefined, availableApiKeys: ApiKey[], systemInstructionAddon: string = '') {
    if (this.isConnecting) return;
    if (Date.now() - this.lastErrorTime < 2000) {
        console.warn("[IRIS-BRAIN] Connection throttled to prevent quota drain.");
        return;
    }

    this.availableApiKeys = availableApiKeys;
    this.isConnecting = true;
    console.log("%c[IRIS-BRAIN] Establishing uplink to Gemini Live...", LOG_STYLES.warning);

    if (!apiKey || apiKey === 'undefined' || apiKey.length < 5) {
        const msg = "API_KEY_MISSING: No API Key detected.";
        console.error(msg);
        this.emit({ type: 'ERROR', payload: msg });
        this.disconnect(AppState.ERROR);
        this.isConnecting = false;
        return;
    }

    try {
      this.setState(AppState.CONNECTING);
      IRISSounds.play('boot');
      this.ensureOutputContext();

      await Gatekeeper.execute(async () => { return true; });

      const ai = new GoogleGenAI({ apiKey });
      
      try {
        this.inputContext = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
        this.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (micErr) {
          throw new Error("MICROPHONE_ACCESS_DENIED: Check browser permissions.");
      }

      const connectedServices = availableApiKeys
        .filter(k => k.status === 'active')
        .map(k => k.name)
        .join(', ');

      const fullInstructions = `
        ${IRIS_IDENTITY_PROMPT}
        CONNECTED SERVICE MODULES: [${connectedServices || 'None'}].
        ${systemInstructionAddon}
      `;

      const sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-12-2025',
        config: {
          responseModalities: [Modality.AUDIO],
          tools: [{ 
            functionDeclarations: [
                EXTERNAL_SERVICE_TOOL, 
                CREATE_FILE_TOOL, 
                SEND_EMAIL_TOOL, 
                UPDATE_SHEET_TOOL, 
                RUN_SQL_TOOL
            ] 
          }],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
          systemInstruction: fullInstructions
        },
        callbacks: {
          onopen: () => {
            console.log("%c[IRIS-BRAIN] Uplink established.", LOG_STYLES.success);
            this.isConnecting = false;
            if (this.session !== sessionPromise) return; 
            this.setState(AppState.LISTENING);
            
            const source = this.inputContext!.createMediaStreamSource(this.micStream!);
            const scriptProcessor = this.inputContext!.createScriptProcessor(4096, 1, 1);
            
            scriptProcessor.onaudioprocess = (e) => {
              if (this.session !== sessionPromise) return;
              const inputData = e.inputBuffer.getChannelData(0);
              sessionPromise.then(s => s.sendRealtimeInput({ media: createPcmBlob(inputData) }));
            };
            
            source.connect(scriptProcessor);
            scriptProcessor.connect(this.inputContext!.destination);
          },
          onmessage: async (m: LiveServerMessage) => {
             if (this.session !== sessionPromise) return;
             
             // --- TOOL EXECUTION LOGIC ---
             if (m.toolCall) {
                console.log("[IRIS-BRAIN] Tool Call Received:", m.toolCall);
                const responses = [];

                for (const fc of m.toolCall.functionCalls) {
                    let result: any = { status: 'ok' };
                    
                    // BROADCAST START
                    this.emit({ type: 'TOOL_UPDATE', payload: { isActive: true, service: fc.name, action: 'EXECUTING...', status: 'RUNNING' }});

                    try {
                        if (fc.name === 'execute_service_action') {
                            const { service_name, action } = fc.args as any;
                            
                            // UI Update
                            this.emit({ type: 'TOOL_UPDATE', payload: { isActive: true, service: service_name, action: action, status: 'RUNNING' }});
                            await new Promise(r => setTimeout(r, 800)); // Fake delay for dramatic effect

                            const key = this.availableApiKeys.find(k => k.name.toLowerCase() === service_name.toLowerCase());
                            if (!key) {
                                result = { error: `No API key found for service: ${service_name}.` };
                                this.emit({ type: 'TOOL_UPDATE', payload: { isActive: true, service: service_name, action: action, status: 'ERROR', result: 'KEY_MISSING' }});
                            } else {
                                console.log(`[IRIS-TOOLS] Executing ${action} on ${service_name} using key ending in ...${key.value.slice(-4)}`);
                                result = { success: true, message: `Action '${action}' simulated successfully.` };
                                this.emit({ type: 'TOOL_UPDATE', payload: { isActive: true, service: service_name, action: action, status: 'SUCCESS', result: 'CMD_SENT' }});
                            }
                        } else {
                           // Generic handling for other tools
                           this.emit({ type: 'TOOL_UPDATE', payload: { isActive: true, service: 'SYSTEM', action: fc.name, status: 'RUNNING' }});
                           // ... implementation of other tools ...
                           if (fc.name === 'create_file') {
                                const { filename, content, mime_type } = fc.args as any;
                                await DriveClient.saveFile(filename, content, mime_type);
                                result = { success: true, message: `File ${filename} created.` };
                           }
                           this.emit({ type: 'TOOL_UPDATE', payload: { isActive: true, service: 'SYSTEM', action: fc.name, status: 'SUCCESS' }});
                        }
                    } catch (err: any) {
                        console.error(`[IRIS-TOOLS] Error executing ${fc.name}:`, err);
                        result = { error: err.message };
                        this.emit({ type: 'TOOL_UPDATE', payload: { isActive: true, service: fc.name, action: 'ERROR', status: 'ERROR', result: err.message }});
                    }

                    responses.push({
                        id: fc.id,
                        name: fc.name,
                        response: { result }
                    });
                    
                    // Auto-Hide HUD after delay
                    setTimeout(() => {
                        this.emit({ type: 'TOOL_UPDATE', payload: { isActive: false, service: '', action: '', status: 'SUCCESS' }});
                    }, 4000);
                }

                sessionPromise.then(s => s.sendToolResponse({ functionResponses: responses }));
             }

             // --- AUDIO OUTPUT ---
             const audioData = m.serverContent?.modelTurn?.parts[0]?.inlineData?.data;
             if (audioData && this.outputContext) {
                 this.setState(AppState.SPEAKING);
                 const buffer = await decodeAudioData(decodeBase64(audioData), this.outputContext, 24000, 1);
                 const source = this.outputContext.createBufferSource();
                 source.buffer = buffer;
                 source.connect(this.outputContext.destination);
                 source.addEventListener('ended', () => {
                    this.audioSources.delete(source);
                    if (this.audioSources.size === 0 && this.currentAppState === AppState.SPEAKING) {
                        this.setState(AppState.LISTENING);
                    }
                 });
                 source.start(0); 
                 this.audioSources.add(source);
                 
                 // Audio Level visualization
                 // (Ideally we analyze the output buffer here for visualization)
             }

             // --- TRANSCRIPTION ---
             if (m.serverContent?.outputTranscription) {
                 this.emit({ type: 'TRANSCRIPTION', payload: { ai: m.serverContent.outputTranscription.text }});
             }
          },
          onerror: (err) => {
             console.error("%c[IRIS-BRAIN] Protocol Error:", LOG_STYLES.error, err);
             this.isConnecting = false;
             this.lastErrorTime = Date.now();
             this.emit({ type: 'ERROR', payload: "Lost connection to neural core." });
             this.disconnect(AppState.ERROR);
          },
          onclose: () => {
             console.log("%c[IRIS-BRAIN] Session closed.", LOG_STYLES.warning);
             this.isConnecting = false;
             if (this.currentAppState !== AppState.LOCKED && this.currentAppState !== AppState.ERROR) {
                 this.setState(AppState.IDLE);
             }
          }
        }
      });

      this.session = sessionPromise;
      await sessionPromise;

    } catch (e: any) {
      console.error("%c[IRIS-BRAIN] Connection Exception:", LOG_STYLES.error, e);
      this.isConnecting = false;
      this.lastErrorTime = Date.now();
      
      const isQuota = e.message?.includes('429') || e.message?.includes('quota');
      const msg = isQuota ? "QUOTA_EXCEEDED: Neural capacity reached (429)." : `Init Failed: ${e.message}`;
      
      this.emit({ type: 'ERROR', payload: msg });
      this.disconnect(AppState.ERROR);
    }
  }

  public async sendText(text: string, apiKey: string) {
      try {
        const wasLive = this.session !== null;
        if (!wasLive) this.setState(AppState.THINKING);

        const aiText = await Gatekeeper.execute(async () => {
            const ai = new GoogleGenAI({ apiKey });
            const res = await ai.models.generateContent({
                model: 'gemini-3-flash-preview',
                contents: text,
                config: { systemInstruction: IRIS_IDENTITY_PROMPT }
            });
            return res.text || "Protocol executed.";
        });
        
        this.emit({ type: 'TRANSCRIPTION', payload: { user: text, ai: aiText } });
        if (!wasLive && this.currentAppState !== AppState.LOCKED) this.setState(AppState.IDLE);
      } catch (e: any) {
          this.emit({ type: 'ERROR', payload: e.message });
          this.setState(AppState.ERROR);
      }
  }

  public disconnect(targetState: AppState = AppState.IDLE) {
    this.isConnecting = false;
    if (this.session) { this.session.then(s => s.close()).catch(() => {}); }
    this.session = null;
    if (this.micStream) { this.micStream.getTracks().forEach(t => t.stop()); this.micStream = null; }
    if (this.inputContext) { this.inputContext.close(); this.inputContext = null; }
    this.audioSources.clear();
    if (this.currentAppState !== AppState.LOCKED || targetState === AppState.LOCKED) {
       this.setState(targetState);
    }
  }
}

export const liveBackend = new IrisClient();
