import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app.tsx';
// Tailwind 的 theme/utilities 层先加载，styles.css 的既有规则随后覆盖。
import './tailwind.css';
import './styles.css';

const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root 挂载节点');

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
