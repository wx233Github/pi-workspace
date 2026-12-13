import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// 开发服务器把同源 /api（HTTP 与 WebSocket）代理到本机 Fastify 服务（默认 127.0.0.1:3000）。
// 服务端会校验 Origin：本地联调需设置 PI_WORKSPACE_ORIGIN=http://127.0.0.1:5173（Vite 默认端口）。
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        ws: true,
      },
    },
  },
});
