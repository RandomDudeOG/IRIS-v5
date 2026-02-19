import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import crypto from 'crypto'

// POLYFILL: Node 16 compatibility for Vite 4+
if (typeof globalThis.crypto === 'undefined') {
  // @ts-ignore
  globalThis.crypto = {
    getRandomValues: (arr: any) => crypto.randomFillSync(arr)
  }
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, (process as any).cwd(), '');
  
  // robust key detection
  const apiKey = env.API_KEY || env.VITE_API_KEY || env.GEMINI_API_KEY || '';

  return {
    plugins: [react()],
    resolve: {
      extensions: ['.mjs', '.js', '.ts', '.jsx', '.tsx', '.json']
    },
    define: {
      'process.env.API_KEY': JSON.stringify(apiKey),
      'process.env': {}, // Prevent "process is not defined" crashes
    },
    server: {
      strictPort: false,
      // Proxy /api requests to the backend to avoid "Load failed" (CORS/Network) errors
      proxy: {
        '/api': {
          target: 'http://localhost:5174',
          changeOrigin: true,
          secure: false,
          configure: (proxy, _options) => {
             proxy.on('error', (err, _req, res) => {
               // SILENTLY HANDLE OFFLINE BACKEND
               // This prevents the terminal from being flooded with ECONNREFUSED logs
               try {
                   const response = res as any;
                   if (response.writeHead) {
                     response.writeHead(503, { 'Content-Type': 'application/json' });
                     response.end(JSON.stringify({ error: 'BACKEND_OFFLINE_PROXY_RESPONSE' }));
                   }
               } catch (e) {
                   // Response might be closed already, ignore
               }
             });
          }
        }
      }
    }
  }
})