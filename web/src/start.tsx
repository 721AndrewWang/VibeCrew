// The app itself: loaded by main.tsx once its language is there.
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { connectSocket } from './socket';
import { boot } from './store';

void boot();
connectSocket();
createRoot(document.getElementById('root')!).render(<App />);
