import 'highlight.js/styles/github.css';
import '@xterm/xterm/css/xterm.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/chat.css';
import './styles/computer.css';
import './styles/views.css';
import './styles/superagent.css';
import './styles/guide.css';
import { loadLanguage } from './i18n';

// The language first: the app's modules hold texts, which tr() gives as they load.
void loadLanguage()
  .then(() => import('./start'))
  .catch((e) => {
    // The app's file could not be loaded (Crew was updated or stopped just now): a page that says so, not an empty one.
    console.error(e);
    const again = document.createElement('button');
    again.className = 'btn';
    again.textContent = document.documentElement.lang === 'en' ? "Crew couldn't be loaded. Try again" : 'Crew 没能加载，点此重试';
    again.onclick = () => location.reload();
    document.getElementById('root')?.replaceChildren(again);
  });
