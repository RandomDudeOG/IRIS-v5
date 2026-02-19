
export interface ApiKey {
  id: string;
  name: string;
  value: string;
  status: 'active' | 'inactive';
}

export interface TranscriptionItem {
  type: 'user' | 'ai';
  text: string;
  timestamp: number;
}

export type ToolStatus = 'STARTING' | 'RUNNING' | 'SUCCESS' | 'ERROR';

export interface ToolState {
  isActive: boolean;
  service: string;
  action: string;
  status: ToolStatus;
  result?: string;
}

export enum AppState {
  BOOTING = 'BOOTING',
  IDLE = 'IDLE',
  LOCKED = 'LOCKED',
  CONNECTING = 'CONNECTING',
  LISTENING = 'LISTENING',
  THINKING = 'THINKING',
  SPEAKING = 'SPEAKING',
  ERROR = 'ERROR'
}
