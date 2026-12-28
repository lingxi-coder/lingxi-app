// Separate fixture window, synthetic Bot and no real preload or user data.
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { BotDesktop } from '../../src/renderer/components/BotDesktop';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import { loadLocaleCatalog } from '../../src/renderer/i18n/locale';

localStorage.setItem('lingxi.desktop.language', 'zh-Hans');
function Fixture() {
  const [chat, setChat] = useState(false);
  return <Theme.Provider value={tokens(false)}>
    <button id="switch" onClick={() => setChat(!chat)}>{chat ? 'Settings' : 'Chat'}</button>
    <BotDesktop key={String(chat)} bot="simulationBot000000001" api={(window as any).lab} session={chat ? 'simulation-local' : undefined}
      ready devices={() => setChat(false)} />
  </Theme.Provider>;
}
void loadLocaleCatalog('zh-Hans').then(() => createRoot(document.getElementById('root')!).render(<Fixture />));
